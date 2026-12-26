// The service-side half of joining two device sets. The rules and the note are in join-sets.ts.
//
// ONE PATH: the decision to move is a signed `moved` note saved in this set's own list. The device whose person joined writes it when its welcome
// arrives; every device of the set, that one included, then follows it the same way. The move itself is one save of the group file, so a kill
// leaves the device in its old set (with the note, which is followed again) or in the new one.
//
// WHY nothing is asked on the other devices (owner's decision 2026-12-22: "pairing two sets of devices should pair all devices in both sets. it shouldn't lose devices randomly"): the person compared
// the number on the two devices in their hands, every paired device is fully trusted, and a device that is off finds the note waiting when it is back.
import { toHex } from './crypto/bytes';
import type { CborValue } from './crypto/cbor';
import { asMap } from './crypto/cbor';
import { deviceIdFor, type DeviceIdentity } from './crypto/identity';
import { seenForNextEntry, type RosterDevice, type RosterVerifier, type SignedEntry } from './crypto/roster';
import type { PairingSuccess } from './crypto/pairing';
import { carryOver, chatsEverCopied, JoinRefused, makeMovedEntry, movedBody, readFeedBase, readNote, writeFeedBase, type MoveNote } from './join-sets';
import { nothingOwed, type MeshKeys, type MeshKeyStore } from './keystore';
import type { RosterStore } from './roster-store';

/** The moments around the two saves of a move, named so a test can stop the process at any of them. */
export const SWITCH_STEPS = ['before-note', 'note-saved', 'before-switch', 'switched'] as const;
export type SwitchStep = (typeof SWITCH_STEPS)[number];

/** What the flow needs from the service (kept narrow so the service file changes little). */
export interface JoinHost {
  dir: string;
  keys: MeshKeyStore;
  roster: RosterStore;
  identity(): DeviceIdentity;
  now(): number;
  log(event: string, fields?: Record<string, string | number | boolean>): void;
  /** Make sure the group file holds every secret this device has been handed. */
  persist(): Promise<void>;
  /** Send roster entries to the CURRENT set's members and resolve once the relay (or carrier) holds them. Rejects when there is no connection to send on. */
  publish(entries: SignedEntry[]): Promise<void>;
  /** True when everything the CURRENT set's members have written to the device list has just been read. */
  caughtUp(): Promise<boolean>;
  /** Stop everything of the current set so nothing writes the old set's secrets after the switch. */
  quiesce(): Promise<void>;
  /** Start again on what is saved now. */
  restartLive(): Promise<void>;
  /** This device is now in the set a note named. */
  switched(): void;
  /** A note this device would have followed cannot be applied. */
  refused(why: string): void;
  crash?: (step: SwitchStep) => void;
}

/** This device followed a note (or a genuine note did not reach it): who wrote it and which set it points at. Data only. */
export interface MoveFact { by: string; toSet: string }

/** How many list entries go in one frame when the old set is handed the whole list ahead of the note. */
const PUBLISH_CHUNK = 20;
const FAILED_SWITCH_PAUSE_MS = 3000;

export class JoinFlow {
  #busy: Promise<unknown> = Promise.resolve();
  #left: MoveFact | null = null;
  constructor(private readonly h: JoinHost) {}
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.#busy.then(fn, fn);
    this.#busy = p.catch(() => undefined); /* benign: p itself is returned, so its caller gets the failure; this copy only keeps one failed step from blocking the next */
    return p;
  }

  /** Write a `moved` note into this set's list: the next set's list and, sealed to this device and to each of `others`, its secrets. */
  private async writeNote(set: { toSetId: Buffer; secrets: Map<number, Buffer>; stmts: Map<number, Buffer> }, roster: SignedEntry[], others: readonly RosterDevice[]): Promise<SignedEntry> {
    const me = this.h.identity();
    const self = (this.h.roster.verified as RosterVerifier).devices.get(toHex(me.deviceId)) as RosterDevice;
    const body = movedBody({ me, to: set.toSetId, roster, devices: [self, ...others], secrets: set.secrets, stmts: set.stmts });
    const note = makeMovedEntry(me, body, seenForNextEntry(this.h.roster.entries, me.deviceId), this.h.now());
    this.h.crash?.('before-note');
    await this.h.roster.append(note);
    this.h.crash?.('note-saved');
    return note;
  }

  /** The welcome of the surviving set arrived and both people agreed: save the note. Following it (maybeMove) does the rest. Throws JoinRefused before anything is written. */
  join(res: PairingSuccess): Promise<void> {
    return this.serial(async () => {
      const me = this.h.identity();
      const past = (await this.h.keys.load())?.past ?? [];
      const waiting = this.h.roster.entries.some((e) => e.kind === 'moved' && e.device.equals(me.deviceId) && !past.includes(toHex(asMap(e.body, 'moved body').to as Buffer)));
      if (waiting && !this.#left) throw new JoinRefused('not-in-set', 'a join is already waiting to finish');
      if (this.h.roster.isRemoved(me.deviceId)) throw new JoinRefused('removed-device');
      const carried = carryOver({ me, old: this.h.roster.entries, into: res.roster, now: this.h.now() });
      const others = (this.h.roster.verified as RosterVerifier).active().filter((d) => !d.deviceId.equals(me.deviceId));
      await this.h.persist();
      // WHY: a person joining a set this device was in before is a new decision; its note must be followed
      if (past.includes(toHex(res.setId))) await this.h.keys.update((k) => { k.past = k.past.filter((s) => s !== toHex(res.setId)); });
      await this.writeNote({ toSetId: res.setId, secrets: res.secrets, stmts: res.stmts }, carried.roster, others);
      this.h.log('join-prepared', { others: others.length });
    });
  }

  /** Set when a genuine note did not reach this device (nobody who followed it knew of this one): pair it again. */
  leftBehind(): MoveFact | null { return this.#left; }
  /** Notes in this set's list whose writer has since been removed: the devices named in one may have followed it before they heard. Data only. */
  removedInviters(): Array<{ by: string; listed: string[] }> {
    const v = this.h.roster.verified as RosterVerifier | null;
    if (!v) return [];
    return this.h.roster.entries.filter((e) => e.kind === 'moved' && v.removed.has(toHex(e.device))).map((e) => {
      let listed: string[] = [];
      try { listed = Object.keys(asMap((asMap(e.body, 'moved body') as { secrets: CborValue }).secrets, 'secrets')); } catch { /* benign: a note whose body does not read names nobody */ }
      return { by: toHex(e.device), listed: listed.filter((d) => v.devices.has(d) && !v.removed.has(d)) };
    }).filter((x) => x.listed.length > 0);
  }

  /** Look at this set's list for a note that moves this device, and follow it. Returns true when it switched. A failure leaves the note in place: the next look tries again. */
  maybeMove(): Promise<boolean> {
    return this.serial(async () => {
      if (!this.h.roster.entries.some((e) => e.kind === 'moved')) { this.#left = null; return false; }
      const keys = await this.h.keys.load();
      if (!keys) return false;
      const me = this.h.identity();
      const mine = toHex(me.deviceId);
      // WHY everything is read first: a removal of a note's writer that is already waiting must be seen before this device goes anywhere on its word
      const decidedHere = this.h.roster.entries.some((e) => e.kind === 'moved' && toHex(e.device) === mine && !keys.past.includes(toHex(asMap(e.body, 'moved body').to as Buffer)));
      if (!decidedHere && !(await this.h.caughtUp())) return false;
      const v = this.h.roster.verified as RosterVerifier | null;
      if (!v) return false;
      const found: Array<{ note: MoveNote; id: string; by: string }> = [];
      let missed: MoveFact | null = null;
      for (const e of this.h.roster.entries) {
        const note = e.kind === 'moved' ? readNote({ entry: e, me, v }) : null;
        if (!note) continue;
        if (note === 'missed') { missed = { by: toHex(e.device), toSet: toHex(asMap(e.body, 'moved body').to as Buffer) }; continue; }
        // WHY never back into a set this device has been in: two notes could otherwise send devices to and fro for ever
        if (keys.past.includes(toHex(note.toSetId))) continue;
        found.push({ note, id: toHex(e.id), by: toHex(e.device) });
      }
      // this device's own newest decision first (its notes are in the order it wrote them); otherwise every device picks the same one
      let go = found.filter((f) => f.by === mine).at(-1) ?? found.sort((a, b) => (a.id < b.id ? -1 : 1))[0];
      this.#left = go ? null : missed;
      if (!go) return false;
      const toSet = toHex(go.note.toSetId);
      // who brought this device there (its own note to the same set does not count)
      const inviter = found.find((f) => f.by !== mine && toHex(f.note.toSetId) === toSet)?.by;
      try {
        let carried = carryOver({ me, old: this.h.roster.entries, into: go.note.roster, now: this.h.now() });
        await this.h.persist();
        // PASS IT ON: a device of this set that the note's writer never knew of is added by this one, which writes its own note for it
        if (carried.added.length > 0) {
          const own = await this.writeNote(go.note, carried.roster, carried.added);
          go = { ...go, id: toHex(own.id), by: mine };
        }
        const entry = this.h.roster.entryById(Buffer.from(go.id, 'hex')) as SignedEntry;
        // WHY the whole old list goes ahead of the note, and why this waits for the relay to HOLD it: this device leaves the old set next, and a device that is off must find everything it needs waiting
        const tells = go.by === mine && Object.keys(asMap(asMap(entry.body, 'moved body').secrets, 'secrets')).some((d) => d !== mine);
        if (tells) {
          const all = [...this.h.roster.entries];
          for (let i = 0; i < all.length; i += PUBLISH_CHUNK) await this.h.publish(all.slice(i, i + PUBLISH_CHUNK));
        }
        await this.switchTo(go.note, carried.roster, inviter);
      } catch (e) {
        // (too many devices once both sets are counted: said as "left behind", so it is not silent)
        if (e instanceof JoinRefused) { this.h.log('move-refused', { why: e.why }); this.#left = { by: go.by, toSet }; this.h.refused(e.why); return false; }
        throw e;
      }
      this.h.log('moved-to-new-set');
      return true;
    });
  }

  private async switchTo(note: MoveNote, roster: SignedEntry[], inviter: string | undefined): Promise<void> {
    const me = this.h.identity();
    const mine = toHex(me.deviceId);
    const removed = new Set<string>(roster.filter((e) => e.kind === 'remove').map((e) => toHex(Buffer.from((e.body as { target: Uint8Array }).target))));
    // what the new set's relay is owed: the devices this one brought and the removals it wrote (a device added only to be removed is not announced)
    const owed = roster.filter((e) => e.device.equals(me.deviceId) && (e.kind === 'remove' || (e.kind === 'add' && !removed.has(toHex(deviceIdFor((e.body as { signKey: Uint8Array }).signKey)))))).map((e) => toHex(e.id));
    await this.h.quiesce();
    let saved = false;
    try {
      const cur = (await this.h.keys.load()) as MeshKeys;
      // WHY the version-id base is saved before the set id changes: chats copied from now on must still get ids from the one they had
      if ((await chatsEverCopied(this.h.dir)) && !(await readFeedBase(this.h.dir))) await writeFeedBase(this.h.dir, cur.setId as Buffer);
      this.h.crash?.('before-switch');
      await this.h.roster.switchTo(roster, (k) => {
        k.past.push(toHex(k.setId as Buffer));
        k.setId = note.toSetId; k.secrets = new Map(note.secrets); k.stmts = new Map(note.stmts);
        // the old set's relay queue, removal mark and save count mean nothing in the new one
        k.relay = { ...nothingOwed(), pending: owed };
        k.removed = null; k.receiverSaves = 0;
        k.joined = inviter && inviter !== mine ? { by: inviter } : null;
      });
      saved = true;
      this.h.crash?.('switched');
    } catch (e) {
      // WHY a pause: the restart below looks at the note again at once; a disk that cannot be written would otherwise be tried without rest
      await new Promise((r) => { setTimeout(r, FAILED_SWITCH_PAUSE_MS).unref?.(); });
      throw e;
    } finally {
      // whatever is saved now (the old set if the save failed, the new one otherwise) is what runs
      // (the move is done once it is saved, whether or not everything comes up on it)
      try { await this.h.restartLive(); } finally { if (saved) this.h.switched(); }
    }
  }

  /** Who moved this device into the set it is in now, or null (data only; the notice is the screen's). */
  async joined(): Promise<MoveFact | null> {
    const k = await this.h.keys.load();
    return k?.joined && k.setId ? { by: k.joined.by, toSet: toHex(k.setId) } : null;
  }
}
