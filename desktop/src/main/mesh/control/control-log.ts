// ControlLog: the per-device service that makes control entries (claim, summary, renamed, flag, segment), keeps them durably in the store,
// copies them to the other devices over the EXISTING link, and answers "what does this chat's row say" from the fold.
//
// HOW ENTRIES TRAVEL (no second transport): they ride the same Link the replicator uses, in ONE group for the whole set (`ctl.<hash of set id>`),
// as three frame kinds that all start with `ctl.`:
//   ctl.entries  { entries[] }                 signed entries, sent durably to every device when one is made
//   ctl.sum      { chats[{chat, n, digest}] }  "this is what I hold", sent live at connect and now and then (`announce`)
//   ctl.have     { chat, ids[], ask }          the ids I hold for one chat; the receiver sends what I lack, and (ask) answers with its own list
// WHY one group and not one per chat: a device must receive the first entry of a chat it has never heard of, so it cannot already follow that chat's group.
// WHY the sums: the link's outbox is memory only and the relay forgets after a while, so a crash, a long absence or a lost frame would otherwise leave
// a device behind for ever. Every device repeats what it holds, and whatever differs is exchanged until both hold the same set. Entries are a SET, so
// receiving one twice or in any order is harmless.
//
// CRASH SAFETY: an entry is made, written to the store (fsynced there) and only then sent. If the process dies in between, the entry is in the store and
// the next sum exchange delivers it. If it dies before the store write, nothing was made. There is no other state in this file.
//
// WHAT THE SERVICE MUST DO (service.ts, owned by another builder): construct this with the store, identity, `roster.signKeyFor`, the link and the set id;
// call `start()` once after the link is up; route every frame whose kind starts with `ctl.` to `onFrame`; call `announce()` when a peer connects and on
// the heads timer. See the report for the exact lines.
import { clampAt, plausibleAt } from './clock';
import { createHash } from 'node:crypto';
import type { CborValue } from '../crypto/cbor';
import { asArray, asBytes, asMap, asText, asUint } from '../crypto/cbor';
import { guard } from '../crypto/errors';
import { encodeEntry, type SignedEntry } from '../crypto/roster';
import type { DeviceIdentity } from '../crypto/identity';
import type { ControlEntry } from '../store';
import { FrameReject, failureCode } from '../link';
import { ControlRefused, makeEntry, openEntry, readStored, summaryOf, summaryValue, toStoreEntry, type NewEntry } from './entries';
import { SETTING_FIELDS, cleanedSetting, fieldFits } from './settings';
import { digestOf, fold, headsOf, type ChatControl, type ParsedEntry } from './fold';
import { decide, type DecideRoster, type Decision, type DecisionTools } from './decide';

const KIND_CTL_ENTRIES = 'ctl.entries';
const KIND_CTL_SUM = 'ctl.sum';
const KIND_CTL_HAVE = 'ctl.have';
const URGENT_ENTRIES: ReadonlySet<string> = new Set(['takeover', 'relation', 'talk-only', 'deleted', 'restored']);
export const CONTROL_KINDS: ReadonlySet<string> = new Set([KIND_CTL_ENTRIES, KIND_CTL_SUM, KIND_CTL_HAVE]);
/** The group every control frame travels in. Hashed so the relay, which sees group names, learns nothing about the set. */
export const controlGroup = (setId: Buffer, scope?: string): string => 'ctl.' + createHash('sha256').update('youcoded-mesh/v1/control-group\0').update(setId).update(scope ? `\0${scope}` : '').digest('hex').slice(0, 32);

// WHY answers cover many chats at once: the relay takes about five stored messages a second from a device, so one message per chat kept a person with a thousand chats waiting for many minutes
const MAX_ENTRIES_PER_FRAME = 128;
const MAX_ENTRY_BYTES_PER_FRAME = 256 * 1024;
const MAX_CHATS_PER_SUM = 200;
const MAX_IDS_PER_HAVE = 20000;
const MAX_CHAT = 256;
/** The name a chat's summary is kept under beside the log. */
const SUMMARY = 'summary';
const bad = (what: string): never => { throw new RangeError(what); };

/** The part of the store this service uses (a real ChatStore satisfies it, and so does a test double). */
export interface ControlStoreLike {
  appendControl(e: ControlEntry): Promise<'ok' | 'parked' | 'duplicate'>;
  controlLog(chat: string): Promise<ControlEntry[]>;
  controlChats(): Promise<string[]>;
}
/** The part of the link this service uses (the replicator's `ReplicatorLink` is the same shape). */
interface ControlLink {
  sendLive(a: { group: string; kind: string; body: CborValue; to?: Buffer; yields?: boolean; keep?: string }): boolean;
  sendDurable(a: { group: string; kind: string; body: CborValue; to?: Buffer; lane?: 'live' }): Promise<{ counter: number }>;
  follow(group: string, news?: boolean): void;
}
export interface ControlFrame { group: string; header: { kind: string; from: Buffer }; body: unknown }
export interface ControlLogOptions {
  store: ControlStoreLike;
  identity: DeviceIdentity;
  /** Public signing key of a device the roster introduced, REMOVED ones included (use `RosterVerifier.keyFor`): what a removed device wrote before its removal still counts (decide.ts, "a removed device's past"), so it must not be refused on arrival. Unknown devices are refused. */
  signKeyFor: (device: Buffer) => Buffer | null | undefined;
  link: ControlLink;
  setId: Buffer;
  /**
   * A SECOND log on the same link and store (the personal records: tags, projects). WHY a log of its own and not more keys in the chat log: the chat log's every key is a chat (the chat list, host duties and the move rules all walk it), and a build that
   * does not know records must never see them as chats. Its own group name keeps its frames apart; `owns` says which keys belong to it, and the other log refuses and hides the rest.
   */
  scope?: { name: string; owns: (key: string) => boolean };
  /** Where the values that only the newest of counts are kept (summaries, read state). Absent: they are entries like the rest. */
  beside?: Beside;
  /** Display time only (never used to decide anything). */
  now?: () => number;
  /** Called with the chat id whenever its row may have changed (an entry made here or taken from a peer). */
  onChange?: (chat: string) => void;
  /** Said by name when something is refused or a send failed; never carries entry content. */
  log?: (event: string, fields?: Record<string, string | number | boolean>) => void;
}

interface Beside {
  set(key: string, name: string, value: string): Promise<SignedEntry>;
  all(key: string): Array<{ name: string; value: string; at: number }>;
}

interface Cached { n: number; parsed: ParsedEntry[]; chat: ChatControl; digest: string }

export class ControlLog {
  readonly #o: ControlLogOptions;
  readonly #group: string;
  readonly #cache = new Map<string, Cached>();
  /** One thing at a time: a rename made right after another must see it, or the two would race instead of one following the other. */
  #queue: Promise<unknown> = Promise.resolve();
  readonly refused: Record<string, number> = {};

  constructor(o: ControlLogOptions) { this.#o = o; this.#group = controlGroup(o.setId, o.scope?.name); }
  /** Does this key belong to this log? (The chat log owns every key that is not a record's.) */
  /** When this chat last had a line, as far as entries already read say (0 = not known). */
  lastLineAt(chat: string): number { const c = this.#cache.get(chat)?.chat; return c ? this.withBeside(chat, c).summary?.lastLineAt ?? 0 : 0; }

  /** A row with the values kept beside the log: for each, the latest written (read-up-to: the furthest). */
  private withBeside(chat: string, row: ChatControl): ChatControl {
    const all = this.#o.beside?.all(chat);
    if (!all?.length) return row;
    const nowMs = (this.#o.now ?? Date.now)();
    const out = { ...row, settings: { ...row.settings }, settingsAt: { ...row.settingsAt } };
    // WHY a time from a clock that is wrong counts as the oldest rather than not at all: the value still shows where nothing else was written
    const age = (at: number): number => (plausibleAt(at, nowMs) ? at : 0);
    for (const v of [...all].sort((a, b) => age(a.at) - age(b.at))) {
      if (v.name === SUMMARY) {
        let s: ReturnType<typeof summaryOf> = null;
        try { s = summaryOf(JSON.parse(v.value)); } catch { /* benign: not a summary this build reads */ }
        if (!s) continue;
        const { kind: _kind, ...summary } = s;
        out.summary = summary;
        if (row.titleSource !== 'renamed') { out.title = s.title; out.titleSource = s.title ? 'summary' : null; }
      } else if (SETTING_FIELDS[v.name]?.beside && fieldFits(v.name, chat)) {
        const value = cleanedSetting(v.name, v.value);
        if (value === null || (SETTING_FIELDS[v.name].merge === 'highest' && Number(value) < Number(out.settings[v.name] ?? 0))) continue;
        out.settings[v.name] = value; out.settingsAt[v.name] = age(v.at);
      }
    }
    return out;
  }
  private owns(key: string): boolean { return this.#o.scope ? this.#o.scope.owns(key) : true; }
  private async ownedChats(): Promise<string[]> { return (await this.#o.store.controlChats()).filter((c) => this.owns(c)); }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(fn, fn);
    // WHY failureCode: the class name alone ("StoreError") hid which refusal it was (store-locked, closed, disk-full); the code names it, never entry content
    this.#queue = run.catch((e) => { this.#o.log?.('control-step-failed', { reason: failureCode(e) }); });
    return run;
  }

  /** Follow the control group and tell the peers what this device holds. Call once after the link is up. */
  /** The relay group this log's entries arrive in. */
  get group(): string { return this.#group; }
  // WHY a failure here is dropped: one file that cannot be read this moment must not stop the Mesh from starting; this is said again on the timer
  async start(): Promise<void> { this.#o.link.follow(this.#group, !this.#o.scope?.name); await this.announce().catch(() => undefined /* benign: serial() has logged it */); }

  // ---------------------------------------------------------------- making entries (the API the service and the host code call)
  claim(chat: string, a: { head: { segment: number; lines: number; hash: string }; ranHere?: boolean; combine?: { rule: number; lines: number; hash: string } }): Promise<SignedEntry> {
    return this.make(chat, { kind: 'claim', host: this.#o.identity.deviceId, ranHere: a.ranHere ? this.#o.identity.deviceId : null, head: a.head, ...(a.combine ? { combine: a.combine } : {}) });
  }
  summary(chat: string, a: { title?: string | null; projectId?: string | null; projectDir?: string; projectRel?: string; projectName?: string | null; lastLineAt: number; lines: number; replyEndLines?: number; model?: string | null }): Promise<SignedEntry> {
    if (this.#o.beside) return this.#o.beside.set(chat, SUMMARY, JSON.stringify(summaryValue({ kind: 'summary', ...a })));
    return this.make(chat, { kind: 'summary', ...a });
  }
  rename(chat: string, title: string, at?: number): Promise<SignedEntry> { return this.make(chat, { kind: 'renamed', title }, at, at !== undefined); }
  flag(chat: string, name: string, on: boolean, at?: number): Promise<SignedEntry> { return this.make(chat, { kind: 'flag', name, on }, at, at !== undefined); }
  segment(chat: string, a: { segment: number; previousHead?: { segment: number; lines: number; hash: string } | null }): Promise<SignedEntry> {
    return this.make(chat, { kind: 'segment', ...a });
  }

  // ---- Phase 5 (host changes): the entries a device writes when hosting changes, and the answer decide gives. The RULES for when to write each are in decide.ts's header;
  // the service decides WHEN (a user tapped Continue here, a takeover learned of, a pending chat needs a relation).
  takeover(chat: string, a: { parent: string[]; segment: number; atLines: number; atHash: string; reason: 'chip' | 'host-offline' | 'host-removed' | 'no-connection' | 'hand-over'; knowing?: boolean; to?: Buffer; mode?: string }): Promise<SignedEntry> {
    return this.make(chat, { kind: 'takeover', ...a, to: a.to ?? this.#o.identity.deviceId });
  }
  relation(chat: string, a: { a: string; b: string; prefix: boolean; basis?: 'combine' }): Promise<SignedEntry> { return this.make(chat, { kind: 'relation', ...a }); }
  bound(chat: string, runtimeSessionId: string): Promise<SignedEntry> { return this.make(chat, { kind: 'bound', runtimeSessionId }); }
  /** Set one named value (settings.ts). `at` is the time the value was really set, when that is older than now (an imported record keeps its own time, so a re-import or a second device's import says the same thing); never lower than the hybrid clock allows. */
  setting(chat: string, field: string, value: string | boolean, at?: number, keepAt = false): Promise<SignedEntry> {
    if (this.#o.beside && SETTING_FIELDS[field]?.beside && typeof value === 'string') return this.#o.beside.set(chat, field, value);
    return this.make(chat, { kind: 'setting', field, value }, at, keepAt);
  }
  talkOnly(chat: string, on: boolean, version?: string | null): Promise<SignedEntry> { return this.make(chat, { kind: 'talk-only', on, version }); }
  deleted(chat: string, version?: string | null): Promise<SignedEntry> { return this.make(chat, { kind: 'deleted', version }); }
  restored(chat: string, deleted: string): Promise<SignedEntry> { return this.make(chat, { kind: 'restored', deleted }); }

  /** The full host-change answer for one chat (decide.ts) against the roster as it is NOW. The service builds `roster` with `rosterView(verifier, rosterEntries)`. */
  decision(chat: string, roster: DecideRoster): Promise<Decision & DecisionTools> {
    return this.serial(async () => { const d = decide(chat, (await this.load(chat)).parsed, roster); d.control = this.withBeside(chat, d.control); return d; });
  }
  /** Every chat that has control entries. */
  chats(): Promise<string[]> { return this.serial(() => this.ownedChats()); }
  /** The ids a new entry of this chat should cite, and every entry held (for the duties the service writes: relations, releases). */
  entries(chat: string): Promise<ParsedEntry[]> { return this.serial(async () => [...(await this.load(chat)).parsed]); }

  private make(chat: string, n: NewEntry, atHint?: number, keepAt = false): Promise<SignedEntry> {
    return this.serial(async () => {
      const heads = headsOf((await this.load(chat)).parsed);
      // WHY `keepAt` (the one-time import only): an imported value carries the time it was really set, and the hybrid lift would raise it above entries this device has seen, so an old local value could out-rank a newer value from a device whose entry has not arrived yet. The import compares times itself before it writes (mesh-records-bridge.ts), so the time is kept exactly.
      // WHY a hybrid clock: `at` breaks ties between concurrent edits (fold.ts latest byTime). Taking at least 1 more than every entry this one saw means a device whose clock is wrong can only win a race against edits it did not see;
      // it can never out-rank an edit made after seeing it (that wins by what it saw, and its own time is later still).
      // WHY a bound on both sides (review: a hostile `at` of 2^53-1 poisoned the chat): entries more than a day past THIS device's clock are not counted when lifting (they are still held, ordered and shown), and the value written is held
      // to the same limit, so no entry can drag later writes up to the largest number the wire format allows. A normal chain (every writer within a day of the others) is lifted exactly as before.
      const nowMs = (this.#o.now ?? Date.now)();
      const seenAt = (await this.load(chat)).parsed.reduce((m, p) => (plausibleAt(p.entry.at, nowMs) ? Math.max(m, p.entry.at) : m), 0);
      const e = makeEntry(this.#o.identity, chat, n, heads, clampAt(keepAt && atHint !== undefined ? atHint : Math.max(atHint ?? nowMs, seenAt + 1), nowMs));
      await this.take(e);                                   // durable first
      // WHY some go with what a person is waiting for: they are written when a chat changes hands or is removed by hand, and behind a first copy's thousands of names they would take minutes
      this.send(KIND_CTL_ENTRIES, { entries: [encodeEntry(e)] }, undefined, undefined, URGENT_ENTRIES.has(n.kind) ? 'live' : undefined);   // then the others (a lost send is healed by the next sum exchange)
      return e;
    });
  }

  // ---------------------------------------------------------------- reading
  /** The chat-list fields of one chat (design 6.5), folded from every entry held. */
  row(chat: string): Promise<ChatControl> { return this.serial(async () => this.withBeside(chat, (await this.load(chat)).chat)); }
  /** Every chat that has control entries, with its row. */
  rows(): Promise<ChatControl[]> {
    return this.serial(async () => { const out: ChatControl[] = []; for (const c of await this.ownedChats()) out.push(this.withBeside(c, (await this.load(c)).chat)); return out; });
  }

  /** Cached by the number of entries the store holds; re-read only when it changed. The store is the only copy. */
  private async load(chat: string): Promise<Cached> {
    const raw = await this.#o.store.controlLog(chat);
    const hit = this.#cache.get(chat);
    if (hit && hit.n === raw.length) return hit;
    const parsed: ParsedEntry[] = [];
    for (const r of raw) {
      try {
        // Stored entries were checked when they arrived. Here they are only READ (the author may have been removed since; its entries still count).
        const { entry, body } = readStored(r.body);
        parsed.push({ entry, idHex: entry.id.toString('hex'), seenHex: entry.seen.map((s) => s.toString('hex')), body });
      } catch (e) {
        // A record that no longer reads is named and left out of the fold; it stays in the store.
        this.#o.log?.('control-unreadable-record', { reason: e instanceof ControlRefused ? e.why : 'error' });
      }
    }
    const next: Cached = { n: raw.length, parsed, chat: fold(chat, parsed), digest: digestOf(parsed.map((p) => p.idHex)) };
    this.#cache.set(chat, next);
    return next;
  }

  // ---------------------------------------------------------------- taking entries in
  /** Check and store one entry (from a peer or made here). Returns 'duplicate' when it was already held. Throws ControlRefused, by name, for anything not acceptable. */
  accept(raw: Uint8Array): Promise<'new' | 'duplicate'> {
    return this.serial(async () => {
      let opened: ReturnType<typeof openEntry>;
      try { opened = openEntry(raw, this.#o.signKeyFor); } catch (e) { if (e instanceof ControlRefused) this.#o.log?.('control-refused', { why: e.why }); throw e; }
      // WHY refused by name (not quietly dropped): an entry for a key this log does not own was sent to the wrong log, which only a broken or hostile member does
      if (!this.owns(opened.entry.chat as string)) { this.#o.log?.('control-refused', { why: 'wrong-log' }); throw new ControlRefused('no-chat', 'wrong log'); }
      return this.take(opened.entry);
    });
  }

  private async take(e: SignedEntry): Promise<'new' | 'duplicate'> {
    const chat = e.chat as string;
    const have = await this.load(chat);
    if (have.parsed.some((p) => p.idHex === e.id.toString('hex'))) return 'duplicate';
    const r = await this.#o.store.appendControl(toStoreEntry(e));
    if (r === 'duplicate') return 'duplicate';
    this.#cache.delete(chat);
    this.#o.onChange?.(chat);
    return 'new';
  }

  // ---------------------------------------------------------------- frames
  private send(kind: string, body: CborValue, to?: Buffer, settled?: () => void, lane?: 'live'): void {
    this.#o.link.sendDurable({ group: this.#group, kind, body, ...(to ? { to } : {}), ...(lane ? { lane } : {}) }).catch((e) => {
      this.#o.log?.('control-send-failed', { kind, reason: e instanceof Error ? e.message.slice(0, 60) : 'error' });
    }).finally(() => settled?.());
  }

  /** Tell peers (one, or all) which chats this device holds and a fingerprint of each; they ask for whatever differs. Live and best effort: it is repeated. */
  /** `ask`: also ask the others to say what they hold (a device that holds nothing has nothing to announce, and would wait for their next round). */
  announce(to?: Buffer, ask = false): Promise<void> {
    return this.serial(async () => {
      const chats = await this.ownedChats();
      for (let i = 0; i < chats.length || i === 0; i += MAX_CHATS_PER_SUM) {
        const page: CborValue[] = [];
        for (const chat of chats.slice(i, i + MAX_CHATS_PER_SUM)) { const c = await this.load(chat); page.push({ chat, n: c.parsed.length, digest: Buffer.from(c.digest, 'hex') }); }
        this.#o.link.sendLive({ group: this.#group, kind: KIND_CTL_SUM, body: { chats: page, ...(ask && i === 0 ? { ask: true } : {}) }, ...(to ? { to } : {}), yields: true, keep: `sum/${this.#o.scope?.name ?? ''}/${to?.toString('hex') ?? ''}/${i}` });
      }
    });
  }

  /** A `ctl.` frame arrived. Throws FrameReject (so the link counts it by name) for a refused entry or a sender that is not on the roster. */
  async onFrame(f: ControlFrame): Promise<void> {
    if (f.group !== this.#group || !CONTROL_KINDS.has(f.header.kind)) return;
    if (!this.#o.signKeyFor(f.header.from)) throw new FrameReject('control-sender-unknown');
    const from = f.header.from;
    if (f.header.kind === KIND_CTL_ENTRIES) return this.onEntries(f.body);
    if (f.header.kind === KIND_CTL_SUM) return this.onSum(from, f.body);
    return this.onHave(from, f.body);
  }

  private async onEntries(body: unknown): Promise<void> {
    const raws = guard(() => { const m = asMap(body, 'ctl.entries'); return asArray(m.entries, 'entries', MAX_ENTRIES_PER_FRAME).map((v) => asBytes(v, 'entry')); });
    let refused: ControlRefused | null = null;
    // WHY every entry is tried before the first refusal is raised: one bad entry from a member must not hide the good ones sent with it.
    for (const raw of raws) {
      try { await this.accept(raw); } catch (e) {
        if (!(e instanceof ControlRefused)) throw e;
        this.refused[e.why] = (this.refused[e.why] ?? 0) + 1; refused ??= e;
      }
    }
    if (refused) throw new FrameReject(`control-${refused.why}`);
  }

  private async onSum(from: Buffer, body: unknown): Promise<void> {
    const sums = guard(() => { const m = asMap(body, 'ctl.sum'); return asArray(m.chats, 'chats', MAX_CHATS_PER_SUM).map((v) => { const c = asMap(v, 'sum'); return { chat: asText(c.chat, 'chat', MAX_CHAT), n: asUint(c.n, 'n'), digest: asBytes(c.digest, 'digest', 32).toString('hex') }; }); });
    await this.serial(async () => {
      const differing: Array<{ chat: string; c: Cached }> = [];
      for (const s of sums) {
        const mine = await this.load(s.chat);
        if (mine.digest === s.digest && mine.parsed.length === s.n) continue;
        differing.push({ chat: s.chat, c: mine });
      }
      this.sendHaves(differing, true, from);
    });
    if ((body as { ask?: unknown }).ask === true) await this.announce(from);
  }

  /** "These are the entry ids I hold", for many chats at once. WHY on the live lane only: the next announcement asks again, so keeping them would only pile the same question up behind itself. */
  private sendHaves(chats: Array<{ chat: string; c: Cached }>, ask: boolean, to: Buffer): void {
    let page: CborValue[] = []; let ids = 0;
    const flush = (): void => {
      if (page.length) this.#o.link.sendLive({ group: this.#group, kind: KIND_CTL_HAVE, body: { chats: page, ask }, to, yields: true, keep: `have/${this.#o.scope?.name ?? ''}/${to.toString('hex')}/${ask}/${(page[0] as { chat: string }).chat}` });
      page = []; ids = 0;
    };
    for (const { chat, c } of chats) {
      const own = c.parsed.slice(0, MAX_IDS_PER_HAVE).map((p) => p.entry.id);
      if (page.length >= MAX_CHATS_PER_SUM || ids + own.length > MAX_IDS_PER_HAVE) flush();
      page.push({ chat, ids: own }); ids += own.length;
    }
    flush();
  }

  /** Entries already on their way to each device. WHY: the same question arrives again with every announcement, and answering it again while the first answer still waits its turn made the queue grow without end. */
  readonly #leaving = new Map<string, Set<string>>();
  private sendEntries(entries: Array<{ idHex: string; entry: SignedEntry }>, to: Buffer): void {
    const key = to.toString('hex');
    const leaving = this.#leaving.get(key) ?? new Set<string>();
    this.#leaving.set(key, leaving);
    let page: Buffer[] = []; let ids: string[] = []; let bytes = 0;
    const flush = (): void => {
      if (!page.length) return;
      const sent = ids;
      this.send(KIND_CTL_ENTRIES, { entries: page }, to, () => { for (const id of sent) leaving.delete(id); });
      page = []; ids = []; bytes = 0;
    };
    for (const p of entries) {
      if (leaving.has(p.idHex)) continue;
      const raw = encodeEntry(p.entry);
      if (page.length >= MAX_ENTRIES_PER_FRAME || (page.length && bytes + raw.length > MAX_ENTRY_BYTES_PER_FRAME)) flush();
      leaving.add(p.idHex); ids.push(p.idHex); page.push(Buffer.from(raw)); bytes += raw.length;
    }
    flush();
  }

  private async onHave(from: Buffer, body: unknown): Promise<void> {
    const h = guard(() => {
      const m = asMap(body, 'ctl.have'); 
      let total = 0;
      const chats = asArray(m.chats, 'chats', MAX_CHATS_PER_SUM).map((v) => { const c = asMap(v, 'have'); const ids = asArray(c.ids, 'ids', MAX_IDS_PER_HAVE).map((i) => asBytes(i, 'id', 32).toString('hex')); total += ids.length; return { chat: asText(c.chat, 'chat', MAX_CHAT), ids: new Set(ids) }; });
      if (total > MAX_IDS_PER_HAVE) bad('ids');
      return { chats, ask: m.ask === true ? true : m.ask === false ? false : bad('ask') };
    });
    await this.serial(async () => {
      const lacking: Array<{ idHex: string; entry: SignedEntry }> = [];
      const mine: Array<{ chat: string; c: Cached }> = [];
      for (const one of h.chats) {
        const c = await this.load(one.chat);
        lacking.push(...c.parsed.filter((p) => !one.ids.has(p.idHex)));
        mine.push({ chat: one.chat, c });
      }
      this.sendEntries(lacking, from);
      // WHY the answer carries ask = false: the other side then sends what I lack, and neither side answers an answer, so two devices exchange one round and stop.
      if (h.ask) this.sendHaves(mine, false, from);
    });
  }
}
