// Phase 3, the watcher side from the proxy to a WINDOW (mesh-remote-chats.ts + the session channels). Two REAL services (in-memory relay, virtual clock). Device A runs a session
// with the app's real records / publish path / session snapshot; device B has a window stand-in: a recorder behind the app's own channel-table handlers (session:open,
// session:claude-control, permission:respond) and its own audience hold (AudienceFills). Proves: the window gets the open answer first and then every push, in order, none lost
// or doubled; typed text reaches A when typing is allowed and is refused by name (text kept) when not; a permission answer settles; a host going offline reaches the window as data
// and typed text is reported not-sent with keepText.
import { startRecordsBridge, type RecordsMesh } from '../../src/main/mesh-records-bridge';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cc } from './support/store/fixtures';
import { createPublish } from '../../src/main/publish';
import { SessionRecords } from '../../src/main/session-record';
import { openSession } from '../../src/main/session-open';
import { AudienceFills } from '../../src/main/audience-fill';
import { bindMeshHost, notifyPublish } from '../../src/main/mesh/watch/app-bridge';
import type { PeerContext } from '../../src/main/mesh/watch';
import { RemoteChats, bindRemoteChats, type WatchStateEvent } from '../../src/main/mesh-remote-chats';
import { bindSessionOps, sessionChannels } from '../../src/main/ipc/session';
import { permissionsChannels } from '../../src/main/ipc/permissions';
import { IPC } from '../../src/shared/backend-contract';
import type { OpenReply } from '../../src/shared/session-open-types';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { bindMeshHost(null); bindRemoteChats(null); bindSessionOps(null); await W?.stopAll(); });

const SESSION = '4b8e2c71-9d3a-4f5b-a610-7c2d9e1f0a33';
const CHAT = `claude-code:${SESSION}`;
const APP_SESSION = 'app-session-1';
const PERM_ID = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const WINDOW = 7;

function appOnA() {
  const records = new SessionRecords();
  records.open(APP_SESSION);
  const publish = createPublish({ records, toWindows: () => undefined, toSockets: () => undefined, toMesh: (sid, seq, push) => notifyPublish(sid, seq, push) });
  const calls: Array<{ peer: PeerContext; channel: string; payload: unknown }> = [];
  bindMeshHost({
    sessionIdForChat: (c) => (c === CHAT ? APP_SESSION : null),
    chatIdForSession: (s) => (s === APP_SESSION ? CHAT : null),
    open: (sid) => openSession({ records, knows: () => true, page: async () => ({ events: [], hasMore: false, cursor: null } as never), native: () => null }, { sessionId: sid }, { remote: true }),
    call: async (peer, channel, payload) => { calls.push({ peer, channel, payload }); return channel === 'permission:respond' ? true : { status: 'accepted', requestId: 'r1' }; },
  });
  return { records, publish, calls };
}

/** B's window: what the app's windows layer does, minus Electron. */
let versionChat: (version: string) => string | null = () => null;
function windowOnB() {
  const fills = new AudienceFills();
  const sent: Array<{ windowId: number; channel: string; args: unknown[] }> = [];
  const rc = new RemoteChats({ fills, toWindow: (windowId, channel, args) => { sent.push({ windowId, channel, args }); }, isLocalSession: () => false, defaultWindowId: () => WINDOW, chatOfVersion: (v) => versionChat(v) });
  bindRemoteChats(rc); bindSessionOps({} as never);   // the watched branch never reads the bound ops
  const handler = (name: string) => (sessionChannels.find((d) => d.name === name) ?? permissionsChannels.find((d) => d.name === name))!.handler as (p: unknown, ctx: unknown) => Promise<any>;
  const after: Array<() => void> = [];
  const ctx = { door: 'desktop', windowId: WINDOW, runtime: { fills }, afterReply: (cb: () => void) => { after.push(cb); } };
  const open = async (): Promise<OpenReply> => handler(IPC.SESSION_OPEN)({ sessionId: APP_SESSION }, ctx);
  const states = (): WatchStateEvent[] => sent.filter((s) => s.channel === IPC.SESSION_WATCH_STATE).map((s) => s.args[0] as WatchStateEvent);
  const pushesOf = (type: string) => sent.filter((s) => s.channel === type).map((s) => s.args[0] as { seq: number });
  return { fills, sent, rc, handler, ctx, after, open, states, pushesOf, releaseAnswers: () => { for (const cb of after.splice(0)) cb(); } };
}

async function setup() {
  W = serviceWorld(['A', 'B']);
  const A = await W.boot('A'); const B = await W.boot('B');
  await A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
  const app = appOnA(); const win = windowOnB();
  const dir = path.join(A.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${SESSION}.jsonl`), Buffer.concat([cc.user('watch me', { sessionId: SESSION }), cc.block('w1', 'end_turn', 'text', { sessionId: SESSION })]));
  await A.svc.chatFeedPoke();
  let version = '';
  await W.until(async () => { const r = (await B.svc.chats()).find((x) => x.chatId === CHAT); version = r?.versions[0].version ?? ''; return !!r && r.hostDeviceName === 'A'; }, 'B lists the chat with A as host', 5_000);
  const proxy = B.svc.watchChat(A.svc.status().deviceId, version);
  const shown = await win.rc.show(proxy, { windowId: WINDOW });
  return { A, B, app, win, version, proxy, shown };
}
const ev = (i: number) => ({ type: 'assistant-text', seq: i, text: `streamed ${i}`, sessionId: APP_SESSION });

describe('a window showing a chat that runs on another device', () => {
  it('takes a new name the running device gives the chat (reported live: the names did not sync)', async () => {
    const { A, B, win } = await setup();
    versionChat = (v) => B.svc.chatOfVersion(v);
    const bridge = startRecordsBridge(B.svc as unknown as RecordsMesh, { personalRoot: () => null, store: () => null, localChanges: () => () => undefined, shown: (chat, title) => win.rc.renameWatchesOf(chat, title) });
    try {
      await A.svc.renameChat(CHAT, 'Seed order');
      await W.until(() => win.sent.some((s) => s.channel === IPC.SESSION_RENAMED), 'the watching window is told', 20_000);
      expect(win.sent.filter((s) => s.channel === IPC.SESSION_RENAMED).map((s) => s.args)).toEqual([[APP_SESSION, 'Seed order']]);
    } finally { bridge.stop(); }
  }, 120_000);
  it('is announced as an ordinary session, gets the open answer FIRST and then every push in order, none lost or doubled', async () => {
    // `show` waits for the host's first fill, which needs the virtual clock to move: run it alongside the world's own stepping
    W = serviceWorld(['A', 'B']);
    const A = await W.boot('A'); const B = await W.boot('B');
    await A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
    const app = appOnA(); const win = windowOnB();
    const dir = path.join(A.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${SESSION}.jsonl`), Buffer.concat([cc.user('watch me', { sessionId: SESSION }), cc.block('w1', 'end_turn', 'text', { sessionId: SESSION })]));
    await A.svc.chatFeedPoke();
    let version = '';
    await W.until(async () => { const r = (await B.svc.chats()).find((x) => x.chatId === CHAT); version = r?.versions[0].version ?? ''; return !!r; }, 'B lists the chat', 5_000);
    const showing = win.rc.show(B.svc.watchChat(A.svc.status().deviceId, version), { windowId: WINDOW });
    let result: Awaited<typeof showing> | null = null; void showing.then((r) => { result = r; });
    await W.until(() => result !== null, 'the chat is shown', 10_000);
    expect(result).toMatchObject({ ok: true, sessionId: APP_SESSION });
    const created = win.sent.find((s) => s.channel === IPC.SESSION_CREATED)!;
    expect(created.windowId).toBe(WINDOW);
    expect((created.args[0] as { id: string }).id).toBe(APP_SESSION);

    // the window asks to open it (the app's own session:open handler); pushes that happen while the answer is on its way are HELD
    const reply = await win.open();
    expect(reply).toMatchObject({ ok: true, hostSessionId: APP_SESSION, resume: 'page' });
    for (let i = 1; i <= 3; i++) app.publish(APP_SESSION, 'transcript:event', ev(i));
    await W.until(() => win.fills.pending() >= 3, 'three pushes held for the window', 5_000);
    expect(win.pushesOf('transcript:event')).toEqual([]);           // nothing before the answer is out
    win.releaseAnswers();
    expect(win.pushesOf('transcript:event').map((p) => p.seq)).toEqual([1, 2, 3]);
    for (let i = 4; i <= 5; i++) app.publish(APP_SESSION, 'transcript:event', ev(i));
    await W.until(() => win.pushesOf('transcript:event').length >= 5, 'later pushes arrive directly', 5_000);
    expect(win.pushesOf('transcript:event').map((p) => p.seq)).toEqual([1, 2, 3, 4, 5]);

    // a second open (another look at the chat) carries everything since the fill, so a reset fill loses nothing
    const again = await win.open() as Extract<OpenReply, { ok: true }>;
    const replayed = again.after.filter((p) => p.type === 'transcript:event' && (p.payload as { type?: string }).type === 'assistant-text').map((p) => (p.payload as { seq: number }).seq);
    expect(replayed).toEqual([1, 2, 3, 4, 5]);
    expect(win.states().at(-1)).toMatchObject({ sessionId: APP_SESSION, state: 'live' });
    void B;
  }, 120_000);

  it('typed text needs no setting and reaches A; a /clear is carried out by A, and with no new conversation to follow it is reported as unconfirmed, not as done', async () => {
    const { app, win, shown } = await setup();
    expect(shown.ok).toBe(true);
    const control = win.handler(IPC.SESSION_CLAUDE_CONTROL);
    const sent = await control({ sessionId: APP_SESSION, request: { kind: 'send-text', text: 'hello from B', sendId: 'send-0123456789abcdef0123' } }, win.ctx);
    expect(sent).toMatchObject({ status: 'accepted' });
    expect(app.calls.map((c) => c.channel)).toEqual(['session:claude-control']);
    expect(await control({ sessionId: APP_SESSION, request: { kind: 'command', command: 'clear' } }, win.ctx)).toMatchObject({ status: 'unknown' });
  }, 120_000);

  it('a permission answer from the window settles at A (allow, deny or always allow, exactly as a local window sends it; a shape that is not the app’s own is refused)', async () => {
    const { app, win, shown } = await setup();
    expect(shown.ok).toBe(true);
    app.publish(APP_SESSION, 'hook:event', { type: 'PermissionRequest', payload: { _requestId: PERM_ID, tool_name: 'Bash' }, sessionId: APP_SESSION });
    await W.until(() => win.rc.hasAsk(PERM_ID), 'B knows the ask is waiting', 5_000);
    const respond = win.handler(IPC.PERMISSION_RESPOND);
    expect(await respond({ requestId: PERM_ID, decision: { decision: { behavior: 'allow' }, skipPermissions: true } }, win.ctx)).toBe(false);   // not one of the app's own answer shapes
    expect(app.calls.length).toBe(0);
    const always = { decision: { behavior: 'allow' }, updatedPermissions: [{ type: 'native-always-allow' }], grantScope: 'folder' };
    expect(await respond({ requestId: PERM_ID, decision: always }, win.ctx)).toBe(true);
    expect(app.calls[0]).toMatchObject({ channel: 'permission:respond', payload: { requestId: PERM_ID, decision: always } });
  }, 120_000);

  it('the host going offline reaches the window as data, and typed text is reported not-sent with the text kept', async () => {
    const { win, shown } = await setup();
    expect(shown.ok).toBe(true);
    await W.stop('A');
    await W.elapse(15_000, 1_000);
    expect(win.states().at(-1)).toMatchObject({ sessionId: APP_SESSION, state: 'host-offline' });
    const r = await win.handler(IPC.SESSION_CLAUDE_CONTROL)({ sessionId: APP_SESSION, request: { kind: 'send-text', text: 'anyone?', sendId: 'send-0123456789abcdef0123' } }, win.ctx);
    expect(r).toMatchObject({ status: 'rejected', notSent: { reason: 'host-offline', keepText: true } });
  }, 120_000);

  it('a chat the host does not serve is refused by name and nothing is announced', async () => {
    W = serviceWorld(['A', 'B']);
    const A = await W.boot('A'); const B = await W.boot('B');
    await A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
    const win = windowOnB();
    bindMeshHost({ sessionIdForChat: () => null, chatIdForSession: () => null, open: async () => ({ ok: false }), call: async () => null });
    const showing = win.rc.show(B.svc.watchChat(A.svc.status().deviceId, 'ab'.repeat(16)), { windowId: WINDOW });
    let result: Awaited<typeof showing> | null = null; void showing.then((r) => { result = r; });
    await W.until(() => result !== null, 'answered', 10_000);
    expect(result).toEqual({ ok: false, reason: 'not-hosted' });
    expect(win.sent).toEqual([]);
  }, 120_000);
});
