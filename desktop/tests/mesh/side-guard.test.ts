// Nothing is written beside a chat while its program runs or is starting, and writers for one chat take turns. Made-up homes, in-memory lane.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { SideFiles, type SideChat, type SideFilesOptions } from '../../src/main/mesh/side-files/sync';
import { CC_CHAT, CC_ID, PROJECT, claudeChat, home, put, type Home, stateOf } from './side-kit';
import { A_HEX, B_HEX, lane } from './side-lane';
import { tmp } from './helpers';

const open: SideFiles[] = [];
afterEach(async () => { await Promise.all(open.splice(0).map((s) => s.stop())); });
function world() {
  const l = lane(); const chats: SideChat[] = [{ chat: CC_CHAT, host: A_HEX, stamp: '1', lastUsedMs: Date.now() }];
  const device = (hex: string, h: Home, o: Partial<SideFilesOptions> = {}): SideFiles => {
    const s = new SideFiles({
      dir: tmp('side-guard-'), roots: h.roots, self: hex, link: l.link(hex), isMember: () => true, online: (d) => !l.off.has(d), nameOf: () => 'x', running: () => false, phone: false, superHost: () => null,
      chats: async () => chats, fileFor: async () => null, folderFor: async () => PROJECT, pauseMs: 0, client: { askWaitMs: 100, askTries: 3, pieceWaitMs: 100, pieceTries: 2 }, ...o,
    });
    open.push(s); l.ends.set(hex, (f) => s.onFrame(f)); return s;
  };
  return { l, chats, device };
}
const result = (h: Home): string => path.join(h.projects, PROJECT, CC_ID, 'tool-results', 'toolu_01.txt');
const task = (h: Home): string => path.join(h.claude, 'tasks', CC_ID, '1.json');
/** B holds A's files in its own copy, nothing yet in its runtime folders. */
async function held(o: Partial<SideFilesOptions> = {}) {
  const w = world(); const a = home(); claudeChat(a); const b = home();
  w.device(A_HEX, a); const B = w.device(B_HEX, b, o);
  await B.sweep();
  return { w, a, b, B };
}

describe('writing beside a chat', () => {
  it('a program that starts between the question and the write stops the write', async () => {
    let busy = false;
    // the program starts exactly at the last moment before each write
    const { b, B } = await held({ running: () => busy, beforeWrite: () => { busy = true; } });
    await B.opened(CC_CHAT);
    // not one file, the first of them included
    const written = fs.existsSync(b.claude) ? (fs.readdirSync(b.claude, { recursive: true }) as string[]).filter((n) => fs.statSync(path.join(b.claude, n)).isFile()) : [];
    expect(written).toEqual([]);
  }, 60_000);

  it('a chat about to start is written to by that start alone', async () => {
    const { b, B } = await held();
    B.starting(CC_CHAT);
    await B.opened(CC_CHAT);
    expect(fs.existsSync(result(b))).toBe(false);
    await B.placeHere(CC_CHAT);                                          // the start's own step
    expect(fs.existsSync(result(b))).toBe(true);
  }, 60_000);

  it('nothing is written once the time allowed is over', async () => {
    const { b, B } = await held(); let left = 2;
    await B.placeHere(CC_CHAT, () => left-- <= 0);
    const written = [result(b), task(b), path.join(b.claude, 'plans', 'quiet-fox.md'), path.join(b.projects, PROJECT, CC_ID, 'workflows', 'wf_1.json')].filter((f) => fs.existsSync(f));
    expect(written.length).toBeLessThan(2);
  }, 60_000);

  it('a Claude Code this app did not start counts as running', async () => {
    const { b, B } = await held();
    const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
    try {
      put(b.claude, `sessions/${other.pid}.json`, JSON.stringify({ sessionId: CC_ID }));
      await B.opened(CC_CHAT);
      expect(fs.existsSync(result(b))).toBe(false);
    } finally { other.kill('SIGKILL'); await new Promise((r) => other.once('exit', r)); }
    await B.opened(CC_CHAT);                                             // its file is still there, the process is not
    expect(fs.existsSync(result(b))).toBe(true);
  }, 60_000);

  it('an opening and a background fetch of one chat take turns', async () => {
    let inside = 0; let most = 0; let hold = false; let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
    const { w, a, b, B } = await held({ beforeWrite: async () => { if (!hold) return; most = Math.max(most, ++inside); await gate; inside--; } });
    put(a.claude, `tasks/${CC_ID}/1.json`, '{"status":"done"}'); w.chats[0].stamp = '2';
    hold = true;
    const first = B.placeHere(CC_CHAT);
    while (!inside) await new Promise((r) => setTimeout(r, 5));
    const second = B.fetchSideFiles(CC_CHAT, A_HEX);
    await new Promise((r) => setTimeout(r, 500));                        // time for a second writer to get in, if it could
    release(); await first;
    expect(await second).toMatchObject({ ok: true });
    expect(most).toBe(1);
    expect(fs.readFileSync(task(b), 'utf8')).toContain('done');
    expect((await stateOf(B, CC_CHAT)).state).toBe('here');
  }, 60_000);
});
