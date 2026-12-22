// The super-host path over the relay (design 5.2: "Three paths, tried in this order: same-wifi direct; super-host; relay").
//
// WHAT IT DOES: a durable frame meant for (or sent by) a keeper is OFFERED to that one device over the relay's LIVE lane (`pass`: forwarded if the device is connected,
// stored by nobody) and counts as delivered ONLY when that device answers with a SIGNED acknowledgement. The receiving side is Link.receiveOffered (the same acceptor the
// same-wifi path uses): it acknowledges only after the frame and its replay record are on disk, and refuses a group it does not follow. So with the relay's holding switch OFF a
// device away from home still reaches its super-host and nothing durable sits at the relay.
//
// THE RULES (written once):
//  * An offer with no valid acknowledgement inside `ackMs` is NOT delivered: offer() answers false and the link keeps the same sealed bytes and offers them again (here or on
//    another path). A second copy of a frame already taken is a repeat the receiver's replay table drops: nothing is lost or doubled when the path changes mid-stream.
//  * The ACK IS SIGNED by the acknowledging device and names the offering device, the offer's number and the SHA-256 of the exact frame bytes. WHY: the relay forwards these
//    messages and is assumed hostile (design 8); an unsigned "stored" it could invent would make a sender forget a frame nobody holds. The signer must be a device the
//    roster currently lists (`signKeyFor`), and the ack is only believed from the device the offer was sent to.
//  * Offers from one sender are judged one after another, in the order they arrived (the link sends one frame at a time anyway).
//  * An offer is one relay message and its ack is one more; the caller counts them against the existing per-connection send budget (PathCarrier.metered).
//
// WIRE (inside one `pass` frame, group OFFER_GROUP):  offer = 0x01 | id(8) | groupLen(1) | group | wire     ack = 0x02 | id(8) | result(1) | signature(64)
// LOGGING: event names only. Never a frame, a group, an id or a key.
import { createHash, randomBytes } from 'node:crypto';
import { MAX_FRAME_BYTES } from '../../shared/mesh-protocol';
import { LABEL } from './crypto/bytes';
import { peekHeader } from './crypto/frames';
import { signWith, verifySig, type DeviceIdentity } from './crypto/identity';
import type { Carrier } from './link';

/** The live-lane group every offer and acknowledgement travels in (a valid relay group name; frames in it are never handed to the link). */
export const OFFER_GROUP = 'yc.offer';
/** The room an offer's own header takes, so the caller can tell a frame is too big to offer (it then goes the ordinary way). */
const OFFER_HEADER_BYTES = 1 + 8 + 1 + 100;
export const canOffer = (wire: Uint8Array): boolean => wire.length + OFFER_HEADER_BYTES <= MAX_FRAME_BYTES;

export type Accept = (group: string, wire: Buffer, writerHex: string) => Promise<boolean>;
type Timer = (fn: () => void, ms: number) => { cancel(): void } | void;

export interface KeeperPathOptions {
  /** The relay connection (live lane only is used). */
  relay: Carrier;
  identity: DeviceIdentity;
  /** The signing key of a device the roster currently lists; undefined for an unknown or removed one. */
  signKeyFor: (deviceHex: string) => Buffer | undefined;
  /** How long an offer waits for its acknowledgement before it counts as not delivered (default 8 s, the direct path's own number). */
  ackMs?: number;
  /** A timer on the service's clock (virtual in tests). */
  timer?: Timer;
  log?: (event: string, fields?: Record<string, string | number>) => void;
}

// WHY the group is signed too (review F1): the relay forwards the offer and could change the group name in it; an ack that did not cover the group would then vouch for a frame judged against
// the wrong group. Length-prefixed so no two (group, hash) pairs can produce the same bytes.
const ackMessage = (id: Buffer, group: string, wireHash: Buffer, result: number, offerer: Buffer, acker: Buffer): Buffer => {
  const g = Buffer.from(group, 'utf8');
  return Buffer.concat([Buffer.from(LABEL + 'keeper-offer-ack/2\0'), id, Buffer.from([g.length]), g, wireHash, Buffer.from([result]), offerer, acker]);
};
const sha = (b: Uint8Array): Buffer => createHash('sha256').update(b).digest();

/** How many offers from one device may wait their turn. WHY a limit: each waiting one holds its whole frame (up to 1 MiB), and the relay decides how many arrive. One dropped
 *  here is not acknowledged, so its sender counts it as not delivered and it goes the ordinary way. */
export const MAX_QUEUED_OFFERS = 64;

export class KeeperPath {
  readonly #o: KeeperPathOptions;
  #accept: Accept | null = null;
  readonly #pending = new Map<string, { to: string; group: string; hash: Buffer; done: (ok: boolean) => void }>();
  /** Per offering device: the chain that keeps its offers in arrival order. */
  readonly #chains = new Map<string, Promise<void>>();
  readonly #queued = new Map<string, number>();
  constructor(o: KeeperPathOptions) {
    this.#o = o;
    o.relay.onPass((group, from, frame) => { if (group === OFFER_GROUP) this.handle(from, frame); });
  }
  setAcceptor(a: Accept): void { this.#accept = a; }

  /** Offer one sealed frame to `toHex`. true ONLY when that device acknowledged, with a valid signature, that the frame is on its disk. */
  offer(toHex: string, group: string, wire: Buffer): Promise<boolean> {
    const g = Buffer.from(group, 'utf8');
    if (g.length > 100 || !canOffer(wire)) return Promise.resolve(false);
    const id = randomBytes(8);
    const key = id.toString('hex');
    return new Promise<boolean>((resolve) => {
      const t = this.#timer(() => { if (this.#pending.delete(key)) { this.#o.log?.('offer-unanswered'); resolve(false); } }, this.#o.ackMs ?? 8_000);
      this.#pending.set(key, { to: toHex, group, hash: sha(wire), done: (ok) => { t?.cancel(); resolve(ok); } });
      const sent = this.#o.relay.pass(OFFER_GROUP, toHex, Buffer.concat([Buffer.from([1]), id, Buffer.from([g.length]), g, wire]));
      if (!sent) { this.#pending.delete(key); t?.cancel(); resolve(false); }
    });
  }
  #timer(fn: () => void, ms: number): { cancel(): void } | undefined {
    if (this.#o.timer) return this.#o.timer(fn, ms) || undefined;
    const t = setTimeout(fn, ms); t.unref?.();
    return { cancel: () => clearTimeout(t) };
  }

  /** A frame arrived on OFFER_GROUP from `fromHex` (the relay stamps who). */
  handle(fromHex: string, p: Buffer): void {
    if (p.length < 10) return;
    if (p[0] === 1) {
      const waiting = this.#queued.get(fromHex) ?? 0;
      if (waiting >= MAX_QUEUED_OFFERS) return;
      this.#queued.set(fromHex, waiting + 1);
      const prev = this.#chains.get(fromHex) ?? Promise.resolve();
      const next = prev.then(() => this.onOffer(fromHex, p)).catch(() => { this.#o.log?.('offer-handler-failed'); });
      this.#chains.set(fromHex, next);
      void next.finally(() => { this.#queued.set(fromHex, (this.#queued.get(fromHex) ?? 1) - 1); if (this.#chains.get(fromHex) === next) { this.#chains.delete(fromHex); this.#queued.delete(fromHex); } });
    } else if (p[0] === 2 && p.length === 1 + 8 + 1 + 64) this.onAck(fromHex, p);
  }
  private async onOffer(fromHex: string, p: Buffer): Promise<void> {
    // only a device the roster lists may make this device spend work; the frame itself is judged again by the link (signature, replay)
    if (!this.#o.signKeyFor(fromHex)) return;
    const id = p.subarray(1, 9); const glen = p[9];
    if (p.length < 10 + glen) return;
    const group = p.subarray(10, 10 + glen).toString('utf8'); const wire = p.subarray(10 + glen);
    let ok = false;
    // WHY the sealed group must equal the offered one (review F1): a relay that rewrote the group would otherwise have this device judge, refuse and (before the fix) acknowledge a frame it threw away
    let sealedGroup: string | null = null;
    try { sealedGroup = peekHeader(wire).group; } catch { /* benign: bytes that are not a frame header are refused just below */ }
    if (sealedGroup !== group) this.#o.log?.('offer-group-mismatch');
    else try { ok = this.#accept ? await this.#accept(group, Buffer.from(wire), fromHex) : false; } catch { this.#o.log?.('offer-accept-failed'); }
    const result = ok ? 1 : 0;
    const sig = signWith(this.#o.identity, ackMessage(id, group, sha(wire), result, Buffer.from(fromHex, 'hex'), this.#o.identity.deviceId));
    this.#o.relay.pass(OFFER_GROUP, fromHex, Buffer.concat([Buffer.from([2]), id, Buffer.from([result]), sig]));
  }
  private onAck(fromHex: string, p: Buffer): void {
    const key = p.subarray(1, 9).toString('hex');
    const w = this.#pending.get(key);
    if (!w || w.to !== fromHex) return;                       // not an offer of ours, or answered by someone it was not sent to
    const k = this.#o.signKeyFor(fromHex);
    const result = p[9];
    if (!k || (result !== 0 && result !== 1) || !verifySig(k, ackMessage(p.subarray(1, 9), w.group, w.hash, result, this.#o.identity.deviceId, Buffer.from(fromHex, 'hex')), p.subarray(10))) { this.#o.log?.('offer-ack-invalid'); return; }
    this.#pending.delete(key);
    w.done(result === 1);
  }
}
