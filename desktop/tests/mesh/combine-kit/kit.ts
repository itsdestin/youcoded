// Recheck kit: a small in-memory "mesh" of devices that run the REAL integrate code (HostChange duties, planRelation, decide, listChats) over
// array-backed copies. Nothing touches disk or the network. Copies are lists of raw chat lines (Buffers); the real combine chain reads them.
import { currentSeal } from '../../../src/main/mesh/control/seal';
import { createHash } from 'node:crypto';
import { Log, roster, DEVS, hexId, decide, planRelation, relatedPairs, makeEntry, readStored, encodeEntry, CHAT, M, type ParsedEntry, type DeviceIdentity, type NewEntry } from './harness';
import { combineHeadFor, scanCombine, countsForCombine, COMBINE_RULE, type LineSource } from '../../../src/main/mesh/control/combine-chain';
import { HostChange } from '../../../src/main/mesh/host-change';
import { analyseLine, replyEndStep, type ReplyState } from '../../../src/main/mesh/store/classify';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConfirmedPairs } from '../../../src/main/mesh/confirmed-pairs';
import { listChats } from '../../../src/main/mesh/chat-read';
export { Log, roster, DEVS, hexId, decide, planRelation, relatedPairs, makeEntry, readStored, encodeEntry, CHAT, M, countsForCombine, combineHeadFor, scanCombine, COMBINE_RULE, HostChange, listChats };
export type { ParsedEntry, DeviceIdentity, NewEntry, LineSource };

export const sha = (a: Buffer | string, b: Buffer | string): string => createHash('sha256').update(a).update(b).digest('hex');
export const ZERO = '00'.repeat(32);
/** The raw (store-level) chain over the first n lines. Any deterministic chain will do for the model. */
export const rawHashAt = (lines: Buffer[], n: number): string | null => { if (n > lines.length) return null; let h = ZERO; for (let i = 0; i < n; i++) h = sha(Buffer.from(h, 'hex'), lines[i]); return h; };
export const srcOf = (lines: Buffer[]): LineSource => ({ lines: async () => lines.length, read: async (a, b) => lines.slice(a, b) });
export const combineOfLines = async (chat: string, lines: Buffer[]) => (await combineHeadFor(chat, srcOf(lines))) as { rule: number; lines: number; hash: string };
/** What an honest device signs for its copy (raw head + combine head). */
export async function claimBody(dev: DeviceIdentity, chat: string, lines: Buffer[], ran = false): Promise<NewEntry> {
  return { kind: 'claim', host: dev.deviceId, ranHere: ran ? dev.deviceId : null, head: { segment: 0, lines: lines.length, hash: rawHashAt(lines, lines.length) as string }, combine: await combineOfLines(chat, lines) };
}
export const bytesKey = (b: Buffer): string => b.toString('hex');

// ---------------------------------------------------------------- the mini mesh
interface Held { writer: number; gen: number; lines: Buffer[] }
const wireOf = (writer: number, gen: number): Buffer => { const b = Buffer.alloc(16); b[0] = writer + 1; b[1] = gen; return b; };

export class SimDev {
  readonly entries = new Map<string, ParsedEntry>();
  /** every copy this device holds, by wire hex (its own, and replicas of the others' as of the last replication) */
  readonly held = new Map<string, Held>();
  clock = 0;
  /** copies (`writer:gen`) whose line bodies this device let go (the chain values stay, as in the real store) */
  readonly evicted = new Set<string>();
  /** the durable record of confirmed duplicate copies, in a folder of its own (a test can reload it or break its writes) */
  readonly dir: string;
  confirmed: ConfirmedPairs;
  /** Let this device's bodies of one copy go. */
  evict(h: { writer: number; gen: number }): void { this.evicted.add(`${h.writer}:${h.gen}`); }
  hc!: HostChange;
  constructor(readonly net: SimNet, readonly idx: number, readonly id: DeviceIdentity) {
    // a fuzz of thousands of histories keeps its records in memory only (no disk); a directed test writes the real file
    this.dir = net.disk ? fs.mkdtempSync(path.join(os.tmpdir(), 'combine-kit-')) : '/nonexistent-combine-kit';
    this.confirmed = new ConfirmedPairs(this.dir, net.disk ? undefined : async () => undefined);
    this.restart();
  }
  get hex(): string { return hexId(this.id); }
  /** A restart: the engine object (and its memory-only claim memo) is rebuilt; entries and copies persist. */
  restart(): void {
    const me = this;
    const ctl = {
      decision: async (chat: string, rv: unknown) => decide(chat, [...me.entries.values()], rv as never),
      entries: async () => [...me.entries.values()],
      // the real log's seal lookup (control/seal.ts), over the same entries
      currentSeal: async (chat: string, rv: unknown) => { const all = [...me.entries.values()]; return currentSeal(all, decide(chat, all, rv as never)); },
      claim: async (chat: string, a: { head: { segment: number; lines: number; hash: string }; ranHere?: boolean; combine?: { rule: number; lines: number; hash: string } }) =>
        me.write(chat, { kind: 'claim', host: me.id.deviceId, ranHere: a.ranHere ? me.id.deviceId : null, head: a.head, ...(a.combine ? { combine: a.combine } : {}) }),
      relation: async (chat: string, a: { a: string; b: string; prefix: boolean; basis?: 'combine' }) => me.write(chat, { kind: 'relation', ...a }),
      released: async (chat: string, a: Record<string, unknown>) => me.write(chat, { kind: 'released', ...a } as NewEntry),
      takeover: async (chat: string, a: Record<string, unknown>) => me.write(chat, { kind: 'takeover', to: me.id.deviceId, ...a } as NewEntry),
      deleted: async (chat: string, v?: string | null) => me.write(chat, { kind: 'deleted', version: v }),
      restored: async (chat: string, d: string) => me.write(chat, { kind: 'restored', deleted: d }),
    };
    const copyOf = (local: Buffer): Held => { for (const h of me.held.values()) if (wireOf(h.writer, h.gen).equals(local)) return h; throw new Error('no such copy'); };
    const rep = {
      versions: () => [...me.held.values()].map((h) => wireOf(h.writer, h.gen)),
      describe: (w: Buffer) => { for (const h of me.held.values()) if (wireOf(h.writer, h.gen).equals(w)) return { chatId: me.net.chat, runtime: 'claude-code', writer: me.net.devs[h.writer].id.deviceId }; return null; },
      localId: async (w: Buffer) => w, status: async () => ({ state: 'in-sync' }), peerView: () => [], peerAcks: () => [],
    };
    const store = {
      head: async (l: Buffer) => { const c = copyOf(l); return { lines: c.lines.length, hash: rawHashAt(c.lines, c.lines.length), evictedLines: me.evicted.has(`${c.writer}:${c.gen}`) ? c.lines.length : 0 }; },
      read: async (l: Buffer, _s: number, a: number, b: number) => { const c = copyOf(l); return me.evicted.has(`${c.writer}:${c.gen}`) ? 'evicted' : c.lines.slice(a, b); },
      hashAt: async (l: Buffer, _s: number, n: number) => rawHashAt(copyOf(l).lines, n),
      // WHY `i`, not `i + 1`: the real store's reply ends are 0-based positions of the reply's last line (a stand-in with a different rule hid an off-by-one in the takeover point)
      // WHY the real rule (review T1): "every assistant line is a finished reply" hid that a tool call or a lone last reply is NOT confirmed; the takeover cut for such a chat needs the real answer
      replyEnds: async (l: Buffer) => { let rs: ReplyState | null = null; const confirmed: number[] = []; copyOf(l).lines.forEach((x, i) => { const st = replyEndStep('claude-code', rs, analyseLine('claude-code', x), i); rs = st.rs; confirmed.push(...st.confirmed); }); return { confirmed, pending: null }; },
      summary: async (l: Buffer) => { const c = copyOf(l); return { lines: c.lines.length, conversationLines: c.lines.length, replyEnds: 0, title: null, cwd: null, model: null, lastAppendMs: 1 }; },
    };
    const rv = { decideView: () => ({ devices: () => this.net.devs.map((d) => d.hex), isKnown: () => true, isRemoved: () => false, removalsOf: () => [] }) };
    this.hc = new HostChange({ ctl: ctl as never, roster: rv as never, rep: rep as never, store: store as never, self: this.id.deviceId });
    this.listDeps = { control: { decision: (c: string) => this.hc.decision(c), chats: async () => [this.net.chat], entries: async () => [...this.entries.values()] }, rep, store, roster: { activeDevices: () => this.net.devs.map((d) => ({ deviceId: d.id.deviceId, name: d.hex.slice(0, 4) })) }, self: this.id.deviceId, confirmed: this.confirmed };
  }
  listDeps!: Record<string, unknown>;
  tips(): ParsedEntry[] { const cited = new Set([...this.entries.values()].flatMap((p) => p.seenHex)); return [...this.entries.values()].filter((p) => !cited.has(p.idHex)); }
  write(chat: string, n: NewEntry, seen?: ParsedEntry[]): ParsedEntry {
    const cited = seen ?? this.tips();
    const e = makeEntry(this.id, chat, n, cited.map((p) => Buffer.from(p.idHex, 'hex')), 1_000 + this.net.tick++);
    const { entry, body } = readStored(encodeEntry(e));
    const p: ParsedEntry = { entry, idHex: entry.id.toString('hex'), seenHex: entry.seen.map((s) => s.toString('hex')), body };
    this.entries.set(p.idHex, p); return Object.assign(p, { id: entry.id });
  }
  get own(): Held | undefined { let best: Held | undefined; for (const h of this.held.values()) if (h.writer === this.idx && (!best || h.gen > best.gen)) best = h; return best; }
  /** Put (or replace) this device's own copy at a generation. */
  setOwn(lines: Buffer[], gen = 0): void { this.held.set(`${this.idx}:${gen}`, { writer: this.idx, gen, lines: [...lines] }); }
  append(lines: Buffer[]): void { const o = this.own as Held; o.lines.push(...lines); }
  async list() { return listChats(this.listDeps as never); }
  async decision() { return this.hc.decision(this.net.chat); }
  async duties(): Promise<void> { await this.hc.duties(this.net.chat); }
}

export class SimNet {
  devs: SimDev[] = []; tick = 0;
  constructor(n: number, readonly chat = CHAT, readonly disk = true) { for (let i = 0; i < n; i++) this.devs.push(new SimDev(this, i, DEVS[i])); }
  /** Control entries travel: b learns everything a holds (and the reverse when both=true). */
  syncEntries(a: SimDev, b: SimDev, both = true): void { for (const e of a.entries.values()) b.entries.set(e.idHex, e); if (both) for (const e of b.entries.values()) a.entries.set(e.idHex, e); }
  /** Chat lines travel: `to` holds `from`'s own copies as they are now (append-only: never replaces a longer replica it already holds unless the new one extends it). */
  replicate(from: SimDev, to: SimDev): void {
    if (from === to) return;
    for (const h of from.held.values()) {
      if (h.writer !== from.idx) continue;
      const k = `${h.writer}:${h.gen}`; const have = to.held.get(k);
      const extends_ = !have || (h.lines.length >= have.lines.length && have.lines.every((l, i) => l.equals(h.lines[i])));
      if (extends_) to.held.set(k, { writer: h.writer, gen: h.gen, lines: [...h.lines] });
    }
  }
  syncAll(): void { for (const a of this.devs) for (const b of this.devs) { this.syncEntries(a, b, false); this.replicate(a, b); } }
  async dutiesAll(rounds = 6): Promise<void> {
    for (let r = 0; r < rounds; r++) {
      const before = this.devs.reduce((n, d) => n + d.entries.size, 0);
      for (const d of this.devs) { await d.duties(); this.syncAll(); }
      if (this.devs.reduce((n, d) => n + d.entries.size, 0) === before) break;
    }
  }
}

/** The one unacceptable outcome, from one viewer's point of view: a copy the viewer holds that is NOT listed, yet holds a counted line that no listed copy holds.
 *  Returns the hidden-only lines (as hex keys) and, separately, hidden-only lines that the deny-list says do not count. */
export async function hiddenOnly(v: SimDev): Promise<{ counted: string[]; denied: string[]; listedWires: string[] }> {
  const rows = await v.list();
  const listed = new Set<string>(rows.flatMap((r: { versions: Array<{ version: string }> }) => r.versions.map((x) => x.version)));
  const have = new Map<string, Held>([...v.held.values()].map((h) => [wireOf(h.writer, h.gen).toString('hex'), h]));
  const shown = new Set<string>(); for (const w of listed) for (const l of have.get(w)?.lines ?? []) shown.add(bytesKey(l));
  const counted: string[] = []; const denied: string[] = [];
  for (const [w, h] of have) if (!listed.has(w)) for (const l of h.lines) if (!shown.has(bytesKey(l))) (countsForCombine(l) ? counted : denied).push(bytesKey(l));
  return { counted: [...new Set(counted)], denied: [...new Set(denied)], listedWires: [...listed] };
}
export { Log as EntryLog };
export { sha as shaOf };
