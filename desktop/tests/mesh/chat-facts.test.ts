// What the Resume list is told about each chat (main/mesh/chat-facts.ts and browse-rows.ts): which device runs it, whether that device is on, and whether
// the chat can be read on this device. Pure data over the engine's chat rows; every case here is a row of the owner's decks "Chats" (chats, chats-2, chats-3).
import { describe, expect, it } from 'vitest';
import { chatFacts } from '../../src/main/mesh/chat-facts';
import { mergeMeshRows } from '../../src/main/mesh/browse-rows';
import type { ChatRow } from '../../src/main/mesh/chat-read';
import type { PastSession } from '../../src/shared/types';

const SELF = 'aa'.repeat(16); const PHONE = 'bb'.repeat(16); const HOME = 'cc'.repeat(16);
const names = new Map([[SELF, 'Laptop'], [PHONE, 'Phone'], [HOME, 'Home server']]);
const on = (...d: string[]) => ({ self: SELF, online: new Set(d), names });
type V = Partial<ChatRow['versions'][number]>;
const version = (o: V = {}): ChatRow['versions'][number] => ({ version: 'v1', writer: PHONE, writerName: 'Phone', mine: false, lines: 100, conversationLines: 90, replyEnds: 10, state: 'in-sync', behindBy: 0, waiting: 0, bytes: 30_100_000, heldBy: [PHONE], moreAt: o.heldBy ?? [PHONE], ...o });
const chat = (id: string, host: string, v: V | null = {}, o: Partial<ChatRow> = {}): ChatRow => ({
  chatId: `claude-code:${id}`, runtime: 'claude-code', title: 'A title', project: '/home/x/proj', model: 'claude-sonnet-4-6', lastUsedMs: 5, hostDevice: host, hostDeviceName: names.get(host) ?? null,
  behindBy: 0, waiting: 0, versions: v === null ? [] : [version(v)], state: 'ok', lines: 100, deleted: false, logicalVersions: [], flags: {}, ...o,
});

describe('which device runs a chat and whether it is on', () => {
  it('a chat on another device that is on reads that device, online, with its contents here', () => {
    const [f] = chatFacts([chat('c1', PHONE)], on(PHONE));
    expect(f).toMatchObject({ sessionId: 'c1', deviceName: 'Phone', isThisDevice: false, deviceOnline: true, contents: 'here' });
  });
  it('the same chat with that device off says offline and is still here when its lines are on this device', () => {
    const [f] = chatFacts([chat('c1', PHONE)], on());
    expect(f).toMatchObject({ deviceOnline: false, contents: 'here' });
  });
  it("this device's own chat is always here and reads as this device", () => {
    const [f] = chatFacts([chat('c1', SELF, { writer: SELF, mine: true, heldBy: [] })], on());
    expect(f).toMatchObject({ isThisDevice: true, deviceOnline: true, contents: 'here', deviceName: 'Laptop' });
  });
  it('a deleted chat is not listed', () => {
    expect(chatFacts([chat('c1', PHONE, {}, { deleted: true })], on(PHONE))).toEqual([]);
  });
  it('a host the roster no longer lists reads "Another device", never an id', () => {
    const [f] = chatFacts([chat('c1', 'dd'.repeat(16), {}, { hostDeviceName: null })], on());
    expect(f.deviceName).toBe('Another device');
  });
});

describe('a chat that is not on this device yet', () => {
  it('is arriving while a device that has it is on, with the bytes held and an estimate of the whole', () => {
    // 40 of 100 lines here, 60 to come: the held bytes scaled by the lines still to come
    const [f] = chatFacts([chat('c1', HOME, { lines: 40, behindBy: 60, bytes: 12_400_000, state: 'pulling', heldBy: [HOME] })], on(HOME));
    expect(f).toMatchObject({ contents: 'arriving', bytesHere: 12_400_000, bytesTotal: 31_000_000 });
  });
  it('says how many lines this device knows it lacks, and nothing when it lacks none', () => {
    expect(chatFacts([chat('c1', PHONE, { behindBy: 120 })], on())[0].behindBy).toBe(120);
    expect(chatFacts([chat('c1', PHONE)], on())[0]).not.toHaveProperty('behindBy');
  });
  it('is arriving with nothing here yet when its device is on (no total can be told)', () => {
    const [f] = chatFacts([chat('c1', HOME, { lines: 0, state: 'not-copied-yet', bytes: 0, heldBy: [HOME] })], on(HOME));
    expect(f).toMatchObject({ contents: 'arriving', bytesHere: 0, bytesTotal: null });
  });
  it('is away when nothing is here and every device that has it is off; the device is named', () => {
    const [f] = chatFacts([chat('c1', PHONE, { lines: 0, state: 'not-copied-yet', bytes: 0, heldBy: [PHONE] })], on(HOME));
    expect(f).toMatchObject({ contents: 'away', deviceOnline: false, heldOn: 'Phone' });
  });
  it('is arriving, not away, when the host is off but ANOTHER device that holds it is on', () => {
    const [f] = chatFacts([chat('c1', PHONE, { state: 'not-copied-yet', heldBy: [PHONE, HOME] })], on(HOME));
    expect(f).toMatchObject({ contents: 'arriving', deviceOnline: false });
  });
  it('a chat a few lines behind (someone is typing into it) is NOT arriving: no bar flickers on a live chat', () => {
    const [f] = chatFacts([chat('c1', PHONE, { behindBy: 3, state: 'in-sync' })], on(PHONE));
    expect(f.contents).toBe('here');
    for (const state of ['comparing', 'serving']) expect(chatFacts([chat('c1', PHONE, { behindBy: 3, state })], on(PHONE))[0].contents, state).toBe('here');
  });
  it('a copy behind that asked for lines, or has none yet, is arriving', () => {
    for (const state of ['pulling', 'refilling']) expect(chatFacts([chat('c1', PHONE, { behindBy: 3, state })], on(PHONE))[0].contents, state).toBe('arriving');
    expect(chatFacts([chat('c1', PHONE, { lines: 0, behindBy: 3, state: 'comparing' })], on(PHONE))[0].contents).toBe('arriving');
  });
});

describe('the Resume list merge', () => {
  const past = (id: string, over: Partial<PastSession> = {}): PastSession => ({ sessionId: id, name: id, projectSlug: 'p', projectPath: '/home/x/p', lastModified: 1, size: 10, provider: 'claude', ...over });
  it('with no facts the list is the very same array (Mesh off, or no second device)', () => {
    const rows = [past('a')];
    expect(mergeMeshRows(rows, null)).toBe(rows);
  });
  it("a chat with a transcript here keeps its row and gains the facts; one with none gets 'this device'", () => {
    const facts = chatFacts([chat('a', PHONE)], on());
    const out = mergeMeshRows([past('a'), past('plain')], facts);
    expect(out.find((r) => r.sessionId === 'a')!.mesh).toMatchObject({ deviceName: 'Phone', deviceOnline: false, transcriptHere: true });
    expect(out.find((r) => r.sessionId === 'plain')!.mesh).toMatchObject({ isThisDevice: true, contents: 'here' });
  });
  it('a chat only another device has gets a row of its own built from what the mesh knows', () => {
    const facts = chatFacts([chat('far', PHONE, { state: 'not-copied-yet' })], on());
    const out = mergeMeshRows([past('a')], facts);
    const row = out.find((r) => r.sessionId === 'far')!;
    expect(row).toMatchObject({ name: 'A title', projectPath: '/home/x/proj', projectSlug: '-home-x-proj', lastModified: 5, provider: 'claude' });
    expect(row.mesh).toMatchObject({ contents: 'away', transcriptHere: false });
  });
  it("a person's rename in the Mesh replaces a name saved on this device; a generated title does not (the newest human rename wins everywhere)", () => {
    const saved = past('a', { name: 'Saved here' });                     // no nameIsFallback: the person saved this name here
    const renamed = chatFacts([chat('a', PHONE, {}, { title: 'Renamed elsewhere', titleIsRename: true })], on());
    expect(mergeMeshRows([saved], renamed).find((r) => r.sessionId === 'a')!.name).toBe('Renamed elsewhere');
    const generated = chatFacts([chat('a', PHONE, {}, { title: 'Generated elsewhere' })], on());
    expect(mergeMeshRows([saved], generated).find((r) => r.sessionId === 'a')!.name).toBe('Saved here');
  });
  it('a chat this device runs that has no row (it is open right now) is not added back', () => {
    const facts = chatFacts([chat('open', SELF, { writer: SELF, mine: true })], on());
    expect(mergeMeshRows([], facts)).toEqual([]);
  });
  it('a chat that runs on one device and exists as a longer copy elsewhere is described by the host\'s own copy, the same on every device', () => {
    // the live-run shape: the host (SELF) holds 38 lines / 230,230 bytes, the other device's copy has 46 lines / 324,612 bytes
    const own = version({ version: 'own', writer: SELF, mine: true, lines: 38, bytes: 230_230 });
    const other = version({ version: 'other', writer: PHONE, lines: 46, bytes: 324_612 });
    const row = chat('d7247ebb', SELF, null, { versions: [other, own], lines: 46 });          // the longer copy sorts first
    const onHost = chatFacts([row], on())[0];
    const elsewhere = chatFacts([{ ...row, versions: [other, { ...own, mine: false, writerName: 'Laptop' }] }], { self: PHONE, online: new Set([SELF]), names })[0];
    expect(onHost).toMatchObject({ bytesHere: 230_230, bytesTotal: 230_230 });
    expect(elsewhere).toMatchObject({ bytesHere: 230_230, bytesTotal: 230_230 });          // the same figures on both devices
  });
  it('on a newly synced device the row time is the message\'s own time, not when the lines arrived: older work does not read "just now" and sort above newer', () => {
    const now = 1_000_000;
    const rows = [chat('old-chat', PHONE, { writer: PHONE }, { lastUsedMs: now, lastMessageMs: now - 90 * 86_400_000 }), chat('new-chat', PHONE, { writer: PHONE }, { lastUsedMs: now, lastMessageMs: now - 60_000 })];
    const merged = mergeMeshRows([past('old-chat'), past('new-chat')], chatFacts(rows, on(PHONE)));
    const t = (id: string): number => merged.find((r) => r.sessionId === id)!.lastModified;
    expect(t('new-chat')).toBeGreaterThan(t('old-chat'));
    expect(t('old-chat')).toBe(now - 90 * 86_400_000);
  });
  it('a chat that runs on another device shows the title the mesh keeps, not the name this device\'s own leftover file gives it; a chat without one keeps the local name', () => {
    const named = chatFacts([chat('t1', PHONE, { writer: PHONE }, { title: 'Single-word replies' })], on(PHONE));
    expect(mergeMeshRows([{ ...past('t1'), name: 'Reply with the single word projT20', nameIsFallback: true as const }], named)[0].name).toBe('Single-word replies');
    expect(mergeMeshRows([{ ...past('t1'), name: 'my saved name' }], named)[0].name, 'a name the person saved is never overridden').toBe('my saved name');
    const unnamed = chatFacts([chat('t2', PHONE, { writer: PHONE }, { title: null })], on(PHONE));
    expect(mergeMeshRows([{ ...past('t2'), name: 'local name', nameIsFallback: true as const }], unnamed)[0].name).toBe('local name');
    const own = chatFacts([chat('t3', SELF, { writer: SELF, mine: true }, { title: 'mesh name' })], on());
    expect(mergeMeshRows([{ ...past('t3'), name: 'local name' }], own)[0].name).toBe('local name');
  });
  it('a chat that runs here and is named only by its first message takes the shared title, and a chat on another device with no message time falls back to the arrival time, never this device\'s old file', () => {
    const own = chatFacts([chat('t4', SELF, { writer: SELF, mine: true }, { title: 'shared name', lastMessageMs: 7 })], on());
    const row = mergeMeshRows([{ ...past('t4'), name: 'first message', nameIsFallback: true as const }], own)[0];
    expect(row.name).toBe('shared name'); expect(row.lastModified).toBe(7);
    expect(mergeMeshRows([{ ...past('t4'), name: 'my topic' }], own)[0].name).toBe('my topic');
    // another device's chat: message time, else THIS file's own time (never the arrival time while a local file exists); a row with no file at all falls back to the arrival time
    const away = chatFacts([chat('t5', PHONE, { writer: PHONE }, { lastUsedMs: 9, lastMessageMs: null })], on(PHONE));
    expect(mergeMeshRows([{ ...past('t5'), lastModified: 1 }], away)[0].lastModified).toBe(1);
    expect(mergeMeshRows([], away)[0].lastModified).toBe(9);
    // a chat that runs here shows the same instant as the other devices, even when its own file's time is later (bookkeeping lines written afterwards)
    const here = chatFacts([chat('t6', SELF, { writer: SELF, mine: true }, { lastMessageMs: 7 })], on());
    expect(mergeMeshRows([{ ...past('t6'), lastModified: 20 }], here)[0].lastModified).toBe(7);   // exactly the mesh's figure
  });
  it('a chat this device runs with no file is listed once it is closed (openable while its lines are here, else marked not synced yet), not doubled while it is open, and not brought back when it does have a file', () => {
    const facts = chatFacts([chat('closed-one', SELF, { writer: SELF, mine: true })], on()).map((f) => ({ ...f, noFileHere: true as const }));
    const closed = mergeMeshRows([], facts, new Set<string>());
    expect(closed.map((r) => r.sessionId)).toEqual(['closed-one']);
    expect(closed[0]).toMatchObject({ mesh: { isThisDevice: true, transcriptHere: false, contents: 'here' } });
    expect(closed[0].notSyncedYet).toBeUndefined();                                       // resume writes its file again
    expect(mergeMeshRows([], facts.map((f) => ({ ...f, contents: 'away' as const })), new Set<string>())[0].notSyncedYet).toBe(true);
    expect(mergeMeshRows([], facts, new Set(['closed-one']))).toEqual([]);                 // open right now: left out as always
    const placed = facts.map((f) => ({ ...f, placedAs: 'fresh' }));
    expect(mergeMeshRows([], placed, new Set(['fresh']))).toEqual([]);                      // open under its placed name
    expect(mergeMeshRows([past('fresh')], placed, new Set<string>()).map((r) => r.sessionId)).toEqual(['fresh']);   // listed under its placed name: no second row for the chat's own id
    // a chat the service says HAS a file (left out of the list for another reason) is never turned into an unopenable row
    expect(mergeMeshRows([], facts.map(({ noFileHere: _n, ...f }) => f), new Set<string>())).toEqual([]);
  });
  // run 16: the Resume list showed the moved chat's older placed files (each a file of this device's own) as chats of their own
  it('older files this device placed for a chat are not rows of their own; the chat is one row (on its placed file), and a leftover is only hidden when the chat has a row', () => {
    const facts = chatFacts([chat('tides', SELF, { writer: SELF, mine: true })], on()).map((f) => ({ ...f, placedAs: 'p3', leftovers: ['p1', 'p2'] }));
    const files = [past('tides'), past('p1'), past('p2'), past('p3'), past('unrelated')];
    expect(mergeMeshRows(files, facts, new Set<string>()).map((r) => r.sessionId).sort()).toEqual(['p3', 'unrelated']);
    // the chat has no row of its own here: nothing is hidden (a duplicate-looking row beats a chat that vanishes)
    expect(mergeMeshRows([past('p1')], facts, new Set<string>()).map((r) => r.sessionId)).toContain('p1');
  });
  it('a chat that runs on another device shows that device\'s figures even when this device has an old file of it; one that runs here keeps its own file\'s', () => {
    const base = chatFacts([chat('x1', PHONE, { writer: PHONE, bytes: 450_350, lines: 73 }, { lastMessageMs: 5 })], on(PHONE));
    const stale = { ...past('x1'), size: 164_562, lastModified: 1 };
    const [row] = mergeMeshRows([stale], base);
    expect(row).toMatchObject({ size: 450_350 }); expect(row.lastModified).toBe(5);
    expect(row.mesh).toMatchObject({ isThisDevice: false });   // so Resume goes the watch way (resumeRoute is 'watch'), never a local resume of the old file
    const own = chatFacts([chat('x2', SELF, { writer: SELF, mine: true, bytes: 999 })], on());
    expect(mergeMeshRows([{ ...past('x2'), size: 164_562 }], own)[0]).toMatchObject({ size: 164_562 });
  });
  it('a chat placed beside an older file of the same chat is ONE row, on the placed file (moved away and back)', () => {
    const facts = chatFacts([chat('old', SELF, { writer: SELF, mine: true })], on()).map((f) => ({ ...f, placedAs: 'fresh' }));
    const out = mergeMeshRows([past('old', { size: 10 }), past('fresh', { size: 30 })], facts);
    expect(out.map((r) => r.sessionId)).toEqual(['fresh']);
    expect(out[0].mesh).toMatchObject({ chatId: 'claude-code:old', transcriptHere: true });
  });
  it('a chat that now runs on another device is still one row when this device holds both an older file and the placed one', () => {
    const facts = chatFacts([chat('old', PHONE)], on()).map((f) => ({ ...f, placedAs: 'fresh' }));
    const out = mergeMeshRows([past('old'), past('fresh')], facts);
    expect(out.map((r) => r.sessionId)).toEqual(['fresh']);
    expect(out[0].mesh).toMatchObject({ deviceName: 'Phone' });
  });
  it('when the placed file has no row, the older file keeps its row so the chat does not vanish', () => {
    const facts = chatFacts([chat('old', SELF, { writer: SELF, mine: true })], on()).map((f) => ({ ...f, placedAs: 'fresh' }));
    const out = mergeMeshRows([past('old')], facts);
    expect(out.map((r) => r.sessionId)).toEqual(['old']);
  });
  it('the list it was given is never changed (it may be a shared in-flight answer)', () => {
    const rows = [past('a')];
    mergeMeshRows(rows, chatFacts([chat('a', PHONE)], on()));
    expect(rows[0].mesh).toBeUndefined();
  });
});

describe('pin and complete of a chat that runs on another device', () => {
  const past = (id: string): PastSession => ({ sessionId: id, name: 'n', projectSlug: 'p', projectPath: '/home/x/proj', lastModified: 1, size: 10, provider: 'claude' });
  it('a chat only the other device holds is listed pinned and completed as that device says', () => {
    const facts = chatFacts([chat('c1', PHONE, {}, { flags: { priority: true, complete: true } })], on(PHONE));
    const [row] = mergeMeshRows([], facts);
    expect(row.flags).toEqual({ priority: true, complete: true });
  });
  it('a chat this device has a file for shows its own record (arriving changes are written into it, mesh-records-bridge.ts)', () => {
    const facts = chatFacts([chat('c1', PHONE, {}, { flags: { complete: false, priority: true } })], on(PHONE));
    const [row] = mergeMeshRows([{ ...past('c1'), flags: { complete: true } }], facts);
    expect(row.flags).toEqual({ complete: true });
  });
  it("a chat this device runs keeps its own record's flags", () => {
    const facts = chatFacts([chat('c1', SELF, { writer: SELF, mine: true, heldBy: [] }, { flags: { complete: true } })], on());
    const [row] = mergeMeshRows([{ ...past('c1'), flags: { priority: true } }], facts);
    expect(row.flags).toEqual({ priority: true });
  });
});

describe('tags travel with the chat', () => {
  const past = (id: string, over: Partial<PastSession> = {}): PastSession => ({ sessionId: id, name: id, projectSlug: 'p', projectPath: '/home/x/p', lastModified: 1, size: 10, provider: 'claude', ...over });
  it("another device's tags show on the row of a chat only it holds, as tag ids, never inside flags", () => {
    const facts = chatFacts([chat('a', PHONE, {}, { flags: { priority: true, 'tag:work': true, 'tag:old': false } })], on());
    const row = mergeMeshRows([], facts)[0];
    expect(row.tags).toEqual(['work']);
    expect(row.flags).toEqual({ priority: true });
    const only = mergeMeshRows([], chatFacts([chat('far', PHONE, { state: 'not-copied-yet' }, { flags: { 'tag:work': true } })], on())).find((r) => r.sessionId === 'far')!;
    expect(only.tags).toEqual(['work']);
  });
  it("a chat that runs here keeps this device's own tags", () => {
    const facts = chatFacts([chat('a', SELF, { writer: SELF, mine: true }, { flags: { 'tag:work': true } })], on());
    expect(mergeMeshRows([past('a', { tags: ['mine'] })], facts)[0].tags).toEqual(['mine']);
  });
});
