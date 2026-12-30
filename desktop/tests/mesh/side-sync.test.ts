// When a device asks for side files, and what it knows about what is missing. Two devices joined by the in-memory lane, made-up homes, the control log stood in for by a list.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SideFiles, type SideChat, type SideFilesOptions } from '../../src/main/mesh/side-files/sync';
import { CC_CHAT, CC_ID, NATIVE_CHAT, PROJECT, claudeChat, home, nativeChat, put, type Home, stateOf } from './side-kit';
import { A_HEX, B_HEX, lane } from './side-lane';
import { tmp } from './helpers';

const DAY = 86_400_000;
const open: SideFiles[] = [];
afterEach(async () => { await Promise.all(open.splice(0).map((s) => s.stop())); });

function world() {
  const l = lane();
  const chats: SideChat[] = [{ chat: CC_CHAT, host: A_HEX, stamp: '1', lastUsedMs: Date.now() }];
  const device = (hex: string, h: Home, o: Partial<SideFilesOptions> = {}): SideFiles => {
    const s = new SideFiles({
      dir: tmp('side-dev-'), roots: h.roots, self: hex, link: l.link(hex), isMember: () => true, online: (d) => !l.off.has(d), nameOf: (d) => (d === A_HEX ? 'Desktop' : 'Laptop'),
      phone: false, superHost: () => null, running: () => false, chats: async () => chats, fileFor: async () => null, folderFor: async () => PROJECT, pauseMs: 0, client: { askWaitMs: 100, askTries: 3, pieceWaitMs: 100, pieceTries: 2, chunkBytes: 256 * 1024 }, ...o,
    });
    open.push(s); l.ends.set(hex, (f) => s.onFrame(f)); return s;
  };
  const a = home(); claudeChat(a); const b = home();
  return { l, chats, a, b, A: device(A_HEX, a), device };
}
const side = (h: Home, rel: string): string => path.join(h.projects, PROJECT, CC_ID, rel);
const task = (h: Home): string => path.join(h.claude, 'tasks', CC_ID, '1.json');

describe('when side files are asked for', () => {
  it('a computer takes a recent chat after a reply and only the new part after the next, to-do lists included', async () => {
    const w = world(); const B = w.device(B_HEX, w.b);
    await B.sweep();
    expect(fs.existsSync(side(w.b, 'subagents/agent-a1.jsonl'))).toBe(false);   // kept in the Mesh's own folder until the chat is opened
    await B.placeHere(CC_CHAT);
    expect(fs.readFileSync(side(w.b, 'subagents/agent-a1.jsonl'), 'utf8')).toBe('{"a":1}\n');
    expect(fs.existsSync(task(w.b))).toBe(true);
    expect((await stateOf(B, CC_CHAT)).state).toBe('here');
    const before = w.l.bytes;
    await B.sweep();                                   // nothing new was said: nothing is asked
    expect(w.l.bytes).toBe(before);
    fs.appendFileSync(side(w.a, 'subagents/agent-a1.jsonl'), '{"a":2}\n'); w.chats[0].stamp = '2';
    await B.sweep(); await B.placeHere(CC_CHAT);
    expect(fs.readFileSync(side(w.b, 'subagents/agent-a1.jsonl'), 'utf8')).toBe('{"a":1}\n{"a":2}\n');
    expect((await B.fetchSideFiles(CC_CHAT, A_HEX)).ok).toBe(true);
    expect(fs.readFileSync(task(w.b), 'utf8')).toContain('pending');
  }, 60_000);

  it('a phone only learns what there is, until the chat is opened; an older chat waits too, unless this computer keeps old chats', async () => {
    const w = world();
    const phone = home(); const P = w.device(B_HEX, phone, { phone: true });
    await P.sweep();
    expect(fs.existsSync(side(phone, 'subagents/agent-a1.jsonl'))).toBe(false);
    expect(await stateOf(P, CC_CHAT)).toMatchObject({ state: 'missing', from: A_HEX });
    w.l.off.add(A_HEX);
    await P.opened(CC_CHAT);
    expect((await stateOf(P, CC_CHAT)).state).toBe('missing');       // the other computer is off: it is known what is missing
    w.l.off.delete(A_HEX);
    await P.opened(CC_CHAT);
    expect((await stateOf(P, CC_CHAT)).state).toBe('here');

    w.chats[0].lastUsedMs = Date.now() - 31 * DAY;
    const plain = home(); let keep = false; const Q = w.device(B_HEX, plain, { keepsOld: async () => keep });
    await Q.sweep();
    expect(fs.existsSync(side(plain, 'subagents/agent-a1.jsonl'))).toBe(false);
    expect(await Q.keepsOldChats()).toBe(false);
    keep = true; Q.keepOldChanged(true);                                 // turning it on starts fetching by itself
    await Q.sweep(); await Q.placeHere(CC_CHAT);
    expect(fs.existsSync(side(plain, 'subagents/agent-a1.jsonl'))).toBe(true);
    keep = false; Q.keepOldChanged(false);                               // off: nothing more is fetched, and nothing saved is deleted
    w.chats[0].stamp = 'later';
    const added = path.join(w.a.projects, PROJECT, CC_ID, 'tool-results', 'new.txt'); fs.writeFileSync(added, 'new');
    const sent = w.l.sent.length;
    await Q.sweep();
    expect(w.l.sent.length, 'nothing asked for').toBe(sent);
    expect(fs.existsSync(side(plain, 'subagents/agent-a1.jsonl'))).toBe(true);
  }, 60_000);

  it('two computers that each asked the other, with nothing to give, both end up complete (two real computers told each other "a file is missing" for ever)', async () => {
    const w = world(); w.chats[0].chat = NATIVE_CHAT;                    // a chat with no files of its own
    const A = w.device(A_HEX, home()); const B = w.device(B_HEX, home());
    w.l.off.add(A_HEX); await B.fetchSideFiles(NATIVE_CHAT, A_HEX); w.l.off.delete(A_HEX);
    w.l.off.add(B_HEX); await A.fetchSideFiles(NATIVE_CHAT, B_HEX); w.l.off.delete(B_HEX);
    for (const [s, other] of [[B, A_HEX], [A, B_HEX], [B, A_HEX]] as const) await s.fetchSideFiles(NATIVE_CHAT, other);
    expect((await stateOf(A, NATIVE_CHAT)).state).toBe('here');
    expect((await stateOf(B, NATIVE_CHAT)).state).toBe('here');
    expect((await A.fetchSideFiles(NATIVE_CHAT, B_HEX)).ok).toBe(true);
  }, 60_000);

  it('a move does not wait behind an attached-files fetch whose computer never answers', async () => {
    const C_HEX = 'c'.repeat(32);
    const w = world(); const slow = { askWaitMs: 5_000, askTries: 3, pieceWaitMs: 100, pieceTries: 2 };
    const B = w.device(B_HEX, w.b, { client: slow }); const c = home(); claudeChat(c); w.device(C_HEX, c);
    let asked = 0; w.l.ends.set(A_HEX, () => { asked++; });                  // on, and silent
    void B.fetchAttached(CC_CHAT);
    await expect.poll(() => asked).toBeGreaterThan(0);
    const t0 = Date.now();
    expect((await B.fetchSideFiles(CC_CHAT, C_HEX)).ok).toBe(true);
    console.log('MSVAL move', Date.now() - t0);
    expect(Date.now() - t0).toBeLessThan(4_000);
  }, 60_000);

  it('a move goes on without the files when the old computer is off, and they arrive later without touching newer ones', async () => {
    const w = world(); const B = w.device(B_HEX, w.b);
    w.l.off.add(A_HEX); w.chats[0].host = B_HEX;                        // the chat was continued here
    const r = await B.fetchSideFiles(CC_CHAT, A_HEX);
    expect(r).toMatchObject({ ok: false, reason: 'offline' });
    expect(await stateOf(B, CC_CHAT)).toMatchObject({ state: 'missing' });
    put(w.b.claude, `tasks/${CC_ID}/1.json`, '{"id":"1","status":"newer, written here"}');
    w.l.off.delete(A_HEX);
    await B.sweep();
    expect(fs.existsSync(side(w.b, 'tool-results/toolu_01.txt'))).toBe(true);
    expect(fs.readFileSync(task(w.b), 'utf8')).toContain('newer');
    expect((await stateOf(B, CC_CHAT)).state).toBe('here');
  }, 60_000);

  it('"go on without" stops a move\'s download, and progress is told in bytes', async () => {
    const w = world(); const B = w.device(B_HEX, w.b);
    put(w.a.projects, `${PROJECT}/${CC_ID}/tool-results/big.txt`, Buffer.alloc(3 * 1024 * 1024, 7));
    const stop = new AbortController(); const seen: Array<[number, number]> = [];
    const r = await B.fetchSideFiles(CC_CHAT, A_HEX, { signal: stop.signal, onProgress: (done, total) => { seen.push([done, total]); if (done > 0) stop.abort(); } });
    expect(r).toMatchObject({ ok: false, reason: 'cancelled' });
    expect(seen.at(-1)![1]).toBeGreaterThan(3 * 1024 * 1024);
    expect((await stateOf(B, CC_CHAT)).state).toBe('missing');
    expect((await B.fetchSideFiles(CC_CHAT, A_HEX)).ok).toBe(true);
  }, 60_000);

  it('looking at a chat before moving it here does not leave the move with an old to-do list', async () => {
    const w = world(); const B = w.device(B_HEX, w.b);
    await B.opened(CC_CHAT);
    expect(fs.existsSync(side(w.b, 'tool-results/toolu_01.txt'))).toBe(true);
    put(w.a.claude, `tasks/${CC_ID}/1.json`, '{"id":"1","status":"done"}');
    await B.fetchSideFiles(CC_CHAT, A_HEX);
    expect(fs.readFileSync(task(w.b), 'utf8')).toContain('done');
  }, 60_000);

  it('a device that only kept a YouCoded chat can still hand its helpers on', async () => {
    const w = world(); const na = home(); nativeChat(na); const kept = home(); const late = home();
    w.chats.splice(0, 1, { chat: NATIVE_CHAT, host: A_HEX, stamp: '1', lastUsedMs: 0 });
    const C_HEX = Buffer.alloc(16, 3).toString('hex');
    w.device(A_HEX, na); const S = w.device(B_HEX, kept, { superHost: () => B_HEX, keepsOld: async () => true });
    await S.sweep();                                   // the helper records come too
    await S.placeHere(NATIVE_CHAT);
    expect(fs.existsSync(path.join(kept.sessions, PROJECT, 'parent-1.delegations.json'))).toBe(true);
    w.l.off.add(A_HEX);
    const C = w.device(C_HEX, late);
    expect((await C.fetchSideFiles(NATIVE_CHAT, B_HEX)).ok).toBe(true);
    expect(fs.existsSync(path.join(late.sessions, PROJECT, 'grandchild.jsonl'))).toBe(true);
    expect(fs.existsSync(path.join(late.sessions, '-synthetic-project-sub', 'child-2.jsonl'))).toBe(true);
  }, 60_000);
});
