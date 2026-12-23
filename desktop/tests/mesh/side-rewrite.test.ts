// Files that are rewritten as a whole (to-do lists, plans, a YouCoded chat's helper records) travel back and forth between devices: an untouched copy is brought up to date, two changed
// copies are settled by who ran the chat last, the replaced copy is kept aside (a few), and a crash between keeping it and replacing it loses nothing. Made-up homes, in-memory lane.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SideFiles, type SideChat, type SideFilesOptions } from '../../src/main/mesh/side-files/sync';
import { CC_CHAT, CC_ID, NATIVE_CHAT, PROJECT, claudeChat, home, nativeChat, put, type Home } from './side-kit';
import { A_HEX, B_HEX, lane } from './side-lane';
import { tmp } from './helpers';

const C_HEX = Buffer.alloc(16, 3).toString('hex');
const open: SideFiles[] = [];
afterEach(async () => { await Promise.all(open.splice(0).map((s) => s.stop())); });

function world() {
  const l = lane();
  const chats: SideChat[] = [{ chat: CC_CHAT, host: A_HEX, stamp: '1', lastUsedMs: Date.now() }];
  const device = (hex: string, h: Home, o: Partial<SideFilesOptions> = {}): { s: SideFiles; dir: string } => {
    const dir = o.dir ?? tmp('side-rw-');
    const s = new SideFiles({
      roots: h.roots, self: hex, link: l.link(hex), isMember: () => true, online: (d) => !l.off.has(d), nameOf: () => 'Desktop', running: () => false,
      phone: false, superHost: () => null, chats: async () => chats, fileFor: async () => null, folderFor: async () => PROJECT, pauseMs: 0, client: { askWaitMs: 100, askTries: 3, pieceWaitMs: 100, pieceTries: 2 }, ...o, dir,
    });
    open.push(s); l.ends.set(hex, (f) => s.onFrame(f)); return { s, dir };
  };
  /** The chat now runs on `hex`, and it has said something. */
  const ranOn = (hex: string): void => { chats[0].host = hex; chats[0].stamp = String(Number(chats[0].stamp) + 1); };
  return { l, chats, device, ranOn };
}
const task = (h: Home): string => path.join(h.claude, 'tasks', CC_ID, '1.json');
const read = (f: string): string => fs.readFileSync(f, 'utf8');
/** Every set-aside copy under a device's folder, as text. */
function aside(dir: string): string[] {
  const base = path.join(dir, 'aside');
  return fs.existsSync(base) ? fs.readdirSync(base).flatMap((c) => fs.readdirSync(path.join(base, c)).map((n) => read(path.join(base, c, n)))) : [];
}

describe('files rewritten as a whole', () => {
  it('A -> B -> A: an untouched copy is brought up to date and the old one kept aside', async () => {
    const w = world(); const a = home(); claudeChat(a); const b = home();
    const A = w.device(A_HEX, a); const B = w.device(B_HEX, b);
    expect((await B.s.fetchSideFiles(CC_CHAT, A_HEX)).ok).toBe(true);
    w.ranOn(B_HEX); put(b.claude, `tasks/${CC_ID}/1.json`, '{"status":"done on B"}'); put(b.claude, 'plans/quiet-fox.md', '# plan, revised on B');
    expect(await A.s.fetchSideFiles(CC_CHAT, B_HEX)).toMatchObject({ ok: true });
    expect(read(task(a))).toContain('done on B');
    expect(read(path.join(a.claude, 'plans', 'quiet-fox.md'))).toContain('revised');
    expect(aside(A.dir).sort()).toEqual(['# plan', '{"id":"1","status":"pending"}']);
  }, 60_000);

  it('in the background too: a computer that keeps the files follows every rewrite', async () => {
    const w = world(); const a = home(); claudeChat(a); const b = home();
    w.device(A_HEX, a); const B = w.device(B_HEX, b);
    await B.s.sweep(); await B.s.placeHere(CC_CHAT);
    expect(read(task(b))).toContain('pending');
    put(a.claude, `tasks/${CC_ID}/1.json`, '{"status":"done"}'); w.ranOn(A_HEX);
    await B.s.sweep(); await B.s.placeHere(CC_CHAT);
    expect(read(task(b))).toContain('done');
  }, 60_000);

  it('A -> B -> C -> A, a YouCoded chat: its helper records come home with no conflict', async () => {
    const w = world(); w.chats.splice(0, 1, { chat: NATIVE_CHAT, host: A_HEX, stamp: '1', lastUsedMs: Date.now() });
    const a = home(); nativeChat(a); const b = home(); const c = home();
    const A = w.device(A_HEX, a); const B = w.device(B_HEX, b, { superHost: () => A_HEX }); const C = w.device(C_HEX, c);
    const ledger = (h: Home): string => path.join(h.sessions, PROJECT, 'parent-1.delegations.json');
    const step = (h: Home, note: string): void => { const j = JSON.parse(read(ledger(h))); j.note = note; fs.writeFileSync(ledger(h), JSON.stringify(j)); };
    expect((await B.s.fetchSideFiles(NATIVE_CHAT, A_HEX)).ok).toBe(true);
    w.ranOn(B_HEX); step(b, 'B');
    expect((await C.s.fetchSideFiles(NATIVE_CHAT, B_HEX)).ok).toBe(true);
    w.ranOn(C_HEX); step(c, 'C');
    expect((await A.s.fetchSideFiles(NATIVE_CHAT, C_HEX)).ok).toBe(true);
    const got = JSON.parse(read(ledger(a)));
    expect(got.note).toBe('C');
    expect(got.delegations[0].reportPath).toBe(path.join(a.sessions, PROJECT, 'specialist-reports', 'child-1.report.md'));
    // and B, which did nothing since, follows from A without treating its own copy as changed
    w.ranOn(A_HEX); step(a, 'A again');
    w.chats[0].host = C_HEX; w.l.off.add(C_HEX);                       // B takes it from a device that did not run it last: only an untouched copy may change
    await B.s.sweep(); await B.s.placeHere(NATIVE_CHAT);
    expect(JSON.parse(read(ledger(b))).note).toBe('A again');
  }, 90_000);

  it('both changed: the copy from the device that ran the chat last wins, either way round, and the other is kept', async () => {
    const w = world(); const a = home(); claudeChat(a); const b = home();
    const A = w.device(A_HEX, a); const B = w.device(B_HEX, b);
    await B.s.fetchSideFiles(CC_CHAT, A_HEX);
    put(a.claude, `tasks/${CC_ID}/1.json`, '{"status":"changed on A"}'); put(b.claude, `tasks/${CC_ID}/1.json`, '{"status":"changed on B"}');
    w.ranOn(B_HEX);
    await B.s.opened(CC_CHAT);                                          // B ran it last: B's stays
    await B.s.sweep();
    expect(read(task(b))).toContain('changed on B');
    await A.s.sweep(); await A.s.placeHere(CC_CHAT);                    // A follows the device that ran it last
    expect(read(task(a))).toContain('changed on B');
    expect(aside(A.dir)).toContain('{"status":"changed on A"}');
  }, 60_000);

  it('nothing is replaced while this device\'s own program for the chat is running', async () => {
    const w = world(); const a = home(); claudeChat(a); const b = home(); let busy = false;
    w.device(A_HEX, a); const B = w.device(B_HEX, b, { running: () => busy });
    await B.s.fetchSideFiles(CC_CHAT, A_HEX);
    put(a.claude, `tasks/${CC_ID}/1.json`, '{"status":"done"}');
    busy = true;
    expect(await B.s.fetchSideFiles(CC_CHAT, A_HEX)).toMatchObject({ ok: false, reason: 'incomplete' });
    expect(read(task(b))).toContain('pending');
    busy = false;
    await B.s.sweep();
    expect(read(task(b))).toContain('done');
  }, 60_000);

  it('a cut-off between keeping the old copy and replacing it loses nothing, is finished later and leaves no litter', async () => {
    const w = world(); const a = home(); claudeChat(a); const b = home();
    w.device(A_HEX, a);
    // the write that would replace our to-do file never returns: the app is gone at that exact point, and none of its own tidying runs
    let cut = false; let reached!: () => void; const there = new Promise<void>((r) => { reached = r; });
    const B = w.device(B_HEX, b, { beforeWrite: (dest) => (cut && dest === task(b) ? (reached(), new Promise<never>(() => undefined)) : undefined) });
    await B.s.fetchSideFiles(CC_CHAT, A_HEX);
    put(a.claude, `tasks/${CC_ID}/1.json`, '{"status":"done"}'); cut = true;
    void B.s.fetchSideFiles(CC_CHAT, A_HEX);
    await there;
    open.splice(open.indexOf(B.s), 1);
    const litter = (): string[] => fs.readdirSync(path.dirname(task(b))).filter((n) => n.includes('.yc-'));
    expect(read(task(b))).toContain('pending');
    expect(litter().length).toBe(1);
    expect(aside(B.dir)).toEqual(['{"id":"1","status":"pending"}']);
    const again = w.device(B_HEX, b, { dir: B.dir });
    await again.s.sweep();
    expect(read(task(b))).toContain('done');
    expect(litter()).toEqual([]);
    expect(aside(B.dir)).toEqual(['{"id":"1","status":"pending"}']);
  }, 60_000);

  it('only the few newest copies of one file are kept aside', async () => {
    const w = world(); const a = home(); claudeChat(a); const b = home();
    w.device(A_HEX, a); const B = w.device(B_HEX, b);
    for (let i = 0; i < 6; i++) { put(a.claude, `tasks/${CC_ID}/1.json`, `{"n":${i}}`); expect((await B.s.fetchSideFiles(CC_CHAT, A_HEX)).ok).toBe(true); }
    expect(read(task(b))).toBe('{"n":5}');
    expect(aside(B.dir).sort()).toEqual(['{"n":2}', '{"n":3}', '{"n":4}']);
  }, 60_000);
});
