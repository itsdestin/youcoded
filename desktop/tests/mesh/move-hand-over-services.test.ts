// The device a chat LEAVES, through the REAL services (two devices, in-memory relay): whoever starts the move, the losing device ends its own session cleanly and, when the OTHER device started it
// ("Continue here" pulled the chat), its tab becomes a live watch of the chat on the new device. The app's own parts (sessions, window) are stand-ins.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cc } from '../../src/main/mesh/store/fixtures';
import { AudienceFills } from '../../src/main/audience-fill';
import { RemoteChats, bindRemoteChats } from '../../src/main/mesh-remote-chats';
import { bindMeshHost, bindMeshWatcher } from '../../src/main/mesh/watch/app-bridge';
import { bindMoveHost } from '../../src/main/mesh/move-bridge';
import { setActiveMeshUi } from '../../src/main/mesh/active';
import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { bindMeshHost(null); bindMeshWatcher(null); bindRemoteChats(null); bindMoveHost(null); setActiveMeshUi(null); await W?.stopAll(); });

const SESSION = '7d1e2b71-8d3a-4f5b-a610-7c2d9e1f0a55';
const CHAT = `claude-code:${SESSION}`;
const APP_SESSION = 'app-desktop-9';   // WHY not the chat's own id: for a Claude Code chat the running device's session id is NOT the chat id

async function setup() {
  W = serviceWorld(['A', 'B']);
  const A = await W.boot('A'); const B = await W.boot('B');
  await A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
  const dir = path.join(A.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${SESSION}.jsonl`), Buffer.concat([cc.user('quince', { sessionId: SESSION, cwd: os.tmpdir() })  /* WHY a real folder: the target refuses a move whose project folder is not on it */, cc.block('c1', 'end_turn', 'text', { sessionId: SESSION })]));
  await A.svc.chatFeedPoke();
  await W.until(async () => { const r = (await B.svc.chats()).find((x) => x.chatId === CHAT); return !!r && r.hostDeviceName === 'A'; }, 'B lists the chat', 5_000);
  // A's app: one live session of the chat; ending it is what the hand-over must do
  // WHY two flags: the app stand-in is shared by both services; `live` is A's session, `bLive` is the one B's window starts after the chat is B's
  let live = true; let bLive = false; const ended: string[] = [];
  // WHY patched: the world has no relay presence list; "is B on" is what the real relay answers
  (A.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => [B.svc.status().deviceId];
  bindMeshHost({
    sessionIdForChat: (c: string) => (c === CHAT && (live || bLive) ? APP_SESSION : null), chatIdForSession: (s: string) => (s === APP_SESSION && (live || bLive) ? CHAT : null),
    instanceOf: () => null, open: async () => ({ ok: true, epoch: 'e', headSeq: 0, resume: 'events', before: [], page: null, after: [], facts: {} }), call: async () => ({ status: 'accepted' }), closeChat: async () => undefined,
  } as never);
  bindMoveHost({
    hasSession: (c) => c === CHAT && live, replyRunning: () => false, messageWaiting: () => false, providerOf: () => null,
    endSession: async (c) => { if (c === CHAT && live) { live = false; ended.push(c); } return { windowId: 7 }; },
    canStart: async () => null, startSession: async () => { bLive = true; return true; },
  });
  // A's window: a real RemoteChats; the Devices layer opens a chat through it
  const shown: Array<{ windowId?: number; name?: string }> = []; const proxies: Array<{ state: string }> = [];
  const rc = new RemoteChats({ fills: new AudienceFills(), toWindow: () => undefined, isLocalSession: () => false, defaultWindowId: () => 7, chatOfVersion: (v) => A.svc.chatOfVersion(v) });
  bindRemoteChats(rc);
  bindMeshWatcher({ show: async (p, o) => { proxies.push(p); shown.push({ windowId: o?.windowId, name: o?.name }); const r = await rc.show(p, o); return r.ok ? { ok: true, sessionId: r.sessionId } : r; }, close: (id) => rc.close(id), closeChat: (c, i) => rc.closeChat(c, i) });
  setActiveMeshUi(new MeshDevicesUi(A.svc));
  return { A, B, ended, shown, proxies, rc, isLive: () => live, bRuns: () => { bLive = true; } };
}

describe('the device a chat leaves, whoever started the move', () => {
  it('PULL: B takes the chat ("Continue here" on B): A\'s own session ends, and A\'s tab becomes a live watch of the chat on B', async () => {
    const { A, B, ended, shown, proxies, rc, bRuns } = await setup();
    await B.svc.takeOver(CHAT, { reason: 'chip', knowing: true });
    // WHY B's session starts only AFTER A's tab attached: B's window resumes the chat a moment after the takeover, A's hand-over opens its watch at once
    await W.until(() => ended.length === 1, 'A ended its own session', 20_000);
    await W.until(() => shown.length >= 1, 'A opened a watch of the chat on B in the same window', 30_000);
    expect(shown[0].windowId).toBe(7);
    bRuns();   // B's window resumes the chat under the id the engine gave
    await W.until(() => proxies[0].state === 'live', 'A\'s tab is a live watch once B runs the chat', 40_000);
    void A;
  }, 180_000);

  it('PUSH: A moves the chat to B: A\'s session ends (A\'s own window opens the watch itself, so the engine does not open a second one)', async () => {
    const { A, B, ended, shown } = await setup();
    const r = await A.svc.moveChatTo(B.svc.status().deviceId, CHAT);
    expect(r.ok).toBe(true);
    await W.until(() => ended.length === 1, 'A ended its own session', 20_000);
    await W.elapse(3_000, 500);
    expect(shown.length).toBe(0);
  }, 180_000);
});
