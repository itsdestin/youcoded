// Watching a chat that runs on another device, through the REAL services: two devices (in-memory relay, virtual clock). Device A "runs" a session: the app's real
// SessionRecords, its real publish path (createPublish with the mesh leg) and its real session snapshot code (openSession); only the app's call handlers are a
// recording stand-in. Device B watches through the mesh proxy and sees the stream; typing is refused by name until the host's switch is on; a permission answer
// settles once. The channel table's peer door is tested separately in tests/mesh/peer-channels-parity.test.ts.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cc } from './support/store/fixtures';
import { createPublish } from '../../src/main/publish';
import { SessionRecords } from '../../src/main/session-record';
import { openSession } from '../../src/main/session-open';
import { bindMeshHost, notifyPublish } from '../../src/main/mesh/watch/app-bridge';
import type { PeerContext } from '../../src/main/mesh/watch';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { bindMeshHost(null); await W?.stopAll(); });

const SESSION = '4b8e2c71-9d3a-4f5b-a610-7c2d9e1f0a33';
const CHAT = `claude-code:${SESSION}`;
const APP_SESSION = 'app-session-1';
const SEND_ID = 'send-0123456789abcdef0123';
const PERM_ID = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';

/** What the app on A would do, minus the Electron parts. */
function appOnA() {
  const records = new SessionRecords();
  records.open(APP_SESSION);
  const publish = createPublish({ records, toWindows: () => undefined, toSockets: () => undefined, toMesh: (sid, seq, push) => notifyPublish(sid, seq, push) });
  const calls: Array<{ peer: PeerContext; channel: string; payload: unknown }> = [];
  bindMeshHost({
    sessionIdForChat: (c) => (c === CHAT ? APP_SESSION : null),
    chatIdForSession: (s) => (s === APP_SESSION ? CHAT : null),
    open: (sid) => openSession({ records, knows: () => true, page: async () => ({ events: [], hasMore: false, cursor: null } as never), native: () => null }, { sessionId: sid }, { remote: true }),
    call: async (peer, channel, payload) => { calls.push({ peer, channel, payload }); return { status: 'accepted', requestId: 'r1' }; },
  });
  return { records, publish, calls };
}

async function setup() {
  W = serviceWorld(['A', 'B']);
  const A = await W.boot('A'); const B = await W.boot('B');
  await A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
  const app = appOnA();
  // the chat file makes A the chat's host (the feed writes the claim on first ingest)
  const dir = path.join(A.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${SESSION}.jsonl`), Buffer.concat([cc.user('watch me', { sessionId: SESSION }), cc.block('w1', 'end_turn', 'text', { sessionId: SESSION })]));
  await A.svc.chatFeedPoke();
  let version = '';
  await W.until(async () => { const r = (await B.svc.chats()).find((x) => x.chatId === CHAT); version = r?.versions[0].version ?? ''; return !!r && r.hostDeviceName === 'A'; }, 'B lists the chat with A as host', 5_000);
  return { A, B, app, version };
}
const pushes = (p: { subscribe(l: { onPush?(x: { type: string; payload: unknown }): void }): () => void }): Array<{ type: string; payload: unknown }> => { const got: Array<{ type: string; payload: unknown }> = []; p.subscribe({ onPush: (x) => got.push(x) }); return got; };

describe('watching a chat that runs on another device', () => {
  // The relay drops a silent (frozen, sleeping) computer only when somebody asks, so a waiting view has to ask.
  it('while B waits on a computer that does not answer, B keeps asking who is on', async () => {
    const { A, B, version } = await setup();
    const host = A.svc.status().deviceId;
    await A.svc.stop(); // still listed by the in-memory relay, and answering nothing
    const asked = vi.spyOn(B.svc, 'devicesOnline');
    B.svc.watchChat(host, version);
    await W.until(() => asked.mock.calls.length >= 3, 'B asks again and again', 120_000);
  }, 120_000);

  // A computer waking from sleep, or a phone coming back: its connection is new, and what was sent meanwhile is gone.
  it('B\'s connection goes and comes back: B\'s live view asks A again by itself, with no new line to show a gap', async () => {
    const { A, B, app, version } = await setup();
    const proxy = B.svc.watchChat(A.svc.status().deviceId, version);
    await W.until(() => proxy.state === 'live', 'the proxy is live', 10_000);
    let fills = 0; proxy.subscribe({ onOpen: () => fills++ });
    B.carrier.setOnline(false);
    app.publish(APP_SESSION, 'transcript:event', { type: 'assistant-text', seq: 1, text: 'said while B was away' });
    B.carrier.setOnline(true);
    await W.until(() => fills > 0, 'B is filled again', 20_000);
    expect(proxy.state).toBe('live');
  }, 120_000);

  it('B is filled from A and then receives the reply stream, in order', async () => {
    const { A, B, app, version } = await setup();
    const proxy = B.svc.watchChat(A.svc.status().deviceId, version);
    const got = pushes(proxy);
    await W.until(() => proxy.state === 'live', 'the proxy is live', 10_000);
    for (let i = 1; i <= 5; i++) app.publish(APP_SESSION, 'transcript:event', { type: 'assistant-text', seq: i, text: `streamed ${i}` });
    await W.until(() => got.length >= 5, 'five pushes reach B', 5_000);
    expect(got.map((g) => (g.payload as { seq: number }).seq)).toEqual([1, 2, 3, 4, 5]);
    expect(got.every((g) => g.type === 'transcript:event')).toBe(true);
  }, 120_000);

  it('typing from B needs no setting anywhere and reaches A\'s session; no settings file is created', async () => {
    const { A, B, app, version } = await setup();
    const proxy = B.svc.watchChat(A.svc.status().deviceId, version);
    await W.until(() => proxy.state === 'live', 'the proxy is live', 10_000);
    const sent = await proxy.sendText('hello from B', SEND_ID);
    expect(sent.state).toBe('sent');
    expect(app.calls.map((c) => [c.channel, c.payload])).toEqual([['session:claude-control', { sessionId: APP_SESSION, request: { kind: 'send-text', text: 'hello from B', sendId: SEND_ID } }]]);
    expect(app.calls[0].peer).toMatchObject({ peer: true, name: 'B' });
    expect(app.calls[0].peer.audienceId).toBeLessThan(-100_000_000);   // the peers' own range
    expect(fs.existsSync(path.join(A.dir, 'mesh', 'mesh-settings.json'))).toBe(false);   // there is no typing switch, so nothing is saved for one
  }, 120_000);

  it('a permission answer from B reaches A\'s session as the app\'s own answer (allow, deny or always allow), and the first answer settles it', async () => {
    const { A, B, app, version } = await setup();
    const proxy = B.svc.watchChat(A.svc.status().deviceId, version);
    await W.until(() => proxy.state === 'live', 'the proxy is live', 10_000);
    const always = { decision: { behavior: 'allow' }, updatedPermissions: [{ type: 'native-always-allow' }], grantScope: 'folder' };
    const first = await proxy.answerPermission(PERM_ID, always);
    expect(first.state).toBe('sent');
    expect(app.calls[0]).toMatchObject({ channel: 'permission:respond', payload: { requestId: PERM_ID, decision: always } });
    const second = await proxy.answerPermission(PERM_ID, { decision: { behavior: 'deny' } });
    expect(second).toMatchObject({ state: 'not-sent', reason: 'settled' });
    expect(app.calls.length).toBe(1);
    void A;
  }, 120_000);

  it('a device that is not the host cannot be asked: B watching a chat A does not host is told "not hosted"', async () => {
    const { A, B, version } = await setup();
    bindMeshHost({ sessionIdForChat: () => null, chatIdForSession: () => null, open: async () => ({ ok: false }), call: async () => null }); // A's app no longer runs it
    const proxy = B.svc.watchChat(A.svc.status().deviceId, version);
    await W.until(() => proxy.state === 'not-hosted', 'told not hosted', 10_000);
  }, 120_000);

  it('a removed watcher is dropped and gets nothing more', async () => {
    const { A, B, app, version } = await setup();
    const proxy = B.svc.watchChat(A.svc.status().deviceId, version);
    const got = pushes(proxy);
    await W.until(() => proxy.state === 'live', 'the proxy is live', 10_000);
    await A.svc.removeDevice(B.svc.status().deviceId);
    const before = got.length;
    app.publish(APP_SESSION, 'transcript:event', { type: 'assistant-text', seq: 99, text: 'after the removal' });
    await W.elapse(3_000, 500);
    expect(got.length).toBe(before);
  }, 120_000);
});
