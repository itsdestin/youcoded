// Same-wifi direct path: choosing, per device, between the direct connection and the relay (design 5.2: "three paths, tried in this order:
// same-wifi direct; super-host; relay. A frame is byte-identical on all three"). The link sees ONE carrier; this is it.
//
// THE RULE (written once, so nobody has to guess):
//   * A frame meant for ONE device: if that device is connected directly, hand it over directly, and ONLY directly. If that fails or the device
//     is not connected directly, the relay gets it.
//   * A frame meant for EVERYONE: every directly connected device gets it directly. If every other active member is connected directly, that is
//     all (the relay is not touched, which is what "relay off" means). If any member is NOT reachable directly, the relay also stores it for
//     them, as it always did.
//   * DEVICE-LIST FRAMES (group `roster`) are the exception to everything below: the relay holds them always (see hold()).
//   * WHAT HEALS A CHAT OR CONTROL-LOG FRAME the shortcuts below may leave without a relay copy: chat lines are asked for again by the replicator (heads -> want, served by ANY device that holds the
//     lines, super-host included); chat control entries (title, host change, delete) by the control log's repeated `ctl.sum` -> `ctl.have` exchange. Both need a holder online together with the device that lacks
//     them, which a super-host is by design. (Full table of every durable kind: link.ts header.)
//   * When the relay is not reachable at all, the direct hand-over decides: taken by the connected devices = stored; nobody connected =
//     "offline", the link keeps the SAME sealed bytes and tries again.  A device out of reach then gets the frame the way it gets anything the
//     relay lost: the device layer's repeated heads and the replicator's announce-and-ask.
//   * WHY a switch in the middle of a stream loses and doubles nothing: the link seals a frame once and offers the SAME bytes on whatever
//     path is up. If the direct hand-over was not acknowledged the frame is offered again (relay or direct); if it WAS taken but the
//     acknowledgement was lost, the second copy is a repeat the receiver's replay table drops. Frames are still sent one at a time, in order.
//     What is NOT promised: that a receiver sees frames in the order sent across a switch (one may arrive by the relay after its successor arrived directly).
import { peekHeader } from '../crypto/frames';
import { RelayOff, type Carrier } from '../link';
import type { Acceptor, DirectCarrier } from './peers';
import { canOffer, OFFER_GROUP, type KeeperPath } from '../keeper-path';
import { isControlGroup } from '../../../shared/mesh-protocol';

export interface PathOptions {
  /** The relay carrier, or null when this device has none (relay off in settings, or no relay configured). */
  relay: Carrier | null;
  /** The same-wifi path, or null when this device has none (only the super-host path then sits beside the relay). */
  direct: DirectCarrier | null;
  /** The super-host path (keeper-path.ts), present only when this device speaks it. A frame between a keeper and another device that is on the relay is OFFERED over the live lane and counts only when acknowledged. */
  keeper?: { path: KeeperPath; /** hex ids of the OTHER active devices that are super-hosts */ keepers: () => string[]; selfKeeper: () => boolean; log?: (e: string) => void };
  /** Hex ids of the OTHER active members of the set. Omitted: unknown, so a frame for everyone also goes to the relay whenever the relay is up. */
  members?: () => string[];
}

export class PathCarrier implements Carrier {
  /** True while a frame could not go anywhere because the relay is switched off and no super-host is reachable (named by the service as "waiting for the super-host"). Cleared by the next frame that gets out. */
  waitingForKeeper = false;
  constructor(private readonly o: PathOptions) {}
  get connected(): boolean { return this.o.direct?.connected === true || this.o.relay?.connected === true; }
  revive(woke?: boolean): void { this.o.relay?.revive?.(woke); this.o.direct?.revive(); }
  connecting(): boolean { return this.o.relay?.connecting?.() === true; }
  private hasDirect(hex: string): boolean { return this.o.direct?.hasPeer(hex) === true; }

  directPeer(hex: string): boolean { return this.hasDirect(hex); }
  passDirect(group: string, to: string, frame: Uint8Array): boolean { const d = this.o.direct; return !!d && d.hasPeer(to) && d.pass(group, to, frame); }

  /** Does the next send count against the relay's limits? Only when the relay is up and some member is not reachable directly (then it is the relay that carries it: a hold, or a keeper offer, which is one message plus its acknowledgement). */
  metered(): boolean {
    if (this.o.relay?.connected !== true) return false;
    return this.o.members ? !this.o.members().every((m) => this.hasDirect(m)) : true;
  }

  async hold(group: string, session: string, n: number, frame: Uint8Array, line?: boolean, files?: (seq: number) => void): Promise<'stored' | 'duplicate'> {
    const { relay, direct, keeper } = this.o;
    // a stored project change is for devices that are off: only the server can keep it
    if (files) { if (!relay?.connected) throw new Error('offline'); return relay.hold(group, session, n, frame, line, files); }
    // DEVICE-LIST FRAMES ARE ALWAYS HELD BY THE RELAY (owner's decision, review F4): they are small, the relay already keeps them under its own long rule, and a removal must reach a device that
    // sleeps through it even when the remover and the super-host are both gone. So they ignore the holding switch (the relay accepts them while it is off) and the keeper shortcut below,
    // and go to the relay whenever it is reachable. Only when the relay cannot be reached do they fall through to the direct and offer paths.
    if (isControlGroup(group) && relay?.connected) return relay.hold(group, session, n, frame, line);
    let to: string | null = null;
    try { const h = peekHeader(Buffer.from(frame)).to; to = h ? h.toString('hex') : null; } catch { /* benign: an unreadable header is treated as meant for everyone */ }
    // Who must be reached directly for the relay to be left out: decided BEFORE the hand-over, from who is connected now.
    const missing = to ? (this.hasDirect(to) ? [] : [to]) : this.o.members ? this.o.members().filter((m) => !this.hasDirect(m)) : ['unknown'];
    let directOk = false;
    if (direct?.connected && (to ? direct.hasPeer(to) : true)) {
      try { await direct.hold(group, session, n, frame, line); directOk = true; } catch { /* benign: a hand-over nobody acknowledged: the relay (or the next try) covers it, with the same bytes */ }
    }
    if (directOk && missing.length === 0) return 'stored';
    // THE SUPER-HOST PATH (second in the design's order). A device that is on the relay AND is, or talks to, a keeper gets the frame as an acknowledged offer over the live lane.
    let offeredOk = false;
    if (keeper && relay?.connected && missing.length > 0) {
      const on = new Set(relay.peersOn?.() ?? []);
      const keepers = keeper.keepers(); const iAmKeeper = keeper.selfKeeper();
      const wire = Buffer.from(frame);
      // WHY only pairs with a keeper in them: two ordinary devices keep using the relay as before; this path adds nothing to them.
      const targets = canOffer(wire) ? missing.filter((m) => m !== 'unknown' && on.has(m) && (iAmKeeper || keepers.includes(m))) : [];
      const taken: string[] = [];
      await Promise.all(targets.map(async (t) => { if (await keeper.path.offer(t, group, wire)) taken.push(t); }));
      offeredOk = taken.length > 0;
      // A keeper that took a frame meant for everyone holds it for the devices that are asleep (they catch up from it): the relay is not asked to keep a copy.
      const keeperHasIt = to === null && taken.some((t) => keepers.includes(t));
      if (keeperHasIt || missing.every((m) => taken.includes(m))) { this.waitingForKeeper = false; return 'stored'; }
    }
    if (relay?.connected) {
      try { const r = await relay.hold(group, session, n, frame, line); this.waitingForKeeper = false; return r; }
      catch (e) {
        if (e instanceof RelayOff) {
          // The relay is switched off on purpose for this set: calm, not an error. What the direct or offered devices took is stored; the rest wait as before.
          if (directOk || offeredOk) return 'stored';
          // Nothing took it, the relay will not hold it, and a super-host exists: say so by name (the service reports `waitingForSuperHost`); the link keeps the frame.
          // WHY only a frame for everyone, or one for the super-host itself, blames the super-host (review F3): a frame for ONE ordinary device is waiting for THAT device (the link names it), whatever
          // the keeper is doing. A frame addressed to the keeper whose offers go unanswered (project files to the keeper, say) IS waiting for the super-host, so the existing notice must show it too.
          if (keeper && (to === null ? keeper.keepers().length > 0 : keeper.keepers().includes(to))) { if (!this.waitingForKeeper) keeper.log?.('waiting-for-super-host'); this.waitingForKeeper = true; }
        }
        throw e; // anything else: the link keeps the frame and offers it again (the direct copy, if any, is a harmless repeat)
      }
    }
    if (directOk || offeredOk) return 'stored'; // relay unreachable: the devices that took it have it; the others heal through heads / want
    throw new Error('offline');
  }

  pass(group: string, to: string, frame: Uint8Array): boolean {
    const { relay, direct } = this.o;
    if (to !== 'all') {
      if (direct && direct.hasPeer(to) && direct.pass(group, to, frame)) return true;
      return relay?.pass(group, to, frame) ?? false;
    }
    let sent = direct ? direct.pass(group, 'all', frame) : false;
    const everyoneDirect = this.o.members ? this.o.members().every((m) => this.hasDirect(m)) : false;
    if (!everyoneDirect && relay) sent = relay.pass(group, 'all', frame) || sent;
    return sent;
  }

  async dropKept(group: string, before: number): Promise<void> { await this.o.relay?.dropKept?.(group, before); }

  fetchAfter(group: string, seq: number, max?: number): ReturnType<Carrier['fetchAfter']> {
    return this.o.relay ? this.o.relay.fetchAfter(group, seq, max) : Promise.resolve({ frames: [], more: false });
  }
  async received(group: string, seq: number): Promise<void> { await this.o.relay?.received(group, seq); }
  ring(group: string): void { this.o.relay?.ring(group); }
  onRing(cb: (g: string) => void): void { this.o.relay?.onRing(cb); }
  onConnected(cb: () => void): void { this.o.relay?.onConnected(cb); this.o.direct?.onConnected(cb); }
  // WHY offers are filtered out: they are not frames; the keeper path answers them itself and the link must never try to open one as a frame.
  onPass(cb: (g: string, from: string, frame: Buffer) => void): void { this.o.relay?.onPass((g, f, w) => { if (g !== OFFER_GROUP) cb(g, f, w); }); this.o.direct?.onPass(cb); }
  setAcceptor(a: Acceptor): void { this.o.direct?.setAcceptor(a); this.o.keeper?.path.setAcceptor(a); }
  // the relay's own presence and holding switch, passed through so the service and the holding policy can read them
  peersOn(): string[] { return this.o.relay?.peersOn?.() ?? []; }
  onPresence(cb: () => void): void { this.o.relay?.onPresence?.(cb); this.o.direct?.onPeerChange(cb); }
  setHolding(on: boolean): Promise<string> { return this.o.relay?.setHolding ? this.o.relay.setHolding(on) : Promise.reject(new Error('no relay')); }
  holding(): boolean | null { return this.o.relay?.holding?.() ?? null; }
}
