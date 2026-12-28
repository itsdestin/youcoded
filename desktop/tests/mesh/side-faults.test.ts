// Four faults an independent review found, each as it was shown, and the smaller ones beside them. Made-up homes, in-memory lane.
import { itNotOnWindows } from '../platform-marks';   // Windows: taking permissions away does not stop a read
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SideFiles, type SideChat, type SideFilesOptions } from '../../src/main/mesh/side-files/sync';
import { FetchClient } from '../../src/main/mesh/files/fetch';
import { CC_CHAT, CC_ID, PROJECT, claudeChat, home, put, type Home, stateOf } from './side-kit';
import { A_HEX, B_HEX, lane } from './side-lane';
import { tmp } from './helpers';

/** Disk calls the code under test makes, by name. */
const disk = vi.hoisted(() => ({} as Record<string, number>));
vi.mock('node:fs/promises', async (original) => {
  const real = await original<Record<string, unknown>>();
  const counted = Object.fromEntries(['open', 'readFile', 'writeFile', 'copyFile', 'link', 'rename', 'stat', 'lstat', 'readdir', 'mkdir'].map((name) => [name, (...a: unknown[]) => { disk[name] = (disk[name] ?? 0) + 1; return (real[name] as (...x: unknown[]) => unknown)(...a); }]));
  return { ...real, ...counted };
});

const C_HEX = Buffer.alloc(16, 3).toString('hex');
const open: SideFiles[] = [];
afterEach(async () => { await Promise.all(open.splice(0).map((s) => s.stop())); });
function world() {
  const l = lane(); const chats: SideChat[] = [{ chat: CC_CHAT, host: A_HEX, stamp: '1', lastUsedMs: Date.now() }];
  const device = (hex: string, h: Home, o: Partial<SideFilesOptions> = {}): { s: SideFiles; dir: string } => {
    const dir = tmp('side-faults-');
    const s = new SideFiles({
      dir, roots: h.roots, self: hex, link: l.link(hex), isMember: () => true, online: (d) => !l.off.has(d), nameOf: () => 'x', running: () => false, phone: false, superHost: () => null,
      chats: async (only) => chats.filter((c) => !only || only.includes(c.chat)), fileFor: async () => null, folderFor: async () => PROJECT, pauseMs: 0, client: { askWaitMs: 100, askTries: 3, pieceWaitMs: 100, pieceTries: 2 }, ...o,
    });
    open.push(s); l.ends.set(hex, (f) => s.onFrame(f)); return { s, dir };
  };
  return { l, chats, device };
}
const res = (h: Home, id = CC_ID): string => path.join(h.projects, PROJECT, id, 'tool-results', 'toolu_01.txt');

describe('faults found in review', () => {
  it('after a clean-up on the chat\'s own device it restores them, and a third device is handed all of them', async () => {
    const w = world(); const a = home(); claudeChat(a); const c = home();
    const A = w.device(A_HEX, a); const C = w.device(C_HEX, c);
    // nobody has ever asked A for them: what it has in its own copy is only what it took there itself
    await A.s.sweep();
    fs.rmSync(path.join(a.projects, PROJECT, CC_ID), { recursive: true });
    w.chats[0].stamp = '2';
    await A.s.sweep(); await A.s.opened(CC_CHAT);
    expect(fs.existsSync(res(a)) && fs.readFileSync(res(a), 'utf8')).toBe('long result');
    fs.rmSync(path.join(a.projects, PROJECT, CC_ID), { recursive: true });
    expect(await C.s.fetchSideFiles(CC_CHAT, A_HEX)).toMatchObject({ ok: true });
    expect(fs.readFileSync(res(c), 'utf8')).toBe('long result');
  }, 60_000);

  it('continued here before the files were taken: they are owed, said to be missing while the old host is off, then fetched', async () => {
    const w = world(); const a = home(); claudeChat(a); const b = home();
    w.device(A_HEX, a); const B = w.device(B_HEX, b);
    w.chats[0].host = B_HEX; w.chats[0].before = [A_HEX]; w.l.off.add(A_HEX);
    await B.s.placeHere(CC_CHAT); await B.s.sweep();
    expect(await stateOf(B.s, CC_CHAT)).toMatchObject({ state: 'missing', from: A_HEX });
    w.l.off.delete(A_HEX);
    await B.s.sweep();
    expect(fs.readFileSync(res(b), 'utf8')).toBe('long result');
    expect((await stateOf(B.s, CC_CHAT)).state).toBe('here');
  }, 60_000);

  it('with the old host off, another device that has them is asked', async () => {
    const w = world(); const a = home(); claudeChat(a); const b = home(); const c = home();
    w.device(A_HEX, a); const B = w.device(B_HEX, b); const C = w.device(C_HEX, c);
    await C.s.sweep();
    w.chats[0].host = B_HEX; w.chats[0].before = [A_HEX]; w.l.off.add(A_HEX);
    await B.s.placeHere(CC_CHAT);
    w.chats[0].before = [A_HEX, C_HEX];
    await B.s.sweep();
    expect(fs.readFileSync(res(b), 'utf8')).toBe('long result');
    // still asked for from the old host when it is back: the other may have been behind
    expect(await stateOf(B.s, CC_CHAT)).toMatchObject({ state: 'missing', from: A_HEX });
  }, 60_000);

  it('a chat placed under a new session id gets every file under that id', async () => {
    const w = world(); const a = home(); claudeChat(a); const b = home(); claudeChat(b);
    const NEW = '11111111-2222-4333-8444-555555555555';
    const own = put(b.projects, `${PROJECT}/${NEW}.jsonl`, '{}\n');
    w.device(A_HEX, a); const B = w.device(B_HEX, b, { fileFor: async () => own });
    expect(await B.s.fetchSideFiles(CC_CHAT, A_HEX)).toMatchObject({ ok: true });
    expect(fs.readFileSync(res(b, NEW), 'utf8')).toBe('long result');
    expect(fs.readFileSync(path.join(b.claude, 'tasks', NEW, '1.json'), 'utf8')).toContain('pending');
  }, 60_000);

  it('a helper\'s notes rewritten on the host reach the other device', async () => {
    const w = world(); const a = home(); claudeChat(a); const b = home();
    w.device(A_HEX, a); const B = w.device(B_HEX, b);
    await B.s.fetchSideFiles(CC_CHAT, A_HEX);
    const rel = `${PROJECT}/${CC_ID}/subagents/agent-a1.meta.json`;
    put(a.projects, rel, '{"agentType":"x","done":true}'); w.chats[0].stamp = '2';
    expect(await B.s.fetchSideFiles(CC_CHAT, A_HEX)).toMatchObject({ ok: true });
    expect(fs.readFileSync(path.join(b.projects, rel), 'utf8')).toBe('{"agentType":"x","done":true}');
  }, 60_000);

  it('files of a chat that is not in the Mesh, or was deleted, are not handed out', async () => {
    const w = world(); const a = home(); claudeChat(a); const b = home();
    w.device(A_HEX, a); const B = w.device(B_HEX, b);
    w.chats.length = 0;
    expect(await B.s.fetchSideFiles(CC_CHAT, A_HEX)).toMatchObject({ ok: false, reason: 'no-such-chat' });
    expect(fs.existsSync(res(b))).toBe(false);
  }, 60_000);

  it('a device that never answers does not hold the queue for half an hour', async () => {
    const l = lane(); l.drop.push((kind) => kind === 'fetch.side');
    const client = new FetchClient({ link: l.link(B_HEX), askWaitMs: 20, askTries: 3 });
    expect(await client.side(A_HEX, CC_CHAT, undefined)).toEqual({ ok: false, reason: 'no-answer' });
    expect(l.sent.filter((k) => k === 'fetch.side').length).toBe(3);
  }, 20_000);

  it('a nearly full disk stops the copying and says so', async () => {
    const w = world(); const a = home(); claudeChat(a);
    const A = w.device(A_HEX, a, { freeBytes: async () => 1024, copiesOnly: true });
    await A.s.sweep();
    expect(await stateOf(A.s, CC_CHAT)).toMatchObject({ diskLow: true });
    expect((fs.readdirSync(A.dir, { recursive: true }) as string[]).filter((n) => n.startsWith('files') && fs.statSync(path.join(A.dir, n)).isFile())).toEqual([]);
  }, 30_000);

  itNotOnWindows('one unreadable file stops nothing: the rest travels, the chat is not said to be all here, and the file follows once it can be read', async () => {
    const w = world(); const a = home(); claudeChat(a); const b = home();
    const bad = path.join(a.claude, 'tasks', CC_ID, '1.json'); fs.chmodSync(bad, 0);
    const ID2 = '22222222-2222-4222-8222-222222222222';
    put(a.projects, `${PROJECT}/${ID2}.jsonl`, '{}\n'); put(a.projects, `${PROJECT}/${ID2}/tool-results/two.txt`, 'two');
    w.chats.push({ chat: `claude-code:${ID2}`, host: A_HEX, stamp: '1', lastUsedMs: Date.now() - 1000 });
    const A = w.device(A_HEX, a); const B = w.device(B_HEX, b);
    await A.s.sweep();
    expect((await stateOf(A.s, CC_CHAT)).state).toBe('missing');
    expect(await B.s.fetchSideFiles(CC_CHAT, A_HEX)).toMatchObject({ ok: false, reason: 'incomplete' });
    expect(fs.readFileSync(res(b), 'utf8')).toBe('long result');
    expect((await stateOf(B.s, CC_CHAT)).state).toBe('missing');
    await B.s.sweep(); await B.s.opened(`claude-code:${ID2}`);
    expect(fs.readFileSync(path.join(b.projects, PROJECT, ID2, 'tool-results', 'two.txt'), 'utf8')).toBe('two');
    fs.chmodSync(bad, 0o644);
    await A.s.sweep(); await B.s.sweep(); await B.s.opened(CC_CHAT);
    expect((await stateOf(A.s, CC_CHAT)).state).toBe('here');
    expect((await stateOf(B.s, CC_CHAT)).state).toBe('here');
    expect(fs.existsSync(path.join(b.claude, 'tasks', CC_ID, '1.json'))).toBe(true);
  }, 90_000);

  it('a fetch never rejects, whatever fails inside it', async () => {
    const w = world(); const b = home();
    const B = w.device(B_HEX, b, { chats: async () => { throw new Error('the log cannot be read'); } });
    await expect(B.s.fetchSideFiles(CC_CHAT, A_HEX)).resolves.toMatchObject({ ok: false, reason: 'error' });
    await expect(B.s.opened(CC_CHAT)).resolves.toBeUndefined();
    await expect(B.s.placeHere(CC_CHAT)).resolves.toBeUndefined();
  }, 30_000);

  it('continued here, every device that ran the chat is asked, and each is owed until it has answered in full', async () => {
    const w = world(); const a = home(); claudeChat(a); const c = home(); claudeChat(c); const b = home();
    put(c.projects, `${PROJECT}/${CC_ID}/tool-results/made-on-C.txt`, 'newest work');
    w.device(A_HEX, a); w.device(C_HEX, c); const B = w.device(B_HEX, b);
    w.chats[0] = { chat: CC_CHAT, host: B_HEX, stamp: '2', lastUsedMs: Date.now(), before: [A_HEX, C_HEX] };
    w.l.off.add(C_HEX);
    await B.s.placeHere(CC_CHAT); await B.s.sweep();
    expect(await stateOf(B.s, CC_CHAT)).toMatchObject({ state: 'missing', from: C_HEX });   // A answering pays off only A
    w.l.off.delete(C_HEX);
    await B.s.sweep(); await B.s.placeHere(CC_CHAT);
    expect(fs.readFileSync(path.join(b.projects, PROJECT, CC_ID, 'tool-results', 'made-on-C.txt'), 'utf8')).toBe('newest work');
    expect((await stateOf(B.s, CC_CHAT)).state).toBe('here');
  }, 60_000);

  itNotOnWindows('a device removed from the set leaves nothing counted as missing', async () => {
    const w = world(); const a = home(); claudeChat(a); const b = home(); const gone = new Set<string>();
    w.device(A_HEX, a); const B = w.device(B_HEX, b, { isMember: (d: string) => !gone.has(d) });
    fs.chmodSync(res(a), 0);
    expect(await B.s.fetchSideFiles(CC_CHAT, A_HEX)).toMatchObject({ ok: false, reason: 'incomplete' });
    expect((await stateOf(B.s, CC_CHAT)).state).toBe('missing');
    gone.add(A_HEX);
    expect((await stateOf(B.s, CC_CHAT)).state).toBe('here');
    fs.chmodSync(res(a), 0o600);
  }, 60_000);

  it('a device removed from the set is no longer owed, and the chat is not said to be missing for ever', async () => {
    const w = world(); const a = home(); claudeChat(a); const b = home(); const gone = new Set<string>();
    w.device(A_HEX, a); const B = w.device(B_HEX, b, { isMember: (d: string) => !gone.has(d) });
    w.chats[0] = { chat: CC_CHAT, host: B_HEX, stamp: '2', lastUsedMs: Date.now(), before: [A_HEX, C_HEX] };
    w.l.off.add(C_HEX);
    await B.s.placeHere(CC_CHAT); await B.s.sweep();
    expect((await stateOf(B.s, CC_CHAT)).state).toBe('missing');
    gone.add(C_HEX);
    expect((await stateOf(B.s, CC_CHAT)).state).toBe('here');
  }, 60_000);

  it('to-do lists follow the chat to a new session id even where that id already has a to-do folder', async () => {
    const w = world(); const a = home(); claudeChat(a); const b = home(); let file: string | null = null;
    w.device(A_HEX, a); const B = w.device(B_HEX, b, { fileFor: async () => file });
    await B.s.fetchSideFiles(CC_CHAT, A_HEX);
    const NEW = '11111111-2222-4333-8444-555555555555';
    file = put(b.projects, `${PROJECT}/${NEW}.jsonl`, '{}\n'); put(b.claude, `tasks/${NEW}/.highwatermark`, '1');
    await B.s.fetchSideFiles(CC_CHAT, A_HEX);
    expect(fs.existsSync(path.join(b.claude, 'tasks', NEW, '1.json'))).toBe(true);
  }, 60_000);

  it('the device\'s own files are protected however full the disk is, where that costs no space', async () => {
    const w = world(); const a = home(); claudeChat(a);
    const A = w.device(A_HEX, a, { freeBytes: async () => 1024 });
    await A.s.sweep();
    fs.rmSync(path.join(a.projects, PROJECT, CC_ID), { recursive: true });
    await A.s.placeHere(CC_CHAT);
    expect(fs.readFileSync(res(a), 'utf8')).toBe('long result');
    expect(await stateOf(A.s, CC_CHAT)).toMatchObject({ diskLow: false });
  }, 60_000);

  it('one file under two names: changed in place, replaced, or appended to by either side, nothing is lost', async () => {
    const w = world(); const a = home(); claudeChat(a); const b = home();
    const A = w.device(A_HEX, a); const B = w.device(B_HEX, b);
    const task = (h: Home): string => path.join(h.claude, 'tasks', CC_ID, '1.json');
    const helper = (h: Home): string => path.join(h.projects, PROJECT, CC_ID, 'subagents', 'agent-a1.jsonl');
    await B.s.fetchSideFiles(CC_CHAT, A_HEX);
    fs.writeFileSync(task(a), '{"status":"changed in place"}');            // truncate and write: the same file
    fs.writeFileSync(`${task(a)}.new`, '{"agentType":"replaced"}'); fs.renameSync(`${task(a)}.new`, path.join(a.projects, PROJECT, CC_ID, 'subagents', 'agent-a1.meta.json'));
    fs.appendFileSync(helper(a), '{"a":2}\n');
    w.chats[0].stamp = '2';
    await B.s.fetchSideFiles(CC_CHAT, A_HEX);
    expect(fs.readFileSync(task(b), 'utf8')).toContain('changed in place');
    expect(fs.readFileSync(helper(b), 'utf8')).toBe('{"a":1}\n{"a":2}\n');
    expect(fs.readFileSync(path.join(b.projects, PROJECT, CC_ID, 'subagents', 'agent-a1.meta.json'), 'utf8')).toContain('replaced');
    // a placed file that the program then writes to: the other device gets it, and keeps nothing of the older one in its way
    fs.appendFileSync(helper(b), '{"b":3}\n'); fs.writeFileSync(task(b), '{"status":"done on B"}');
    w.chats[0] = { chat: CC_CHAT, host: B_HEX, stamp: '3', lastUsedMs: Date.now(), before: [A_HEX] };
    await B.s.sweep();
    expect(await A.s.fetchSideFiles(CC_CHAT, B_HEX)).toMatchObject({ ok: true });
    expect(fs.readFileSync(helper(a), 'utf8')).toBe('{"a":1}\n{"a":2}\n{"b":3}\n');
    expect(fs.readFileSync(task(a), 'utf8')).toContain('done on B');
  }, 90_000);

  it('thousands of small results are copied without a disk wait for each, and a chat whose files are in place opens without copying any', async () => {
    const w = world(); const a = home(); claudeChat(a);
    for (let i = 0; i < 2000; i++) put(a.projects, `${PROJECT}/${CC_ID}/tool-results/r${i}.txt`, `x${i}`);
    const A = w.device(A_HEX, a);
    const durable = vi.spyOn(fs.promises, 'open');   // (a write that waits for the disk opens its file through here)
    const count = async (run: () => Promise<unknown>): Promise<Record<string, number>> => {
      for (const k of Object.keys(disk)) delete disk[k];
      durable.mockClear(); await run();
      return { ...disk, waited: durable.mock.calls.length };
    };
    const calls = (c: Record<string, number>): number => Object.entries(c).reduce((n, [k, v]) => (k === 'waited' ? n : n + v), 0);
    // WHY counts and not a time limit: a busy computer is slow without the code doing more. What made this take over a minute was a disk wait after each file
    const copied = await count(() => A.s.sweep());
    expect(copied.waited).toBeLessThan(20);
    expect(calls(copied)).toBeLessThan(12 * 2000);        // about ten small calls a file
    const opened = await count(() => A.s.placeHere(CC_CHAT));
    expect(opened.waited).toBeLessThan(20);
    for (const k of ['open', 'readFile', 'copyFile', 'link']) expect([k, opened[k] ?? 0]).toEqual([k, 0]);
    expect(calls(opened)).toBeLessThan(4 * 2000);         // looks at each file, three calls
  }, 120_000);
});
