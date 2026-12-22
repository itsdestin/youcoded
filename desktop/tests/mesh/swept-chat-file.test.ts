// The runtime's own clean-up deletes old chat files. A chat in the Mesh is still held in the Mesh's store: is its file put back where the app resumes it when the chat is moved,
// continued here or opened on the device that runs it? And the deletion itself must never travel. Real services, two devices, virtual clock.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cc } from './support/store/fixtures';
import { bindMoveHost } from '../../src/main/mesh/move-bridge';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { bindMoveHost(null); await W?.stopAll(); });

const SESSION = '9c4b1f20-7a3e-4b1d-9c55-1f2e3d4c5b6a';
const CHAT = `claude-code:${SESSION}`;
type Dev = Awaited<ReturnType<ReturnType<typeof serviceWorld>['boot']>>;
const fileOf = (d: Dev): string => { const dir = path.join(d.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true }); return path.join(dir, `${SESSION}.jsonl`); };
const found = (d: Dev): string[] => fs.readdirSync(d.claudeDir).flatMap((p) => { const f = path.join(d.claudeDir, p, `${SESSION}.jsonl`); return fs.existsSync(f) ? [f] : []; });
const text = Buffer.concat([cc.user('quince', { sessionId: SESSION, cwd: os.tmpdir() }), cc.block('c1', 'end_turn', 'text', { sessionId: SESSION })]);

async function two() {
  W = serviceWorld(['A', 'B']);
  const A = await W.boot('A'); const B = await W.boot('B');
  await A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
  fs.writeFileSync(fileOf(A), text);
  await A.svc.chatFeedPoke();
  await W.until(async () => { const r = (await B.svc.chats()).find((x) => x.chatId === CHAT); return !!r && r.lines === 2; }, 'B holds the chat', 20_000);
  return { A, B };
}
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
    fs.rmSync(fileOf(A));
    await A.svc.chatFeedPoke(); await W.elapse(30_000, 1_000);
    const row = (await B.svc.chats()).find((r) => r.chatId === CHAT);
    expect(row?.lines, 'the other device still has the chat').toBe(2);
    const s = app(A);
    expect(await A.svc.startChatHere(CHAT)).toBe(true);
    expect(s.started).toBe(1);
    expect(fs.readFileSync(found(A)[0]).equals(text)).toBe(true);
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
});
