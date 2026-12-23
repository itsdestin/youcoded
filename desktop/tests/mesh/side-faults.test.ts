// Four faults an independent review found, each as it was shown, and the smaller ones beside them. Made-up homes, in-memory lane.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SideFiles, type SideChat, type SideFilesOptions } from '../../src/main/mesh/side-files/sync';
import { FetchClient } from '../../src/main/mesh/files/fetch';
import { CC_CHAT, CC_ID, PROJECT, claudeChat, home, put, type Home } from './side-kit';
import { A_HEX, B_HEX, lane } from './side-lane';
import { tmp } from './helpers';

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
    const w = world(); const a = home(); claudeChat(a); const b = home(); const c = home();
    const A = w.device(A_HEX, a); const B = w.device(B_HEX, b); const C = w.device(C_HEX, c);
    await B.s.sweep();
    fs.rmSync(path.join(a.projects, PROJECT, CC_ID), { recursive: true });
    await A.s.sweep(); await A.s.opened(CC_CHAT);
    expect(fs.readFileSync(res(a), 'utf8')).toBe('long result');
    fs.rmSync(path.join(a.projects, PROJECT, CC_ID), { recursive: true });
    expect(await C.s.fetchSideFiles(CC_CHAT, A_HEX)).toMatchObject({ ok: true });
    expect(fs.readFileSync(res(c), 'utf8')).toBe('long result');
  }, 60_000);

  it('continued here before the files were taken: they are owed, said to be missing while the old host is off, then fetched', async () => {
    const w = world(); const a = home(); claudeChat(a); const b = home();
    w.device(A_HEX, a); const B = w.device(B_HEX, b);
    w.chats[0].host = B_HEX; w.chats[0].before = [A_HEX]; w.l.off.add(A_HEX);
    await B.s.placeHere(CC_CHAT); await B.s.sweep();
    expect(await B.s.status(CC_CHAT)).toMatchObject({ state: 'missing', from: A_HEX });
    w.l.off.delete(A_HEX);
    await B.s.sweep();
    expect(fs.readFileSync(res(b), 'utf8')).toBe('long result');
    expect((await B.s.status(CC_CHAT)).state).toBe('here');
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
    expect(await B.s.status(CC_CHAT)).toMatchObject({ state: 'missing', from: A_HEX });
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
    const A = w.device(A_HEX, a, { freeBytes: async () => 1024 });
    await A.s.sweep();
    expect(await A.s.status(CC_CHAT)).toMatchObject({ diskLow: true });
    expect(fs.existsSync(path.join(A.dir, 'files'))).toBe(false);
  }, 30_000);
});
