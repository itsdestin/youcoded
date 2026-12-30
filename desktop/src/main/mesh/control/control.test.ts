// Control log, Phase 2 subset: entries are signed, ordered by what their author had seen, copied between devices over the link,
// and folded into the same chat-list row on every device. Synthetic data only; no network, no timers (the fake link delivers when the test says).
import { describe, it, expect, afterEach } from 'vitest';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { ChatStore } from '../store';
import { ControlStore } from '../store/control';
import { realFs } from '../store/fsio';
import { FaultFs, InjectedCrash } from '../../../../tests/mesh/support/store/fault-fs';
import { tmpRoot, rng } from '../../../../tests/mesh/support/store/testkit';
import { generateIdentity, type DeviceIdentity } from '../crypto/identity';
import { decode, encode, type CborValue } from '../crypto/cbor';
import { encodeEntry, signEntry } from '../crypto/roster';
import { FrameReject } from '../link';
import { ControlLog, ControlRefused, fold, headsOf, makeEntry, type ControlFrame, type ControlStoreLike, type ParsedEntry } from './index';
import { readStored, toStoreEntry } from './entries';

const CHAT = 'synthetic:chat-1';
const HEAD = { segment: 0, lines: 4, hash: 'ab'.repeat(32) };
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const c of cleanups.splice(0)) await c(); });

/** A set of devices on one fake link. `pump()` delivers every queued frame (as bytes, like the real link) until the world is quiet. */
class World {
  readonly roster = new Map<string, Buffer>();
  readonly devs = new Map<string, Dev>();
  queue: Array<{ from: Dev; to?: string; kind: string; body: CborValue }> = [];
  dropAll = false;
  frames = 0;
  /** A send queue that has not left yet: durable frames are taken but never confirmed. */
  stuck = false;
  durable: string[] = [];
  async add(name: string, dir?: string): Promise<Dev> {
    const t = dir ? null : await tmpRoot('mesh-control-');
    if (t) cleanups.push(t.cleanup);
    const d = new Dev(this, name, dir ?? t!.dir);
    await d.open();
    this.devs.set(name, d);
    this.roster.set(d.id.deviceId.toString('hex'), d.id.signKey);
    return d;
  }
  async pump(): Promise<void> {
    for (let guard = 0; this.queue.length && guard < 10000; guard++) {
      const m = this.queue.shift()!;
      if (this.dropAll) continue;
      for (const d of this.devs.values()) {
        if (d === m.from || d.offline || (m.to && m.to !== d.id.deviceId.toString('hex'))) continue;
        this.frames++;
        const f: ControlFrame = { group: d.groupSeen(m), header: { kind: m.kind, from: m.from.id.deviceId }, body: decode(encode(m.body)) };
        try { await d.log.onFrame(f); } catch (e) { d.refusals.push(e instanceof FrameReject ? e.why : String(e)); }
      }
    }
    expect(this.queue.length).toBe(0);
  }
  /** Both ways: each device says what it holds; the exchange runs until quiet. */
  async sync(): Promise<void> { for (const d of this.devs.values()) if (!d.offline) await d.log.announce(); await this.pump(); }
}
class Dev {
  /** This device's wall clock; a test sets it far ahead or behind to stand for a wrong clock. */
  clock = 1_700_000_000_000;
  lanes: Array<string | undefined> = [];
  store!: ChatStore; log!: ControlLog; offline = false; refusals: string[] = []; changed: string[] = [];
  readonly id: DeviceIdentity = generateIdentity();
  #group = '';
  constructor(readonly w: World, readonly name: string, readonly dir: string) {}
  groupSeen(m: { body: CborValue }): string { return this.#group; }
  async open(): Promise<void> {
    this.store = await ChatStore.open(this.dir);
    this.log = new ControlLog({
      store: this.store, identity: this.id, setId: Buffer.alloc(32, 7), now: () => this.clock,
      signKeyFor: (dev) => this.w.roster.get(dev.toString('hex')) ?? null,
      onChange: (c) => this.changed.push(c),
      link: {
        follow: (g) => { this.#group = g; },
        sendLive: (a) => { this.#group = a.group; this.w.queue.push({ from: this, to: a.to?.toString('hex'), kind: a.kind, body: a.body }); return true; },
        sendDurable: async (a) => { this.#group = a.group; this.w.durable.push(a.kind); this.lanes.push(a.lane); if (this.w.stuck) await new Promise(() => { /* never leaves */ }); this.w.queue.push({ from: this, to: a.to?.toString('hex'), kind: a.kind, body: a.body }); return { counter: 1 }; },
      },
    });
    await this.log.start();
  }
  /** A process restart: the store is closed (everything it acknowledged is on disk) and a new service opens the same folder. */
  async restart(): Promise<void> { await this.store.close(); await this.open(); }
}

describe('a change made on one device shows on another', () => {
  it('an entry made when a chat changes hands leaves ahead of a first copy; a name or a summary waits its turn', async () => {
    const w = new World(); const a = await w.add('A');
    const claimed = await a.log.claim(CHAT, { head: HEAD }); await a.log.summary(CHAT, { lastLineAt: 5, lines: 4 }); await a.log.rename(CHAT, 'n');
    a.lanes.length = 0;
    await a.log.takeover(CHAT, { parent: [claimed.id.toString('hex')], segment: 0, atLines: HEAD.lines, atHash: HEAD.hash, reason: 'chip' });
    expect(a.lanes).toEqual(['live']);
    a.lanes.length = 0;
    await a.log.rename(CHAT, 'm');
    expect(a.lanes).toEqual([undefined]);
  });

  it('rename and flag made on A show on B, and the fold fields are the same', async () => {
    const w = new World(); const a = await w.add('A'); const b = await w.add('B');
    await a.log.claim(CHAT, { head: HEAD, ranHere: true });
    await a.log.summary(CHAT, { title: 'Auto title', projectName: 'Proj', lastLineAt: 5, lines: 4, replyEndLines: 4, model: 'm-1' });
    await w.pump();
    expect((await b.log.row(CHAT)).title).toBe('Auto title');
    await a.log.rename(CHAT, 'My name');
    await a.log.flag(CHAT, 'complete', true);
    await w.pump();
    const rb = await b.log.row(CHAT);
    expect(rb).toEqual(await a.log.row(CHAT));
    expect(rb).toMatchObject({ host: a.id.deviceId.toString('hex'), title: 'My name', titleSource: 'renamed', flags: { complete: true }, hostConflict: false, waiting: 0 });
    expect(rb.summary).toMatchObject({ projectName: 'Proj', model: 'm-1', lines: 4 });
    expect(b.changed).toContain(CHAT);
  });

  it('a rename made after seeing another rename wins over it, on both devices', async () => {
    const w = new World(); const a = await w.add('A'); const b = await w.add('B');
    await a.log.rename(CHAT, 'zzz first'); await w.pump();
    await b.log.rename(CHAT, 'aaa second'); await w.pump();
    expect((await a.log.row(CHAT)).title).toBe('aaa second');
    expect((await b.log.row(CHAT)).title).toBe('aaa second');
  });

  it('a tag change (flag named tag:<tag id>) made on A shows on B', async () => {
    const w = new World(); const a = await w.add('A'); const b = await w.add('B');
    await a.log.claim(CHAT, { head: HEAD, ranHere: true }); await w.pump();
    const name = 'tag:tag_5a717959-7498-4b7c-98b7-e6fa73daa04e';
    await a.log.flag(CHAT, name, true); await w.pump();
    expect((await b.log.row(CHAT)).flags).toEqual({ [name]: true });
  });
  it('a flag switched off later reads off', async () => {
    const w = new World(); const a = await w.add('A'); const b = await w.add('B');
    await a.log.flag(CHAT, 'complete', true); await w.pump();
    await b.log.flag(CHAT, 'complete', false); await w.pump();
    expect((await a.log.row(CHAT)).flags).toEqual({ complete: false });
  });
});

describe('a chat closed by the person (the `closed` flag)', () => {
  it('reaches a device that was OFF at the time as soon as it is back, and reads off again when the chat is opened again', async () => {
    const w = new World(); const a = await w.add('A'); const b = await w.add('B');
    await a.log.claim(CHAT, { head: HEAD, ranHere: true }); await w.pump();
    b.offline = true;
    await a.log.flag(CHAT, 'closed', true); await w.pump();
    b.changed.length = 0;
    b.offline = false; await w.sync();                                   // B comes back and hears what it missed
    expect(b.changed).toContain(CHAT);                                    // ...which is what makes the app close/forget the chat on that device
    expect((await b.log.row(CHAT)).flags.closed).toBe(true);
    await b.log.flag(CHAT, 'closed', false); await w.pump();              // opened again anywhere
    expect((await a.log.row(CHAT)).flags.closed).toBe(false);
  });
  it('a device that is not in the set cannot close a chat for the others (its entry is refused)', async () => {
    const w = new World(); const a = await w.add('A'); const stranger = await w.add('S'); w.roster.delete(stranger.id.deviceId.toString('hex'));
    await a.log.claim(CHAT, { head: HEAD, ranHere: true }); await w.pump();
    await stranger.log.flag(CHAT, 'closed', true); await w.pump();
    expect((await a.log.row(CHAT)).flags.closed).toBeUndefined();
  });
});

describe('names across two devices, before and after a move', () => {
  const titles = async (a: Dev, b: Dev) => [(await a.log.row(CHAT)).title, (await b.log.row(CHAT)).title];
  it('renames made on each side agree on both devices, before and after the chat moves', async () => {
    const w = new World(); const a = await w.add('A'); const b = await w.add('B');
    await a.log.claim(CHAT, { head: HEAD, ranHere: true });
    await a.log.summary(CHAT, { title: 'Generated', lastLineAt: 1, lines: 4, replyEndLines: 4 }); await w.pump();
    await a.log.rename(CHAT, 'A renames'); await w.pump();
    expect(await titles(a, b)).toEqual(['A renames', 'A renames']);
    await b.log.rename(CHAT, 'B renames'); await w.pump();
    expect(await titles(a, b)).toEqual(['B renames', 'B renames']);
    // the chat moves: B becomes the host (a claim), and the name stays the shared one on both
    await b.log.claim(CHAT, { head: HEAD, ranHere: true }); await w.pump();
    expect(await titles(a, b)).toEqual(['B renames', 'B renames']);
    // a rename made on the old host after the move shows on the new host too, and so does the next one the other way
    await a.log.rename(CHAT, 'A after move'); await w.pump();
    expect(await titles(a, b)).toEqual(['A after move', 'A after move']);
    await b.log.rename(CHAT, 'B after move'); await w.pump();
    expect(await titles(a, b)).toEqual(['B after move', 'B after move']);
  });
  it('a generated title never beats a person\'s rename, but a newer generated title replaces an older one', async () => {
    const w = new World(); const a = await w.add('A'); const b = await w.add('B');
    await a.log.claim(CHAT, { head: HEAD, ranHere: true });
    await a.log.summary(CHAT, { title: 'First generated', lastLineAt: 1, lines: 4, replyEndLines: 4 }); await w.pump();
    await a.log.summary(CHAT, { title: 'Second generated', lastLineAt: 2, lines: 8, replyEndLines: 8 }); await w.pump();
    expect(await titles(a, b)).toEqual(['Second generated', 'Second generated']);
    await b.log.rename(CHAT, 'Person'); await w.pump();
    await a.log.summary(CHAT, { title: 'Third generated', lastLineAt: 3, lines: 12, replyEndLines: 12 }); await w.pump();
    expect(await titles(a, b)).toEqual(['Person', 'Person']);
    expect((await a.log.row(CHAT)).titleSource).toBe('renamed');
  });
  it('flags set on either side agree too (priority and complete)', async () => {
    const w = new World(); const a = await w.add('A'); const b = await w.add('B');
    await a.log.claim(CHAT, { head: HEAD, ranHere: true });
    await a.log.flag(CHAT, 'priority', true); await b.log.flag(CHAT, 'complete', true); await w.pump();
    expect((await a.log.row(CHAT)).flags).toEqual({ priority: true, complete: true });
    expect((await b.log.row(CHAT)).flags).toEqual({ priority: true, complete: true });
  });
});

describe('a device with a wrong clock', () => {
  const YEAR = 365 * 24 * 3600 * 1000;
  it('a clock far AHEAD wins only races it did not see: a rename made after seeing it wins anyway', async () => {
    const w = new World(); const a = await w.add('A'); const b = await w.add('B');
    a.clock += 10 * YEAR;
    await a.log.rename(CHAT, 'from the future'); await w.pump();
    await b.log.rename(CHAT, 'made after seeing it'); await w.pump();
    expect((await a.log.row(CHAT)).title).toBe('made after seeing it');
    expect((await b.log.row(CHAT)).title).toBe('made after seeing it');
  });
  it('a race neither side saw: the far-ahead clock wins, the same on both devices', async () => {
    const w = new World(); const a = await w.add('A'); const b = await w.add('B');
    a.clock += 10 * YEAR; a.offline = true; b.offline = true;
    await a.log.rename(CHAT, 'ahead, unseen'); await b.log.rename(CHAT, 'normal, unseen'); await w.pump();
    a.offline = false; b.offline = false; await w.sync();
    expect((await a.log.row(CHAT)).title).toBe('ahead, unseen');
    expect((await b.log.row(CHAT)).title).toBe('ahead, unseen');
  });
  it('a clock far BEHIND still makes a rename that wins over every entry it had seen (it wins by what it saw, not by its time)', async () => {
    const w = new World(); const a = await w.add('A'); const b = await w.add('B');
    await a.log.rename(CHAT, 'normal first'); await w.pump();
    b.clock -= 10 * YEAR;
    const e = await b.log.rename(CHAT, 'behind but later');
    expect(e.at, 'its own (old) time: an entry from far past this clock is not counted, so nothing lifts it').toBe(b.clock);
    await w.pump();
    expect((await a.log.row(CHAT)).title).toBe('behind but later');
    expect((await b.log.row(CHAT)).title).toBe('behind but later');
  });
  it('the written time is at least 1 more than every entry the writer had seen, when the clocks are within the limit (a day)', async () => {
    const w = new World(); const a = await w.add('A'); const b = await w.add('B');
    a.clock += 3 * 3600_000;                                          // three hours ahead: an honest clock error
    const first = await a.log.rename(CHAT, 'one'); await w.pump();
    const second = await b.log.flag(CHAT, 'complete', true);
    expect(second.at).toBe(first.at + 1);
  });
  // review: `at` is any whole number a member picks; the lift used to follow it, so one absurd value stopped every later write of the chat
  it('a clock YEARS ahead no longer drags later writes up: they keep this device\'s own time, and the chat can still be written', async () => {
    const w = new World(); const a = await w.add('A'); const b = await w.add('B');
    a.clock += 5 * YEAR;
    const first = await a.log.rename(CHAT, 'from far ahead'); await w.pump();
    const second = await b.log.flag(CHAT, 'complete', true);
    expect(second.at, 'not lifted past the far-future entry').toBe(b.clock);
    expect(first.at).toBeGreaterThan(second.at);
    await w.pump();
    expect((await a.log.row(CHAT)).flags).toEqual({ complete: true }); expect((await b.log.row(CHAT)).title).toBe('from far ahead');
  });
  it('a hostile member\'s entry with at = 2^53-1 poisons nothing: every later write (rename, flag, seal-like) still works, and every device agrees', async () => {
    const w = new World(); const a = await w.add('A'); const b = await w.add('B'); const h = await w.add('H');
    const hostile = makeEntry(h.id, CHAT, { kind: 'renamed', title: 'hostile' }, [], Number.MAX_SAFE_INTEGER);
    for (const d of [a, b]) await d.log.onFrame({ group: d.groupSeen({ body: null }), header: { kind: 'ctl.entries', from: h.id.deviceId }, body: decode(encode({ entries: [encodeEntry(hostile)] })) });
    const e1 = await a.log.rename(CHAT, 'honest rename');                   // saw the hostile entry
    const e2 = await b.log.flag(CHAT, 'priority', true); const e3 = await a.log.rename(CHAT, 'and again');
    for (const e of [e1, e2, e3]) expect(e.at, 'each written time is a normal time near the clock').toBeLessThan(a.clock + 2 * 24 * 3600_000);
    await w.pump(); await w.sync();
    // the honest rename saw the hostile one, so it wins by what it saw, whatever either time says
    expect((await a.log.row(CHAT)).title).toBe('and again'); expect((await b.log.row(CHAT)).title).toBe('and again');
    expect(await a.log.row(CHAT)).toEqual(await b.log.row(CHAT));
  });
  it('a rename race neither side saw: a hostile far-future time never wins it, a far-but-possible clock still can, and every arrival order picks the same winner', () => {
    const pe = (e: ReturnType<typeof makeEntry>): ParsedEntry => ({ entry: e, idHex: e.id.toString('hex'), seenHex: [], body: readStored(encodeEntry(e)).body });
    const ids = [generateIdentity(), generateIdentity(), generateIdentity()];
    const hostile = pe(makeEntry(ids[0], CHAT, { kind: 'renamed', title: 'hostile' }, [], Number.MAX_SAFE_INTEGER));
    const honest = pe(makeEntry(ids[1], CHAT, { kind: 'renamed', title: 'honest' }, [], 1_700_000_000_000));
    const ahead = pe(makeEntry(ids[2], CHAT, { kind: 'renamed', title: 'ten years ahead' }, [], 1_700_000_000_000 + 10 * YEAR));
    for (const order of [[hostile, honest], [honest, hostile]]) expect(fold(CHAT, order).title).toBe('honest');
    for (const order of [[hostile, honest, ahead], [ahead, honest, hostile], [honest, ahead, hostile]]) expect(fold(CHAT, order).title, 'a clock ten years ahead (before 2100) still wins as it always did').toBe('ten years ahead');
  });
});

describe('settings (note, tag and project fields)', () => {
  const TAG = 'rec:tag-def:tag_1'; const PROJ = 'rec:project:garden';
  const parse = (e: ReturnType<typeof makeEntry>, seen: string[] = []): ParsedEntry => ({ entry: e, idHex: e.id.toString('hex'), seenHex: seen, body: readStored(encodeEntry(e)).body });
  const set = (who: ReturnType<typeof generateIdentity>, key: string, field: string, value: string | boolean, at: number, seen: Buffer[] = []) => makeEntry(who, key, { kind: 'setting', field, value }, seen, at);
  it('each field takes the newest edit; a later edit that saw the earlier one wins whatever its clock says', () => {
    const x = generateIdentity(); const y = generateIdentity();
    const a = set(x, CHAT, 'note', 'first', 100); const b = set(y, CHAT, 'note', 'second', 50, [a.id]);
    expect(fold(CHAT, [parse(a), parse(b, [a.id.toString('hex')])]).settings.note).toBe('second');
    const c = set(x, CHAT, 'note', 'later', 200); const d = set(y, CHAT, 'note', 'earlier', 100);
    expect(fold(CHAT, [parse(c), parse(d)]).settings.note).toBe('later');
    expect(fold(CHAT, [parse(d), parse(c)]).settings.note).toBe('later');
  });
  it('a cleared note is a real value; a stop, a removal and a delete never go back', () => {
    const x = generateIdentity(); const y = generateIdentity();
    expect(fold(CHAT, [parse(set(x, CHAT, 'note', 'text', 1)), parse(set(y, CHAT, 'note', '', 2))]).settings.note).toBe('');
    const stop = set(x, PROJ, 'stopped', true, 10); const unstop = set(y, PROJ, 'stopped', false, 99);
    expect(fold(PROJ, [parse(stop), parse(unstop)]).settings.stopped).toBe(true);
    expect(fold(TAG, [parse(set(x, TAG, 'deleted', true, 1)), parse(set(y, TAG, 'deleted', false, 9))]).settings.deleted).toBe(true);
  });
  it('a project rename and a stop made at the same time both count (different fields); the removal does not need the rename', () => {
    const x = generateIdentity(); const y = generateIdentity();
    const row = fold(PROJ, [parse(set(x, PROJ, 'displayName', 'Renamed', 5)), parse(set(y, PROJ, 'removed', true, 4)), parse(set(y, PROJ, 'stopped', true, 4))]);
    expect(row.settings).toEqual({ displayName: 'Renamed', removed: true, stopped: true });
  });
  it('a field that does not belong to its key is ignored, an unknown field is kept and ignored, and a bad value is refused', () => {
    const x = generateIdentity();
    expect(fold(PROJ, [parse(set(x, PROJ, 'label', 'wrong key kind', 1))]).settings).toEqual({});
    expect(fold(CHAT, [parse(set(x, CHAT, 'label', 'a tag field on a chat', 1))]).settings).toEqual({});
    const unknown = signEntry(x, { kind: 'setting', body: { field: 'brandNew', value: { any: 'shape' } }, seen: [], at: 1, chat: CHAT });
    const read = readStored(encodeEntry(unknown));
    expect(read.body).toMatchObject({ kind: 'setting', field: 'brandNew', known: false });
    expect(fold(CHAT, [{ entry: read.entry, idHex: read.entry.id.toString('hex'), seenHex: [], body: read.body }]).settings).toEqual({});
    expect(() => makeEntry(x, CHAT, { kind: 'setting', field: 'note', value: 'x'.repeat(8001) }, [], 1)).not.toThrow();   // cut to the limit, not refused
    const long = makeEntry(x, CHAT, { kind: 'setting', field: 'note', value: 'x'.repeat(9000) }, [], 1);
    expect((readStored(encodeEntry(long)).body as { value: string }).value.length).toBe(8000);
    expect(() => makeEntry(x, TAG, { kind: 'setting', field: 'label', value: '' }, [], 1)).toThrow();
    expect(() => makeEntry(x, TAG, { kind: 'setting', field: 'archived', value: 'yes' as never }, [], 1)).toThrow();
  });
  it('a note keeps its line breaks and loses control and direction characters', () => {
    const x = generateIdentity();
    const e = makeEntry(x, CHAT, { kind: 'setting', field: 'note', value: 'line one\r\nline\ttwo\u202e\u0007' }, [], 1);
    expect((readStored(encodeEntry(e)).body as { value: string }).value).toBe('line one\nline\ttwo');
  });
});

describe('an imported setting keeps its original time', () => {
  // review: a time given to a write (the import reads file dates) is held to the same day past the clock as everything else
  it('a time handed to a write is held to a day past this device\'s clock', async () => {
    const w = new World(); const a = await w.add('A');
    const e = await a.log.setting('rec:tag-def:tag_1', 'label', 'x', Number.MAX_SAFE_INTEGER, true);
    expect(e.at).toBe(a.clock + 24 * 3600_000);
  });
  it('is not raised above entries the writer has seen (a normal edit is), so an old value cannot out-rank a newer concurrent one', async () => {
    const w = new World(); const a = await w.add('A'); const b = await w.add('B');
    const KEY = 'rec:tag-def:tag_1';
    const seen = await a.log.setting(KEY, 'label', 'recent', 1_700_000_000_000 + 3_600_000); await w.pump();   // an hour past the clock: inside the limit, so it is counted
    const imported = await b.log.setting(KEY, 'color', 'tag-red', 1_000, true);
    expect(imported.at).toBe(1_000);                                  // kept exactly, although B had seen an entry far later
    const edited = await b.log.setting(KEY, 'color', 'tag-blue', 1_000);
    expect(edited.at).toBe(seen.at + 1);                              // a normal edit is lifted past what it saw
    // two concurrent values: the older original time loses even though it was written later
    const c = new World(); const x = await c.add('X'); const y = await c.add('Y'); x.offline = true; y.offline = true;
    await x.log.setting(KEY, 'label', 'newer original', 2_000, true);
    await y.log.setting(KEY, 'label', 'older original', 1_000, true);
    x.offline = false; y.offline = false; await c.sync();
    expect((await x.log.row(KEY)).settings.label).toBe('newer original');
    expect((await y.log.row(KEY)).settings.label).toBe('newer original');
  });
});

describe('concurrent changes converge', () => {
  it('two devices renaming at the same time (neither saw the other) end with the same name, whichever order they hear it in', async () => {
    for (const order of [0, 1]) {
      const w = new World(); const a = await w.add('A'); const b = await w.add('B');
      a.offline = true; b.offline = true;
      await a.log.rename(CHAT, 'name from A'); await b.log.rename(CHAT, 'name from B');
      await w.pump();
      a.offline = false; b.offline = false;
      if (order) { await b.log.announce(); await a.log.announce(); } else { await a.log.announce(); await b.log.announce(); }
      await w.pump();
      const ra = await a.log.row(CHAT); const rb = await b.log.row(CHAT);
      expect(ra).toEqual(rb);
      expect(['name from A', 'name from B']).toContain(ra.title);
    }
  });

  it('the winner of two concurrent renames is the LATER one by its own time; only at the same time does the lower id decide (rule 14)', () => {
    const x = generateIdentity(); const y = generateIdentity();
    const parse = (e: ReturnType<typeof makeEntry>): ParsedEntry => ({ entry: e, idHex: e.id.toString('hex'), seenHex: [], body: readStored(encodeEntry(e)).body });
    // made without seeing each other: the later time wins whichever way the ids fall, and in either order of arrival
    for (const [tx, ty, want] of [[1, 2, 'two'], [2, 1, 'one']] as const) {
      const e1 = makeEntry(x, CHAT, { kind: 'renamed', title: 'one' }, [], tx); const e2 = makeEntry(y, CHAT, { kind: 'renamed', title: 'two' }, [], ty);
      expect(fold(CHAT, [parse(e1), parse(e2)]).title).toBe(want);
      expect(fold(CHAT, [parse(e2), parse(e1)]).title).toBe(want);
    }
    // the same time: the lower id, the same on every device
    const f1 = makeEntry(x, CHAT, { kind: 'renamed', title: 'one' }, [], 5); const f2 = makeEntry(y, CHAT, { kind: 'renamed', title: 'two' }, [], 5);
    const low = f1.id.toString('hex') < f2.id.toString('hex') ? 'one' : 'two';
    expect(fold(CHAT, [parse(f1), parse(f2)]).title).toBe(low);
    expect(fold(CHAT, [parse(f2), parse(f1)]).title).toBe(low);
  });
  it('a rename made after seeing another still beats it, even with an OLDER clock (what was seen decides first)', () => {
    const x = generateIdentity(); const y = generateIdentity();
    const e1 = makeEntry(x, CHAT, { kind: 'renamed', title: 'first' }, [], 100);
    const e2 = makeEntry(y, CHAT, { kind: 'renamed', title: 'second' }, [e1.id], 50);
    const parse = (e: typeof e1, seen: string[]): ParsedEntry => ({ entry: e, idHex: e.id.toString('hex'), seenHex: seen, body: readStored(encodeEntry(e)).body });
    expect(fold(CHAT, [parse(e1, []), parse(e2, [e1.id.toString('hex')])]).title).toBe('second');
  });

  it('PROPERTY: any order and any duplication of the same entries gives the same row; entries missing a cause wait and then count', () => {
    const ids = [generateIdentity(), generateIdentity(), generateIdentity()];
    const r = rng(42);
    for (let run = 0; run < 60; run++) {
      const es: ReturnType<typeof makeEntry>[] = []; const parsed: ParsedEntry[] = [];
      const add = (e: ReturnType<typeof makeEntry>): void => { es.push(e); parsed.push({ entry: e, idHex: e.id.toString('hex'), seenHex: e.seen.map((s) => s.toString('hex')), body: readStored(encodeEntry(e)).body }); };
      for (let i = 0; i < 12; i++) {
        const who = ids[Math.floor(r() * 3)];
        // each author sees a random subset of what exists: a mix of chains and concurrency
        const seen = es.filter(() => r() < 0.4).slice(0, 5).map((e) => e.id);
        const k = Math.floor(r() * 4);
        const n = k === 0 ? { kind: 'renamed' as const, title: `t${i}` } : k === 1 ? { kind: 'flag' as const, name: r() < 0.5 ? 'complete' : 'star', on: r() < 0.5 } : k === 2 ? { kind: 'summary' as const, title: `s${i}`, lastLineAt: i, lines: i } : { kind: 'claim' as const, host: who.deviceId, head: HEAD };
        add(makeEntry(who, CHAT, n, seen, i));
      }
      const want = fold(CHAT, parsed);
      for (let p = 0; p < 8; p++) {
        const shuffled = [...parsed, ...parsed.filter(() => r() < 0.3)].sort(() => r() - 0.5);
        expect(fold(CHAT, shuffled)).toEqual(want);
      }
      // headsOf is order-free too
      expect(headsOf([...parsed].reverse()).map((b) => b.toString('hex'))).toEqual(headsOf(parsed).map((b) => b.toString('hex')));
      // drop one entry: everything that rests on it waits, the rest still counts, and putting it back restores the full answer
      const gone = parsed[0]; const rest = parsed.slice(1);
      const partial = fold(CHAT, rest);
      expect(partial.entryCount).toBe(rest.length);
      expect(partial.waiting).toBeGreaterThanOrEqual(0);
      expect(fold(CHAT, [...rest, gone])).toEqual(want);
    }
  });
});

describe('refusals are loud and by name', () => {
  it('an entry from a device that is not in the set is refused, and a frame carrying it is rejected', async () => {
    const w = new World(); const a = await w.add('A'); const b = await w.add('B');
    const stranger = generateIdentity();
    const e = makeEntry(stranger, CHAT, { kind: 'renamed', title: 'evil' }, [], 1);
    await expect(b.log.accept(encodeEntry(e))).rejects.toMatchObject({ name: 'ControlRefused', why: 'unknown-author' });
    // as a frame from a member (a peer passing it on)
    await expect(b.log.onFrame({ group: (await headGroup(b)), header: { kind: 'ctl.entries', from: a.id.deviceId }, body: decode(encode({ entries: [encodeEntry(e)] })) })).rejects.toBeInstanceOf(FrameReject);
    // and as a frame from the stranger itself
    await expect(b.log.onFrame({ group: (await headGroup(b)), header: { kind: 'ctl.entries', from: stranger.deviceId }, body: decode(encode({ entries: [encodeEntry(e)] })) })).rejects.toMatchObject({ why: 'control-sender-unknown' });
    expect((await b.log.row(CHAT)).entryCount).toBe(0);
    expect(b.refusals).toEqual([]);
  });

  it('a device that was removed from the set can no longer have entries taken', async () => {
    const w = new World(); const a = await w.add('A'); const b = await w.add('B');
    const e = makeEntry(a.id, CHAT, { kind: 'renamed', title: 'late' }, [], 1);
    w.roster.delete(a.id.deviceId.toString('hex'));
    await expect(b.log.accept(encodeEntry(e))).rejects.toMatchObject({ why: 'unknown-author' });
  });

  it('a bad signature is refused (a forged edit of a real entry)', async () => {
    const w = new World(); const a = await w.add('A'); const b = await w.add('B');
    const e = makeEntry(a.id, CHAT, { kind: 'renamed', title: 'real' }, [], 1);
    const forged = { ...e, body: { title: 'forged' } };                       // content changed, id and signature kept
    await expect(b.log.accept(encodeEntry(forged))).rejects.toMatchObject({ why: 'bad-signature' });
    const wrongSig = { ...e, signature: Buffer.alloc(64, 1) };
    await expect(b.log.accept(encodeEntry(wrongSig))).rejects.toMatchObject({ why: 'bad-signature' });
    // and one signed by A but claiming to be from B's device id
    const spoof = { ...e, device: b.id.deviceId };
    await expect(b.log.accept(encodeEntry(spoof))).rejects.toMatchObject({ why: 'bad-signature' });
    expect((await b.log.row(CHAT)).entryCount).toBe(0);
  });

  it('a claim that names another device as host is refused (one device cannot make another host)', async () => {
    const w = new World(); const a = await w.add('A'); const b = await w.add('B');
    const e = signEntry(a.id, { kind: 'claim', chat: CHAT, at: 1, body: { host: b.id.deviceId, ranHere: null, head: { segment: 0, lines: 1, hash: Buffer.alloc(32, 1) } } });
    await expect(b.log.accept(encodeEntry(e))).rejects.toMatchObject({ why: 'host-not-author' });
    expect(() => makeEntry(a.id, CHAT, { kind: 'claim', host: b.id.deviceId, head: HEAD }, [], 1)).toThrow(ControlRefused);
  });

  it('a takeover that names no host entry and does not say the host was removed is refused by name, and the honest entries sent with it still count', async () => {
    // WHY: a paired device that is not honest (or a build bug) can sign this shape. It must be a loud, named refusal at the door: never stored, so the fold of every
    // other entry of the chat (and of every other chat) is untouched, and the good entries sent in the same frame are not lost (control-log onEntries).
    const w = new World(); const a = await w.add('A'); const b = await w.add('B');
    const hostile = signEntry(a.id, { kind: 'takeover', chat: CHAT, at: 1, body: { parent: [], to: a.id.deviceId, segment: 0, atLines: 0, atHash: Buffer.alloc(32, 7), knowing: false, reason: 'chip' } });
    await expect(b.log.accept(encodeEntry(hostile))).rejects.toMatchObject({ name: 'ControlRefused', why: 'bad-body' });
    const honest = makeEntry(a.id, CHAT, { kind: 'renamed', title: 'still here' }, [], 2);
    const frame = { group: (await headGroup(b)), header: { kind: 'ctl.entries', from: a.id.deviceId }, body: decode(encode({ entries: [encodeEntry(hostile), encodeEntry(honest)] })) };
    await expect(b.log.onFrame(frame)).rejects.toMatchObject({ why: 'control-bad-body' });
    expect(b.log.refused['bad-body']).toBe(1); // counted by the frame path only (the direct accept above throws without counting)
    const row = await b.log.row(CHAT);
    expect(row.title).toBe('still here');
    expect(row.entryCount).toBe(1);
    // and the same shape that honestly says the host was removed is taken
    const removed = signEntry(a.id, { kind: 'takeover', chat: CHAT, at: 3, body: { parent: [], to: a.id.deviceId, segment: 0, atLines: 0, atHash: Buffer.alloc(32, 7), knowing: false, reason: 'host-removed' } });
    expect(await b.log.accept(encodeEntry(removed))).not.toBe('duplicate');
  });

  it('a body that does not read, an empty name, odd characters and unknown fields are refused or cleaned', async () => {
    const w = new World(); const a = await w.add('A'); const b = await w.add('B');
    for (const body of [{ title: '' }, { title: 5 }, { title: '​‮  ' }] as CborValue[]) {
      await expect(b.log.accept(encodeEntry(signEntry(a.id, { kind: 'renamed', chat: CHAT, at: 1, body })))).rejects.toMatchObject({ why: 'bad-body' });
    }
    await expect(b.log.accept(encodeEntry(signEntry(a.id, { kind: 'flag', chat: null, at: 1, body: { name: 'complete', on: true } })))).rejects.toMatchObject({ why: 'no-chat' });
    await expect(b.log.accept(encodeEntry(signEntry(a.id, { kind: 'flag', chat: CHAT, at: 1, body: { name: 'bad name!', on: true } })))).rejects.toMatchObject({ why: 'bad-body' });
    await a.log.rename(CHAT, 'He‮llo​   there'); await w.pump();
    expect((await b.log.row(CHAT)).title).toBe('Hello there');
    await b.log.accept(encodeEntry(signEntry(a.id, { kind: 'renamed', chat: CHAT, at: Date.now(), body: { title: 'With more', extra: 1 } as CborValue, seen: (await b.log.entries(CHAT)).map((e) => e.entry.id) })));
    expect((await b.log.row(CHAT)).title).toBe('With more');   // a field a newer build added is ignored
  });
});

describe('replay, order and catching up', () => {
  it('delivering the same frames twice, or in reverse, changes nothing', async () => {
    const w = new World(); const a = await w.add('A'); const b = await w.add('B');
    b.offline = true;
    for (let i = 0; i < 5; i++) await a.log.rename(CHAT, `n${i}`);
    await a.log.flag(CHAT, 'complete', true);
    const sent = [...w.queue]; w.queue = [];
    // reversed, twice over: causes arrive AFTER their effects, so entries wait and then count
    b.offline = false;
    w.queue = [...sent].reverse().concat(sent);
    await w.pump();
    const rb = await b.log.row(CHAT);
    expect(rb).toEqual(await a.log.row(CHAT));
    expect(rb).toMatchObject({ title: 'n4', flags: { complete: true }, waiting: 0, entryCount: 6 });
    expect((await b.store.controlLog(CHAT)).length).toBe(6);
  });

  it('a device that was off for a long time (frames lost) catches up from the sums, and a brand-new device gets every chat', async () => {
    const w = new World(); const a = await w.add('A');
    w.dropAll = true;                                                 // the relay forgot everything: no frame reaches anyone
    for (let c = 0; c < 3; c++) { await a.log.claim(`chat-${c}`, { head: HEAD }); for (let i = 0; i < 20; i++) await a.log.summary(`chat-${c}`, { title: `t${i}`, lastLineAt: i, lines: i }); }
    w.queue = [];
    w.dropAll = false;
    const b = await w.add('B');                                       // joins now, holds nothing
    await w.sync();
    const ra = await a.log.rows(); const rb = await b.log.rows();
    expect(rb).toHaveLength(3);
    expect(rb).toEqual(ra);
    expect(rb[0].title).toBe('t19');
    // nothing more to say once equal: a second round sends no entries
    const before = w.frames; await w.sync();
    expect(w.queue.length).toBe(0);
    expect(w.frames - before).toBeLessThan(10);
  });

  it('entries of a kind this build does not read (a later kind) are kept, passed on and ignored', async () => {
    const w = new World(); const a = await w.add('A'); const b = await w.add('B'); const c = await w.add('C');
    c.offline = true;
    const e = signEntry(a.id, { kind: 'witness', chat: CHAT, at: 1, body: { removal: a.id.deviceId } });
    await expect(a.log.accept(encodeEntry(e))).resolves.toBe('new');
    await b.log.accept(encodeEntry(e));
    c.offline = false; await w.sync();
    for (const d of [a, b, c]) expect(await d.log.row(CHAT)).toMatchObject({ unknownKinds: 1, host: null, entryCount: 1 });
  });
});

describe('a restart in the middle loses nothing', () => {
  it('entries made while the link was down survive a restart and reach the peer afterwards', async () => {
    const w = new World(); const a = await w.add('A'); const b = await w.add('B');
    w.dropAll = true;                                                 // sends are lost
    await a.log.claim(CHAT, { head: HEAD }); await a.log.rename(CHAT, 'kept');
    await w.pump(); w.dropAll = false;
    await a.restart();                                                // a fresh process on the same folder
    expect((await a.log.row(CHAT)).title).toBe('kept');
    await w.sync();
    expect(await b.log.row(CHAT)).toEqual(await a.log.row(CHAT));
    await b.restart(); await w.sync();
    expect((await b.log.row(CHAT)).title).toBe('kept');
  });

  it('a new entry after a restart follows the old ones (heads are re-read from the store)', async () => {
    const w = new World(); const a = await w.add('A'); const b = await w.add('B');
    await a.log.rename(CHAT, 'zzz'); await w.pump();
    await b.restart();
    await b.log.rename(CHAT, 'aaa'); await w.pump();
    expect((await a.log.row(CHAT)).title).toBe('aaa');
  });

  it('starts though the record cannot be read for a moment (it says what it holds again on the timer)', async () => {
    const id = generateIdentity();
    const link = { follow: () => {}, sendLive: () => true, sendDurable: async () => ({ counter: 1 }) };
    const refused = async (): Promise<never> => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); };
    const log = new ControlLog({ store: { appendControl: refused, controlLog: refused, controlChats: async () => [CHAT] }, identity: id, signKeyFor: () => null, link, setId: Buffer.alloc(32, 1), now: () => 1 });
    await expect(log.start()).resolves.toBeUndefined();
  });

  it('killed at EVERY disk step of making an entry: after reopening, the entry is wholly there or wholly absent, the log reads, and redoing converges', async () => {
    const id = generateIdentity();
    const signKeyFor = (d: Buffer): Buffer | null => (d.equals(id.deviceId) ? id.signKey : null);
    const link = { follow: () => {}, sendLive: () => true, sendDurable: async () => ({ counter: 1 }) };
    const mk = (cs: ControlStore): ControlStoreLike => ({ appendControl: (e) => cs.append(e), controlLog: (c) => cs.log(c), controlChats: () => cs.chats() });
    const scenario = async (cs: ControlStore): Promise<void> => {
      const log = new ControlLog({ store: mk(cs), identity: id, signKeyFor, link, setId: Buffer.alloc(32, 1), now: () => 1 });
      await log.claim(CHAT, { head: HEAD }); await log.rename(CHAT, 'one'); await log.rename(CHAT, 'two'); await log.flag(CHAT, 'complete', true);
    };
    const count = new FaultFs(Number.MAX_SAFE_INTEGER);
    const t0 = await tmpRoot('mesh-control-crash-'); cleanups.push(t0.cleanup);
    await scenario(new ControlStore(count, path.join(t0.dir, 'control')));
    const total = count.ops; expect(total).toBeGreaterThan(10);
    for (const tear of [false, true]) for (let k = 1; k <= total; k++) {
      const t = await tmpRoot('mesh-control-crash-'); cleanups.push(t.cleanup);
      const root = path.join(t.dir, 'control');
      const killed = new FaultFs(k, { tear });
      // (a kill during the very last write of the note beside the log is not reported to anyone: the entry is already kept)
      try { await scenario(new ControlStore(killed, root)); } catch (e) { if (!(e instanceof InjectedCrash)) throw e; }
      expect(killed.crashed).toBe(true);
      const cs = new ControlStore(realFs, root);
      expect(await cs.damage(CHAT)).toEqual([]);                      // a torn tail is cut and kept, never reported as damage
      const log = new ControlLog({ store: mk(cs), identity: id, signKeyFor, link, setId: Buffer.alloc(32, 1), now: () => 1 });
      const row = await log.row(CHAT);
      expect(row.waiting).toBe(0);                                    // every kept entry is whole and its causes are kept (the log is written in order)
      // redo everything: converges to the full answer
      await log.claim(CHAT, { head: HEAD }); await log.rename(CHAT, 'final'); await log.flag(CHAT, 'complete', true);
      expect(await log.row(CHAT)).toMatchObject({ title: 'final', flags: { complete: true }, host: id.deviceId.toString('hex') });
    }
    // WHY an explicit limit (03:06 full-suite run at load 88: this case hit the default 30 s; alone it takes ~1.1 s): it makes a fresh folder and a full redo for every
    // disk step, twice over (clean kill and torn kill), so on a starved machine it is many small real disk calls waiting in line. Every step is still checked; the limit only stops
    // that waiting from being read as a failure. 120 s is ~100x the quiet cost.
  }, 120_000);
});

describe('storage helpers', () => {
  it('controlChats lists every chat with an entry, and nothing else', async () => {
    const w = new World(); const a = await w.add('A');
    expect(await a.store.controlChats()).toEqual([]);
    await a.log.rename('b-chat', 'x'); await a.log.rename('a-chat', 'y');
    expect(await a.store.controlChats()).toEqual(['a-chat', 'b-chat']);
  });
  it('the store id of an entry is the SHA-256 of its canonical bytes', () => {
    const e = makeEntry(generateIdentity(), CHAT, { kind: 'renamed', title: 'x' }, [], 1);
    expect(toStoreEntry(e).id).toBe(createHash('sha256').update(encodeEntry(e)).digest('hex'));
  });
});

async function headGroup(d: Dev): Promise<string> {
  // the group a device follows (what the service would route by): read it back from the link the device was given
  return (d as unknown as { groupSeen(m: { body: CborValue }): string }).groupSeen({ body: null });
}

describe('catching up many chats', () => {
  it('answers many chats in few messages, and does not queue an answer again while it still waits to leave', async () => {
    const w = new World(); const a = await w.add('A'); await w.add('B');
    for (let i = 0; i < 300; i++) await a.log.rename(`synthetic:many-${i}`, `name ${i}`);
    w.queue.length = 0; w.durable.length = 0;
    w.stuck = true;
    await a.log.announce(); await w.pump();
    const first = w.durable.filter((k) => k === 'ctl.entries').length;
    expect(first).toBeGreaterThan(0);
    expect(w.durable.length).toBeLessThanOrEqual(6); // 300 chats
    await a.log.announce(); await w.pump();
    await a.log.announce(); await w.pump();
    expect(w.durable.length).toBe(first);
  }, 60_000);
  it('carries every name across', async () => {
    const w = new World(); const a = await w.add('A'); const b = await w.add('B');
    for (let i = 0; i < 300; i++) await a.log.rename(`synthetic:many-${i}`, `name ${i}`);
    w.queue.length = 0;
    await w.sync();
    for (const i of [0, 150, 299]) expect((await b.log.row(`synthetic:many-${i}`)).title).toBe(`name ${i}`);
  }, 60_000);
});
