// Side files of a chat this computer does not run are kept in the Mesh's own folder, where the runtime's clean-up does not reach; they are copied into the runtime's folders when the chat
// is opened, moved or continued here. A file the clean-up deleted is copied back or fetched again, and a deletion never travels. Made-up homes, in-memory lane.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SideFiles, type SideChat, type SideFilesOptions } from '../../src/main/mesh/side-files/sync';
import { CC_CHAT, CC_ID, NATIVE_CHAT, PROJECT, claudeChat, home, nativeChat, put, type Home, stateOf } from './side-kit';
import { A_HEX, B_HEX, lane } from './side-lane';
import { tmp } from './helpers';

const C_HEX = Buffer.alloc(16, 3).toString('hex');
const open: SideFiles[] = [];
afterEach(async () => { await Promise.all(open.splice(0).map((s) => s.stop())); });

function world(chat = CC_CHAT) {
  const l = lane();
  const chats: SideChat[] = [{ chat, host: A_HEX, stamp: '1', lastUsedMs: Date.now() }];
  const device = (hex: string, h: Home, o: Partial<SideFilesOptions> = {}): { s: SideFiles; dir: string } => {
    const dir = tmp('side-mirror-');
    const s = new SideFiles({
      roots: h.roots, self: hex, link: l.link(hex), isMember: () => true, online: (d) => !l.off.has(d), nameOf: () => 'Desktop', running: () => false,
      phone: false, superHost: () => null, chats: async () => chats, fileFor: async () => null, folderFor: async () => PROJECT, pauseMs: 0, client: { askWaitMs: 100, askTries: 3, pieceWaitMs: 100, pieceTries: 2 }, dir, ...o,
    });
    open.push(s); l.ends.set(hex, (f) => s.onFrame(f)); return { s, dir };
  };
  return { l, chats, device };
}
/** Every file under a folder. */
const all = (dir: string): string[] => (fs.existsSync(dir) ? (fs.readdirSync(dir, { recursive: true }) as string[]).filter((n) => fs.statSync(path.join(dir, n)).isFile()).sort() : []);
const claude = (h: Home): string[] => [...all(path.join(h.projects, PROJECT, CC_ID)), ...all(path.join(h.claude, 'tasks')), ...all(path.join(h.claude, 'plans'))];
const result = (h: Home): string => path.join(h.projects, PROJECT, CC_ID, 'tool-results', 'toolu_01.txt');

describe('side files of a chat that does not run here', () => {
  // a copy arriving between a record's removal and its file's removal wrote the removed file's name back into the chat's note
  it('forgets files and removes them in one turn: nothing else of the chat runs in between', async () => {
    const w = world(); const a = home(); claudeChat(a); const A = w.device(A_HEX, a);
    await A.s.placeHere(CC_CHAT);
    let release!: () => void; const gate = new Promise<void>((r) => { release = r; }); let inside = false; let other = false;
    const forgot = A.s.forget(CC_CHAT, new Set(['att/x']), async () => { inside = true; await gate; });
    const later = A.s.placeHere(CC_CHAT).then(() => { other = true; });
    await expect.poll(() => inside).toBe(true);
    // settle: the later call stays behind the one still running
    await new Promise((r) => setTimeout(r, 50));
    expect(other).toBe(false);
    release(); await forgot; await later;
    expect(other).toBe(true);
  });

  it('stay out of the runtime\'s folders until the chat is opened, then all appear there, without being sent again', async () => {
    const w = world(); const a = home(); claudeChat(a); const b = home();
    w.device(A_HEX, a); const B = w.device(B_HEX, b);
    await B.s.sweep();
    expect(claude(b)).toEqual([]);
    expect(all(path.join(B.dir, 'files')).length).toBeGreaterThan(5);
    expect((await stateOf(B.s, CC_CHAT)).state).toBe('here');
    const sent = w.l.bytes; w.l.off.add(A_HEX);
    await B.s.opened(CC_CHAT);                                          // the other computer is off: they are already here
    expect(fs.readFileSync(result(b), 'utf8')).toBe('long result');
    expect(claude(b).length).toBeGreaterThan(5);
    expect(w.l.bytes).toBe(sent);
  }, 60_000);

  it('a file the clean-up deleted is copied back at the next open; one gone from everywhere here is said to be missing and fetched again with no new reply', async () => {
    const w = world(); const a = home(); claudeChat(a); const b = home();
    w.device(A_HEX, a); const B = w.device(B_HEX, b);
    await B.s.sweep(); await B.s.opened(CC_CHAT);
    fs.rmSync(path.join(b.projects, PROJECT, CC_ID), { recursive: true });
    expect((await stateOf(B.s, CC_CHAT)).state).toBe('here');              // still on this computer
    w.l.off.add(A_HEX);
    await B.s.opened(CC_CHAT);
    expect(fs.readFileSync(result(b), 'utf8')).toBe('long result');
    fs.rmSync(path.join(b.projects, PROJECT, CC_ID), { recursive: true });
    fs.rmSync(path.join(B.dir, 'files'), { recursive: true });
    expect(await stateOf(B.s, CC_CHAT)).toMatchObject({ state: 'missing', from: A_HEX });
    w.l.off.delete(A_HEX);
    await B.s.sweep();                                                   // nothing new was said
    expect((await stateOf(B.s, CC_CHAT)).state).toBe('here');
    await B.s.opened(CC_CHAT);
    expect(fs.readFileSync(result(b), 'utf8')).toBe('long result');
  }, 60_000);

  it('the device that runs the chat gets its own files back after a clean-up, and no other device loses or misses any', async () => {
    const w = world(); const a = home(); claudeChat(a); const b = home(); const c = home();
    const A = w.device(A_HEX, a); const B = w.device(B_HEX, b); const C = w.device(C_HEX, c);
    await A.s.sweep();                                                   // after the reply: its own files are copied, nobody has asked for them
    fs.rmSync(path.join(a.projects, PROJECT, CC_ID), { recursive: true }); fs.rmSync(path.join(a.claude, 'tasks'), { recursive: true });
    w.chats[0].stamp = '2';
    await A.s.sweep();
    expect((await stateOf(A.s, CC_CHAT)).state).toBe('here');
    await A.s.opened(CC_CHAT);
    expect(fs.readFileSync(result(a), 'utf8')).toBe('long result');
    expect(fs.readFileSync(path.join(a.claude, 'tasks', CC_ID, '1.json'), 'utf8')).toContain('pending');
    // cleaned up again, and another device that never had them asks
    fs.rmSync(path.join(a.projects, PROJECT, CC_ID), { recursive: true });
    await B.s.sweep(); await B.s.opened(CC_CHAT);
    expect(fs.readFileSync(result(b), 'utf8')).toBe('long result');
    // the chat's own device is off: the one that kept them is asked, the way the service chooses (a device that ran it)
    w.l.off.add(A_HEX); w.chats[0].before = [B_HEX];
    await C.s.sweep();
    expect(await C.s.opened(CC_CHAT).then(() => fs.readFileSync(result(c), 'utf8'))).toBe('long result');
  }, 90_000);

  it('a to-do file deleted on purpose stays deleted; a to-do folder the clean-up removed comes back whole', async () => {
    const w = world(); const a = home(); claudeChat(a); const b = home(); const c = home();
    put(a.claude, `tasks/${CC_ID}/2.json`, '{"id":"2"}');
    const A = w.device(A_HEX, a); const B = w.device(B_HEX, b); w.device(C_HEX, c);
    const tasks = path.join(a.claude, 'tasks', CC_ID); const one = path.join(tasks, '1.json');
    await A.s.sweep();
    fs.rmSync(one);                                                      // the program deleted this task; the folder stands
    await A.s.opened(CC_CHAT); await A.s.placeHere(CC_CHAT);
    expect(fs.existsSync(one)).toBe(false);
    await B.s.fetchSideFiles(CC_CHAT, A_HEX);                            // and it is not handed on
    expect(fs.existsSync(path.join(b.claude, 'tasks', CC_ID, '1.json'))).toBe(false);
    fs.rmSync(tasks, { recursive: true });                               // the clean-up removes the whole folder
    await A.s.opened(CC_CHAT);
    expect(fs.existsSync(path.join(tasks, '2.json'))).toBe(true);
    expect(fs.existsSync(one), 'deleted on purpose stays deleted even then').toBe(false);
  }, 90_000);

  it('a YouCoded chat\'s helpers are kept and placed the same way', async () => {
    const w = world(NATIVE_CHAT); const a = home(); nativeChat(a); const b = home();
    w.device(A_HEX, a); const B = w.device(B_HEX, b);
    await B.s.sweep();
    expect(all(b.sessions)).toEqual([]);
    w.l.off.add(A_HEX);
    await B.s.opened(NATIVE_CHAT);
    expect(fs.existsSync(path.join(b.sessions, PROJECT, 'grandchild.jsonl'))).toBe(true);
    expect(fs.existsSync(path.join(b.sessions, '-synthetic-project-sub', 'child-2.jsonl'))).toBe(true);
    const ledger = JSON.parse(fs.readFileSync(path.join(b.sessions, PROJECT, 'parent-1.delegations.json'), 'utf8')) as { delegations: Array<{ reportPath: string }> };
    expect(ledger.delegations[0].reportPath).toBe(path.join(b.sessions, PROJECT, 'specialist-reports', 'child-1.report.md'));
  }, 60_000);
});
