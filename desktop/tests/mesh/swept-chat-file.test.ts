import { ChatStore } from '../../src/main/mesh/store';
import { ChatFeed } from '../../src/main/mesh/chat-feed';
import { ChatFiles } from '../../src/main/mesh/chat-files';
// The runtime's own clean-up deletes old chat files. A chat in the Mesh is still held in the Mesh's store: is its file put back where the app resumes it when the chat is moved,
// continued here or opened on the device that runs it? And the deletion itself must never travel. Real services, two devices, virtual clock.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cc } from './support/store/fixtures';
import { bindMoveHost } from '../../src/main/mesh/move-bridge';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { vi.restoreAllMocks(); bindMoveHost(null); await W?.stopAll(); });

const SESSION = '9c4b1f20-7a3e-4b1d-9c55-1f2e3d4c5b6a';
const CHAT = `claude-code:${SESSION}`;
type Dev = Awaited<ReturnType<ReturnType<typeof serviceWorld>['boot']>>;
const beside = (d: Dev): string => path.join(d.claudeDir, '-synthetic-project', SESSION, 'tool-results', 'toolu_01.txt');
const fileOf = (d: Dev): string => { const dir = path.join(d.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true }); return path.join(dir, `${SESSION}.jsonl`); };
const found = (d: Dev): string[] => fs.readdirSync(d.claudeDir).flatMap((p) => { const f = path.join(d.claudeDir, p, `${SESSION}.jsonl`); return fs.existsSync(f) ? [f] : []; });
const text = Buffer.concat([cc.user('quince', { sessionId: SESSION, cwd: os.tmpdir() }), cc.block('c1', 'end_turn', 'text', { sessionId: SESSION })]);

async function two() {
  W = serviceWorld(['A', 'B']);
  const A = await W.boot('A'); const B = await W.boot('B');
  await A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
  fs.writeFileSync(fileOf(A), text);
  fs.mkdirSync(path.dirname(beside(A)), { recursive: true }); fs.writeFileSync(beside(A), 'long result');
  await A.svc.chatFeedPoke();
  await W.until(async () => { const r = (await B.svc.chats()).find((x) => x.chatId === CHAT); return !!r && r.lines === 2; }, 'B holds the chat', 20_000);
  return { A, B };
}
/** A service's own clock is virtual here: let the background work run. */
async function swept(d: Dev): Promise<void> { let done = false; void d.svc.sideSweep().then(() => { done = true; }); await W.until(() => done, 'the background pass finished', 600_000); }
/** The app's session starter: it "resumes" only when the chat's file is there, as the real program does. */
function app(on: Dev): { started: number } {
  const seen = { started: 0 }; let live = false;
  bindMoveHost({
    hasSession: () => live, replyRunning: () => false, messageWaiting: () => false, providerOf: () => null, endSession: async () => { live = false; return { windowId: null }; },
    canStart: async () => null, startSession: async () => { if (!found(on).length) return false; live = true; seen.started++; return true; },
  });
  return seen;
}

describe('a chat whose file the runtime\'s clean-up deleted', () => {
  it('is put back when the device that runs it opens it, with every line, and nothing is deleted anywhere else', async () => {
    const { A, B } = await two();
    await swept(A);                                                      // after the reply: its own files are copied
    fs.rmSync(fileOf(A)); fs.rmSync(path.join(path.dirname(fileOf(A)), SESSION), { recursive: true });
    await A.svc.chatFeedPoke(); await W.elapse(30_000, 1_000);
    const row = (await B.svc.chats()).find((r) => r.chatId === CHAT);
    expect(row?.lines, 'the other device still has the chat').toBe(2);
    const s = app(A);
    expect(await A.svc.startChatHere(CHAT)).toBe(true);
    expect(s.started).toBe(1);
    expect(fs.readFileSync(found(A)[0]).equals(text)).toBe(true);
    expect(fs.readFileSync(beside(A), 'utf8')).toBe('long result');
    await A.svc.chatFeedPoke(); await W.elapse(10_000, 1_000);
    expect((await B.svc.chats()).find((r) => r.chatId === CHAT)?.versions.length, 'the file put back is the same chat, not a second version').toBe(1);
  }, 240_000);

  it('is put back on a device that continues it, and again when that device later opens it after another clean-up', async () => {
    const { A, B } = await two();
    A.carrier.setOnline(false);
    await B.svc.takeOver(CHAT, { reason: 'host-offline' });
    await W.until(() => found(B).length === 1, 'B has the file', 30_000);
    const placed = fs.readFileSync(found(B)[0]);       // (up to the last finished reply, which is what was continued)
    fs.rmSync(found(B)[0]);
    await B.svc.chatFeedPoke();
    app(B);
    expect(await B.svc.startChatHere(CHAT)).toBe(true);
    expect(fs.readFileSync(found(B)[0]).equals(placed)).toBe(true);
  }, 240_000);

  it('the app\'s own resume gets the file and what is beside it back before the program starts, however long that takes', async () => {
    const { A } = await two();
    await swept(A);
    fs.rmSync(fileOf(A)); fs.rmSync(path.join(path.dirname(fileOf(A)), SESSION), { recursive: true });
    await A.svc.chatFeedPoke();
    app(A);
    await A.svc.restoreBeforeStart('claude-code:00000000-0000-4000-8000-000000000000');   // not in the Mesh: nothing
    expect(found(A)).toEqual([]);
    // a slow disk: the answer comes when the file is back, not when a clock runs out
    const read = ChatStore.prototype.read;
    vi.spyOn(ChatStore.prototype, 'read').mockImplementation(async function (this: ChatStore, ...a: Parameters<ChatStore['read']>) { await new Promise((r) => setTimeout(r, 2_500)); return read.apply(this, a); });
    await A.svc.restoreBeforeStart(CHAT);
    expect(fs.readFileSync(found(A)[0]).equals(text)).toBe(true);
    expect(fs.readFileSync(beside(A), 'utf8')).toBe('long result');
  }, 240_000);
  it('a chat whose file cannot be put back is not started without it: the app\'s resume is refused and the Mesh\'s own start fails with why', async () => {
    const { A } = await two();
    await swept(A);
    fs.rmSync(fileOf(A)); await A.svc.chatFeedPoke();
    app(A);
    vi.spyOn(ChatStore.prototype, 'read').mockRejectedValue(new Error('the disk says no'));
    await expect(A.svc.restoreBeforeStart(CHAT)).rejects.toThrow('mesh-start-check-failed');
    expect(await A.svc.startChatHere(CHAT)).toBe(false);
    expect(found(A)).toEqual([]);
  }, 240_000);
  it('a chat with history and no folder here to put its file in is refused, not started without it', async () => {
    const { A, B } = await two();
    A.carrier.setOnline(false);
    await B.svc.takeOver(CHAT, { reason: 'host-offline' });
    await W.until(() => found(B).length === 1, 'B has the file', 30_000);
    fs.rmSync(found(B)[0]);
    // (the file was cleaned up and the project folder is gone, and nothing remembers where the file was)
    vi.spyOn(ChatFiles.prototype, 'fileFor').mockReturnValue(null);
    vi.spyOn(ChatFeed.prototype, 'pathOf').mockReturnValue(null);
    vi.spyOn(B.svc, 'localProjectFolder').mockResolvedValue(null);
    app(B);
    await expect(B.svc.restoreBeforeStart(CHAT)).rejects.toThrow('mesh-start-check-failed');
    expect(await B.svc.startChatHere(CHAT)).toBe(false);
  }, 240_000);
});
