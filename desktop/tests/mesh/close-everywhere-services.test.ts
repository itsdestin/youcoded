// The close that travels, through the REAL services (two devices, in-memory relay): A runs a chat, B watches it. The person closes the chat on A -> B's tab closes the normal way;
// the person closes the tab on B -> A is told to end that open; a device that was OFF applies the mark when it is back. The app's own parts (sessions, the window) are stand-ins.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cc } from '../../src/main/mesh/store/fixtures';
import { AudienceFills } from '../../src/main/audience-fill';
import { RemoteChats, bindRemoteChats } from '../../src/main/mesh-remote-chats';
import { bindMeshHost, bindMeshWatcher } from '../../src/main/mesh/watch/app-bridge';
import { IPC } from '../../src/shared/backend-contract';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { bindMeshHost(null); bindMeshWatcher(null); bindRemoteChats(null); await W?.stopAll(); });

const SESSION = '5c9e2b71-8d3a-4f5b-a610-7c2d9e1f0a44';
const CHAT = `claude-code:${SESSION}`;
const APP_SESSION = 'app-desktop-7';   // WHY not the chat's own id: for a Claude Code chat the running device's session id is NOT the chat id (the cause of the live failure)
const OPEN = 'open-token-AAAA-0001';

async function setup() {
  W = serviceWorld(['A', 'B']);
  const A = await W.boot('A'); const B = await W.boot('B');
  await A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
  const dir = path.join(A.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${SESSION}.jsonl`), Buffer.concat([cc.user('close me', { sessionId: SESSION }), cc.block('c1', 'end_turn', 'text', { sessionId: SESSION })]));
  await A.svc.chatFeedPoke();
  let version = '';
  await W.until(async () => { const r = (await B.svc.chats()).find((x) => x.chatId === CHAT); version = r?.versions[0].version ?? ''; return !!r && r.hostDeviceName === 'A'; }, 'B lists the chat', 5_000);
  // the app on A: a live session with a known open; closeChat records what the service asked and ends the session only for the named open
  const asked: Array<{ chat: string; opens: readonly string[] }> = []; let live = true;
  bindMeshHost({
    sessionIdForChat: (c: string) => (c === CHAT && live ? APP_SESSION : null),
    chatIdForSession: (s: string) => (s === APP_SESSION ? CHAT : null),
    instanceOf: (s: string) => (s === APP_SESSION ? OPEN : null),
    open: async () => ({ ok: true, epoch: 'e', headSeq: 0, resume: 'events', before: [], page: null, after: [], facts: {} }),
    call: async () => ({ status: 'accepted' }),
    closeChat: async (chat: string, opens: readonly string[]) => { asked.push({ chat, opens }); if (live && opens.includes(OPEN)) live = false; },
  } as never);
  // the window on B: a real RemoteChats showing the watched chat
  const sent: Array<{ channel: string }> = [];
  const rc = new RemoteChats({ fills: new AudienceFills(), toWindow: (_w, channel) => { sent.push({ channel }); }, isLocalSession: () => false, defaultWindowId: () => 7, chatOfVersion: (v) => B.svc.chatOfVersion(v) });
  bindRemoteChats(rc);
  bindMeshWatcher({ show: async (p, o) => { const r = await rc.show(p, o); return r.ok ? { ok: true, sessionId: r.sessionId } : r; }, close: (id) => rc.close(id), closeChat: (c, i) => rc.closeChat(c, i) });
  return { A, B, version, asked, rc, sent, isLive: () => live };
}

describe('closing a chat travels through the real services', () => {
  it('the person closes the chat on A: B\'s tab, still connected and live, closes the normal way', async () => {
    const { A, B, version, rc, sent } = await setup();
    const proxy = B.svc.watchChat(A.svc.status().deviceId, version);
    const showing = rc.show(proxy, {}); await W.until(() => proxy.state === 'live', 'B is watching live', 10_000); const shown = await showing; expect(shown.ok).toBe(true);
    const tab = shown.ok ? shown.sessionId : '';
    expect(rc.owns(tab)).toBe(true);
    await A.svc.userClosedChat(CHAT, OPEN);                      // what closing on A writes (ipc/session.ts closeSession)
    await W.until(() => !rc.owns(tab), 'B\'s tab closes', 10_000);
    expect(sent.some((s) => s.channel === IPC.SESSION_DESTROYED)).toBe(true);
  }, 120_000);

  it('the person closes the tab on B: A is told to end that open (and only that open)', async () => {
    const { B, asked, isLive } = await setup();
    await B.svc.userClosedChat(CHAT, OPEN);
    await W.until(() => asked.some((a) => a.chat === CHAT && a.opens.includes(OPEN)), 'A hears the mark', 10_000);
    expect(isLive()).toBe(false);
  }, 120_000);

  it('a device that was OFF applies the mark when it is back', async () => {
    const { A, asked } = await setup();
    await W.stop('B');
    await A.svc.userClosedChat(CHAT, OPEN);
    asked.length = 0;
    await W.boot('B');
    await W.until(() => asked.some((a) => a.chat === CHAT && a.opens.includes(OPEN)), 'B acts on the mark it missed', 60_000);
  }, 180_000);

  it('a mark for an older open changes nothing on a newer one', async () => {
    const { A, B, version, rc, asked } = await setup();
    const proxy = B.svc.watchChat(A.svc.status().deviceId, version);
    const showing = rc.show(proxy, {}); await W.until(() => proxy.state === 'live', 'live', 10_000); const shown = await showing;
    await A.svc.userClosedChat(CHAT, 'open-token-OLD-0000');
    await W.until(() => asked.length > 0, 'the mark is seen', 10_000);
    expect(shown.ok && rc.owns(shown.sessionId)).toBe(true);
  }, 120_000);

  it('a watching tab that does not know the open can still close the chat: the running device is asked directly and ends its current open', async () => {
    const { A, B, version, rc, asked, isLive } = await setup();
    const proxy = B.svc.watchChat(A.svc.status().deviceId, version);
    const showing = rc.show(proxy, {}); await W.until(() => proxy.state === 'live', 'live', 10_000); const shown = await showing;
    const tab = shown.ok ? shown.sessionId : '';
    const r = await rc.call(tab, 'mesh:close-chat', {});
    expect(r).toMatchObject({ ok: true });
    expect(asked).toContainEqual({ chat: CHAT, opens: [OPEN] });
    expect(isLive()).toBe(false);
    void A;
  }, 120_000);

  it('a close mark is acted on once, however many control changes follow', async () => {
    const { A, B, asked } = await setup();
    await B.svc.userClosedChat(CHAT, OPEN);
    await W.until(() => asked.length >= 1, 'A hears the mark', 10_000);
    await W.elapse(5_000);
    const first = asked.filter((a) => a.opens.includes(OPEN)).length;   // (the app stand-in is shared, so each of the two services reports once)
    await B.svc.userClosedChat(CHAT, 'open-token-OTHER-0002');   // an unrelated later change of the same chat's control log
    await W.until(() => asked.some((a) => a.opens.includes('open-token-OTHER-0002')), 'the new mark is acted on', 10_000);
    expect(asked.filter((a) => a.opens.includes(OPEN)).length).toBe(first);
    void A;
  }, 120_000);
});
