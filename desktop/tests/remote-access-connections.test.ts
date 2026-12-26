// The remote-access server (src/main/remote-server.ts) from a phone's side of the socket: what it is
// served, how it pairs and signs in, how guessing is limited, what it is sent once its page is listening,
// and how dead connections are noticed. Driven through fake sockets and the REAL server code.
// WHY not in remote-access-server.test.ts: that file mocks http, remote-config and the conversation
// store for everything; these cases use the real ones.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import { mkdtempSync, rmSync, promises as fsp } from 'node:fs';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import { authOkMessage, choosePhonePageSource } from '../src/main/remote-server';
import { FakeSocket, addPhone, flushServers, handshake, newServer, settleTick } from './helpers/remote-rig';

vi.mock('ws', async () => {
  const { EventEmitter: EE } = await import('events');
  class MockWebSocketServer extends EE { clients = new Set(); close = vi.fn((cb?: () => void) => cb?.()); constructor(_o?: unknown) { super(); } }
  const MockWebSocket: { (): void; OPEN: number } = Object.assign(vi.fn(), { OPEN: 1 });
  return { WebSocketServer: MockWebSocketServer, WebSocket: MockWebSocket };
});

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'remote-conn-'));
  // The device store's path is injectable so no test can write the running app's paired devices.
  vi.doMock('../src/main/remote-paths', async () => {
    const actual = await vi.importActual<typeof import('../src/main/remote-paths')>('../src/main/remote-paths');
    return { ...actual, remoteDeviceStorePath: () => join(dir, '.remote-devices.json') };
  });
});
afterEach(async () => {
  vi.useRealTimers();
  await flushServers();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  vi.resetModules(); vi.doUnmock('../src/main/remote-paths'); vi.restoreAllMocks();
});

const PW = { password: 'correct-horse' };
/** Send one request as a signed-in phone and return its answer. */
async function ask(ws: FakeSocket, msg: { type: string; id: string; payload?: unknown }) {
  ws.emit('message', JSON.stringify(msg));
  await vi.waitFor(() => expect(ws.frames.some((f) => f.id === msg.id)).toBe(true));
  return ws.frames.find((f) => f.id === msg.id).payload;
}
const attemptWrong = async (server: any, address: string) => { (await handshake(server, { password: 'wrong' }, address)).emit('close'); };
const clientOf = (server: any, ws: unknown) => [...server.clients].find((c: any) => c.ws === ws) as any;

describe('the page and the handshake a phone is served', () => {
  it('a dev window serves live code, the installed app its built copy, and a missing build never serves nothing', () => {
    // Destin 2026-09-11: an old built copy left on disk hid a whole day of phone-side fixes.
    expect([[true, true], [false, true], [true, false]].map(([serveBuiltPage, hasBuild]) => choosePhonePageSource({ serveBuiltPage, hasBuild })))
      .toEqual(['built', 'dev-server', 'dev-server']);
  });

  it.each([true, false])('ChatGPT account visibility follows the host and its kill switch (local=%s)', (local) => {
    vi.stubEnv('YOUCODED_CHATGPT', '1');
    expect(authOkMessage({ deviceId: 'phone' }, { local }).capabilities).toMatchObject({ chatgptAccount: true, openExternal: local });
    vi.stubEnv('YOUCODED_CHATGPT', '0');
    expect(authOkMessage({ deviceId: 'phone' }, { local }).capabilities).toMatchObject({ chatgptAccount: false });
    vi.unstubAllEnvs();
  });
});

describe('a phone pairs and signs in', () => {
  it('pairs with the password, then comes back with its saved key; one row per browser; a newer connection replaces the older', async () => {
    const { server } = await newServer();
    const first = await handshake(server, { ...PW, deviceName: 'My phone' });
    const { deviceId, secret } = first.last();
    expect(first.last()).toMatchObject({ type: 'auth:ok', platform: 'desktop', sessionNaming: true, pipelined: true, protocolVersion: expect.any(Number) });
    expect(secret).toBeTruthy();
    // A screen watching a computer cannot open its folders or tear a window out; it may drive the engine.
    expect(first.last().capabilities).toMatchObject({ nativeWindows: false, openInOs: false, nativeSessions: true });

    const other = await handshake(server, { ...PW, deviceName: 'Tablet' });
    const again = await handshake(server, { deviceId, secret });
    expect(again.last()).toMatchObject({ type: 'auth:ok', deviceId, capabilities: expect.anything() });
    expect(again.last().secret).toBeUndefined();               // the key is issued at pairing and never again
    const { CLOSE_REPLACED } = await import('../src/shared/remote-close-codes');
    expect(first.closed).toEqual({ code: CLOSE_REPLACED, reason: 'Replaced' }); // else a dead connection is "online" for 60-80 s
    expect(other.closed).toBeNull();
    expect(server.clients.size).toBe(2);

    // Signing in with the password again from the same browser keeps its one row (and issues a fresh key)...
    const same = await handshake(server, { ...PW, deviceName: 'My phone', previousDeviceId: deviceId });
    expect(same.last()).toMatchObject({ type: 'auth:ok', deviceId });
    expect(same.last().secret).toBeTruthy();
    expect(server.devices.list()).toHaveLength(2);
    // ...but an unpaired device never comes back by naming itself.
    server.devices.revoke(deviceId);
    const fresh = await handshake(server, { ...PW, deviceName: 'My phone', previousDeviceId: deviceId });
    expect(fresh.last().type).toBe('auth:ok');
    expect(fresh.last().deviceId).not.toBe(deviceId);
  });

  it('every refusal says why, with its own close code, and only real wrong guesses count against the phone', async () => {
    const { server } = await newServer();
    const paired = (await handshake(server, { ...PW, deviceName: 'My phone' })).last();

    const wrong = await handshake(server, { password: 'wrong' });
    expect(wrong.last()).toEqual({ type: 'auth:failed', reason: 'invalid-credentials' });
    expect(wrong.closed?.code).toBe(4001);
    // A private-network address is not a password (it once was): none, empty or wrong all fail.
    for (const auth of [{ deviceName: 'Intruder' }, { password: '', deviceName: 'Intruder' }]) {
      const ws = await handshake(server, auth, '100.101.102.103');
      expect(ws.frames.some((f) => f.type === 'auth:ok')).toBe(false);
      expect(ws.last().type).toBe('auth:failed');
    }

    // The saved key of a retired credential (upgrade day) or an unknown device is "retired", not a guess.
    const legacy = await handshake(server, { deviceId: 'a-legacy-opaque-token' });
    expect(legacy.last()).toEqual({ type: 'auth:failed', reason: 'unknown' });
    expect(legacy.closed?.code).toBe(4004);

    // Unused for 90 days: signed out with its own code, and it can come back as a new row with the password.
    server.devices.devices.get(paired.deviceId).lastUsedAt = Date.now() - 91 * 24 * 60 * 60 * 1000;
    const expired = await handshake(server, { deviceId: paired.deviceId, secret: paired.secret });
    expect(expired.last()).toEqual({ type: 'auth:failed', reason: 'expired' });
    expect(expired.closed?.code).toBe(4006);
    const back = await handshake(server, { ...PW, deviceName: 'My phone', previousDeviceId: paired.deviceId });
    expect(back.last().type).toBe('auth:ok');
    expect(back.last().deviceId).not.toBe(paired.deviceId);

    // Unpaired: terminal close code, so the phone stops retrying.
    server.devices.revoke(back.last().deviceId);
    const gone = await handshake(server, { deviceId: back.last().deviceId, secret: back.last().secret });
    expect(gone.last()).toEqual({ type: 'auth:failed', reason: 'revoked' });
    expect(gone.closed).toEqual({ code: 4003, reason: expect.any(String) });
    // Each refusal is told its own reason (not whole sentences pinned): revoked, expired and retired all differ.
    const reasons = [gone, expired, legacy].map((w) => w.closed!.reason);
    expect(new Set(reasons).size).toBe(3);
    expect(reasons.every((r) => r.length > 0)).toBe(true);
  });

  it('a fill that never completed asks a modern page to refill that one conversation, and hangs up on an older one', async () => {
    const { server } = await newServer();
    const modern = await handshake(server, { ...PW, deviceName: 'New page', refillPush: true });
    const older = await handshake(server, { ...PW, deviceName: 'Old page' });
    clientOf(server, modern).audienceId = -11;
    clientOf(server, older).audienceId = -12;
    server.dropAudience(-11, 's1');
    server.dropAudience(-12, 's1');
    expect(modern.closed).toBeNull();
    expect(modern.last()).toEqual({ type: 'session:refill', payload: { sessionId: 's1' } });
    expect(older.closed).toMatchObject({ code: 4010 });
  });

  it('requests sent right behind the sign-in are answered after it, dropped if it is refused, and may ride in the opening request', async () => {
    const { server } = await newServer();
    const open = () => { const ws = new FakeSocket(); server.handleConnection(ws, { socket: { remoteAddress: '127.0.0.1' } }); return ws; };
    const ping = { type: 'remote:ping', id: 'anon:1:1' };

    const ok = open();
    ok.emit('message', JSON.stringify({ type: 'auth', ...PW, deviceName: 'Phone' }));
    ok.emit('message', JSON.stringify(ping));
    await vi.waitFor(() => expect(ok.types()).toEqual(['auth:ok', 'remote:ping:response']));

    const refused = open();
    refused.emit('message', JSON.stringify({ type: 'auth', password: 'wrong' }));
    refused.emit('message', JSON.stringify(ping));
    await vi.waitFor(() => expect(refused.closed).not.toBeNull());
    // settle: nothing more is sent after the refusal
    await settleTick();
    expect(refused.types()).toEqual(['auth:failed']);

    // The same, carried in the socket's subprotocol names (a reopening phone saves a round trip).
    const { firstFrameProtocols, TOOK_FRAMES_PROTOCOL, PLAIN_PROTOCOL } = await import('../src/shared/first-frames');
    const paired = (await handshake(server, { ...PW, deviceName: 'P2' })).last();
    const req = { socket: { remoteAddress: '127.0.0.1' } };
    const offered = firstFrameProtocols([JSON.stringify({ type: 'auth', deviceId: paired.deviceId, secret: paired.secret }), JSON.stringify(ping)])!;
    expect(server.pickProtocol(new Set(offered), req)).toBe(TOOK_FRAMES_PROTOCOL);
    const carried = new FakeSocket();
    server.handleConnection(carried, req);                      // the page itself sends nothing
    await vi.waitFor(() => expect(carried.types()).toEqual(['auth:ok', 'remote:ping:response']));
    expect(server.pickProtocol(new Set([PLAIN_PROTOCOL, TOOK_FRAMES_PROTOCOL, 'yc-frames.not-base64!']), {})).toBe(PLAIN_PROTOCOL);
    expect(server.pickProtocol(new Set(), {})).toBe(false);
  });

  it('an ordinary sign-in is prompt; a burst of failures slows new connections; the slowdown ends with the failure window', async () => {
    const { server } = await newServer();
    // The first sign-in on a fresh host must not be delayed at all.
    const signIn = async (auth: Record<string, unknown>, address: string, waitMs: number) => {
      const ws = new FakeSocket();
      server.handleConnection(ws, { socket: { remoteAddress: address } });
      ws.emit('message', JSON.stringify({ type: 'auth', ...auth }));
      await vi.advanceTimersByTimeAsync(waitMs);
      await settleTick(); await settleTick();
      ws.emit('close');
      return ws;
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    expect((await signIn({ ...PW, deviceName: 'P' }, '100.64.9.200', 100)).types()).toEqual(['auth:ok']);
    vi.useRealTimers();
    // 25 wrong guesses across addresses (one address would lock itself out first) make the host slow new connections.
    for (let i = 0; i < 25; i++) await attemptWrong(server, `100.64.9.${i}`);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const slowed = await signIn({ ...PW, deviceName: 'P2' }, '100.64.9.201', 100);
    expect(slowed.frames).toEqual([]);                           // still waiting: slowed, not refused
    await vi.advanceTimersByTimeAsync(2_500); await settleTick();
    expect(slowed.types()).toEqual(['auth:ok']);                 // answered after the delay, not refused
    // A success clears the count; build it again, then let the 60 s window pass.
    vi.useRealTimers();
    for (let i = 0; i < 25; i++) await attemptWrong(server, `100.64.9.${i + 30}`);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    await vi.advanceTimersByTimeAsync(61_000);
    expect((await signIn({ ...PW, deviceName: 'P3' }, '100.64.9.202', 100)).types()).toEqual(['auth:ok']);
  });

  it('a request arriving during the sign-in slowdown waits for the sign-in instead of being read as a second one', async () => {
    const { server } = await newServer();
    server.shouldSlowConnection = () => true;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const ws = new FakeSocket();
    server.handleConnection(ws, { socket: { remoteAddress: '127.0.0.1' } });
    ws.emit('message', JSON.stringify({ type: 'auth', ...PW, deviceName: 'Phone' }));
    ws.emit('message', JSON.stringify({ type: 'remote:ping', id: 'anon:1:1' }));
    await vi.advanceTimersByTimeAsync(2_500);
    expect(ws.closed).toBeNull();
    await vi.waitFor(() => expect(ws.types()).toEqual(['auth:ok', 'remote:ping:response']));
  });

  it('a request handler that throws is answered at once with the real reason, once, and a push stays quiet', async () => {
    const { server } = await newServer();
    const ws = await handshake(server, { ...PW, deviceName: 'Phone' });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    server.handleMessage = async () => { throw new Error('disk is read-only'); };
    ws.emit('message', JSON.stringify({ type: 'session:destroy', id: 'phone:1:1', payload: {} }));
    await vi.waitFor(() => expect(ws.last()).toMatchObject({ type: 'session:destroy:response', id: 'phone:1:1', payload: { ok: false, error: 'disk is read-only', tableHandlerFailed: true } }));

    const before = ws.frames.length;
    ws.emit('message', JSON.stringify({ type: 'pty:input', payload: {} })); // no id: nothing awaits an answer
    server.handleMessage = async (client: unknown) => { server.respond(client, 'session:destroy', 'phone:1:2', { ok: true }); throw new Error('late failure'); };
    ws.emit('message', JSON.stringify({ type: 'session:destroy', id: 'phone:1:2', payload: {} }));
    await vi.waitFor(() => expect(ws.frames.some((f) => f.id === 'phone:1:2')).toBe(true));
    // settle: no second answer to either
    await settleTick();
    expect(ws.frames.slice(before).map((f) => f.id)).toEqual(['phone:1:2']);
    expect(ws.last().payload).toEqual({ ok: true });
    const { failedMessageAnswer } = await import('../src/main/remote-failed-answer');
    expect(failedMessageAnswer('not json', new Error('x'))).toBeNull();
  });

  // A malformed frame from a not-yet-signed-in peer makes the socket emit 'error'; unhandled, that crashes the app.
  it('a socket error before sign-in does not throw', async () => {
    const { server } = await newServer();
    const ws = new FakeSocket();
    server.handleConnection(ws, { socket: { remoteAddress: '127.0.0.1' } });
    expect(() => ws.emit('error', new Error('Max payload size exceeded'))).not.toThrow();
  });

  // WHY: a phone that hangs up while its password is being checked must not leave a paired-device row or a ghost client.
  it('a phone that hangs up during the password check is not paired or added', async () => {
    let finish!: (ok: boolean) => void;
    const { server } = await newServer({ config: { verifyPassword: () => new Promise<boolean>((r) => { finish = r; }) } });
    const ws = new FakeSocket();
    server.handleConnection(ws, { socket: { remoteAddress: '127.0.0.1' } });
    ws.emit('message', JSON.stringify({ type: 'auth', ...PW }));
    await settleTick();
    ws.readyState = 3; ws.emit('close');
    finish(true);
    await settleTick();
    expect(server.clients.size).toBe(0);
    expect(server.devices.list()).toHaveLength(0);
    expect(ws.frames).toEqual([]);
  });
});

describe('guessing and flooding are limited', () => {
  const attempt = async (server: any, auth: Record<string, unknown>, address?: string) => {
    const ws = await handshake(server, auth, address);
    ws.emit('close');                                           // a refused socket goes away and frees its pre-auth slot
    return ws;
  };
  const bare = (passwordHash: string | null) => newServer({ config: { passwordHash } });

  it('10 wrong passwords lock password sign-in (even the right one) but not a saved key or another address', async () => {
    const { server, config } = await newServer();
    const paired = (await attempt(server, { ...PW, deviceName: 'My phone' })).last();
    for (let i = 0; i < 10; i++) expect((await attempt(server, { password: `wrong-${i}` })).last().reason).toBe('invalid-credentials');
    const verifySpy = vi.spyOn(config, 'verifyPassword');
    const locked = await attempt(server, PW);
    expect(locked.last()).toMatchObject({ type: 'auth:failed', reason: 'too-many-attempts' });
    expect(verifySpy).not.toHaveBeenCalled();                   // the locked attempt never reaches the expensive check
    expect((await attempt(server, { deviceId: paired.deviceId, secret: paired.secret })).last().type).toBe('auth:ok');
    expect((await attempt(server, { ...PW, deviceName: 'Tablet' }, '100.64.7.7')).last().type).toBe('auth:ok');
  });

  it('a connection gets one attempt; sockets that never sign in are capped overall and per address', async () => {
    const { server } = await bare(null);
    const ws = new FakeSocket();
    server.handleConnection(ws, { socket: { remoteAddress: '100.64.0.9' } });
    for (let i = 0; i < 6; i++) ws.emit('message', JSON.stringify({ type: 'auth', password: 'guess' }));
    await vi.waitFor(() => expect(ws.closes).toHaveLength(1));
    expect(ws.listenerCount('message')).toBe(0);                // deaf to the five that followed

    const held = await bare('x');
    const open = (address: string) => { const s = new FakeSocket(); held.server.handleConnection(s, { socket: { remoteAddress: address } }); return s; };
    const sockets = Array.from({ length: 64 }, (_, i) => open(`100.64.1.${i + 1}`)); // distinct addresses: one address is capped lower
    expect(sockets.every((s) => s.closes.length === 0)).toBe(true);
    expect(open('127.0.0.1').closes.map((c) => c.code)).toEqual([4009]);
    sockets[0].emit('close');                                   // a slot frees
    expect(open('127.0.0.1').closes).toHaveLength(0);

    const one = await bare('x');
    for (let i = 0; i < 8; i++) one.server.handleConnection(new FakeSocket(), { socket: { remoteAddress: '100.64.2.2' } });
    const ninth = new FakeSocket();
    one.server.handleConnection(ninth, { socket: { remoteAddress: '100.64.2.2' } });
    expect(ninth.closes.map((c) => c.code)).toEqual([4009]);
    const neighbour = new FakeSocket();
    one.server.handleConnection(neighbour, { socket: { remoteAddress: '100.64.2.3' } });
    expect(neighbour.closes).toHaveLength(0);                   // one address cannot starve the owner's phone
  });
});

describe('what a phone is sent once its page is listening', () => {
  async function ready(topics: Array<[string, string]> = []) {
    const made = await newServer({ config: { passwordHash: null }, sessions: { listSessions: () => [{ id: 's1', name: 's1', cwd: '/tmp', status: 'active' }] } });
    for (const [id, name] of topics) made.server.setLastTopic(id, name);
    return made.server;
  }
  const clientReady = async (ws: FakeSocket, payload: unknown) => { ws.emit('message', JSON.stringify({ type: 'client:ready', payload })); await settleTick(); await settleTick(); };

  it('nothing at connect; client:ready gets the session list, topic names and last status, once, and goes live at once', async () => {
    const server = await ready([['s1', 'Fixing the build']]);
    server.broadcastStatusData({ usage: { a: 1 } });
    const { ws, client } = addPhone(server, 'dev-1');
    await settleTick();
    expect(ws.frames).toEqual([]);                              // a push before the page listens would be dropped
    await clientReady(ws, { reconnect: false, protocolVersion: 2 });
    expect(ws.types()).toEqual(['session:created', 'session:renamed', 'status:data']); // no chat snapshot: that arrives via session:open
    expect(client.phase).toBeUndefined();
    server.broadcast({ type: 'session:created', payload: { id: 's2' } });
    expect(ws.frames).toHaveLength(4);
    await clientReady(ws, { reconnect: false });                // a second ready on one connection is ignored
    expect(ws.frames).toHaveLength(4);
  });

  it('a page saying an old version, or only a seq, gets the ordinary hello: no close, no snapshot', async () => {
    const server = await ready();
    for (const [device, payload] of [['dev-1', { seq: 1, reconnect: false }], ['dev-2', { protocolVersion: 1 }]] as const) {
      const phone = addPhone(server, device);
      await clientReady(phone.ws, payload);
      expect(phone.ws.closes).toHaveLength(0);
      expect(phone.ws.types()).toContain('session:created');
      expect(phone.ws.types()).not.toContain('chat:hydrate');
    }
  });

  it('a big answer comes in pieces to a page that can join them, whole to one that cannot; a stalled phone is closed', async () => {
    const server = await ready();
    const modern = addPhone(server, 'dev-1', { pieces: true });
    const older = addPhone(server, 'dev-2');
    // The cut falls between an emoji's two halves; the page still gets the emoji back whole.
    const head = JSON.stringify({ type: 'session:open:response', id: 'dev:1:1', payload: { text: '' } }).indexOf('""') + 1;
    const text = 'y'.repeat(256 * 1024 - 1 - head) + '😀' + 'z'.repeat(300 * 1024);
    for (const p of [modern, older]) server.respond(p.client, 'session:open', 'dev:1:1', { text });
    const pieces = modern.ws.ofType('remote:piece');
    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces.map((f) => f.payload.i)).toEqual(pieces.map((_, i) => i));
    expect(JSON.parse(pieces.map((f) => f.payload.data).join(''))).toEqual({ type: 'session:open:response', id: 'dev:1:1', payload: { text } });
    expect(older.ws.frames).toEqual([{ type: 'session:open:response', id: 'dev:1:1', payload: { text } }]);

    older.ws.bufferedAmount = 33 * 1024 * 1024;                 // stopped reading: closed, not buffered without bound
    server.broadcast({ type: 'x', payload: {} });
    expect(older.ws.closed?.code).toBe(4009);
  });

  it('a push for a conversation this phone is being filled with waits until its answer is out, then follows in order', async () => {
    const { AudienceFills } = await import('../src/main/audience-fill');
    const server = await ready();
    const { ws, client } = addPhone(server, 'dev-1');
    const fills = new AudienceFills();
    client.audienceId = client.audienceId ?? 1;
    fills.begin(`s${client.audienceId}`, 's1');
    const hold = (id: number, deliver: () => void) => fills.hold(`s${id}`, 's1', deliver);
    server.broadcast({ type: 'transcript:event', payload: { n: 1 }, epoch: 'e', seq: 5 }, undefined, hold);
    server.broadcast({ type: 'transcript:event', payload: { n: 2 }, epoch: 'e', seq: 6 }, undefined, hold);
    expect(ws.frames).toEqual([]);
    ws.send(JSON.stringify({ type: 'session:open:response' }));
    fills.release(`s${client.audienceId}`, 's1');
    expect(ws.frames.map((f) => f.seq ?? 'answer')).toEqual(['answer', 5, 6]);
  });

  it('the phone\'s start-up lists come from the same code as the desktop, and a failing list is a failure, never empty', async () => {
    const { server } = await newServer();
    const { THEMES_DIR } = await import('../src/main/theme-watcher');
    const { bindUi } = await import('../src/main/ipc/ui');
    const { bindAppearance } = await import('../src/main/ipc/appearance');
    const slugs = ['meadow-mist', 'golden-sunbreak'];
    for (const slug of slugs) { fs.mkdirSync(path.join(THEMES_DIR, slug), { recursive: true }); fs.writeFileSync(path.join(THEMES_DIR, slug, 'manifest.json'), '{}'); }
    try {
      bindUi({ getCommands: async () => [{ name: '/compact' }], emitUiAction: () => {} });
      bindAppearance({ getThemeFavorites: () => ['meadow-mist'], setThemeFavorite: () => {}, offeredThemes: () => new Set<string>(), starThemesOnce: () => false });
      const ws = await handshake(server, { ...PW, deviceName: 'Phone', readyHandshake: true });
      expect(await ask(ws, { type: 'remote:ping', id: 'p' })).toEqual({ ok: true });
      expect([...(await ask(ws, { type: 'theme:list', id: 't' }))].sort()).toEqual(expect.arrayContaining(slugs.sort()));
      expect(await ask(ws, { type: 'commands:list', id: 'c' })).toEqual([{ name: '/compact' }]);
      expect(await ask(ws, { type: 'appearance:get-favorite-themes', id: 'f' })).toEqual(['meadow-mist']);
      expect(await ask(ws, { type: 'platform:get', id: 'g' })).toBe(process.platform);
      bindUi({ getCommands: async () => { throw new Error('boom'); }, emitUiAction: () => {} });
      expect(await ask(ws, { type: 'commands:list', id: 'c2' })).toMatchObject({ ok: false, error: 'boom' });
    } finally { for (const slug of slugs) fs.rmSync(path.join(THEMES_DIR, slug), { recursive: true, force: true }); }
  });
});

describe('the host notices dead connections and logs what happened', () => {
  it('keeps a phone whose bytes are still arriving, and drops one that has gone silent', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    try {
      const { server } = await newServer();
      const sending = Object.assign(new FakeSocket(), { _socket: { bytesRead: 0 }, terminate: vi.fn() });
      const gone = Object.assign(new FakeSocket(), { _socket: { bytesRead: 500 }, terminate: vi.fn() });
      server.addClient(sending, 'dev-1', '100.64.0.2');
      server.addClient(gone, 'dev-2', '100.64.0.3');
      for (let i = 0; i < 12; i++) { sending._socket.bytesRead += 400_000; vi.advanceTimersByTime(20_000); }
      expect(sending.terminate).not.toHaveBeenCalled();
      expect(gone.terminate).toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it('closes a phone only after it misses four checks, logs stamped drops, and never logs secrets or addresses', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { server } = await newServer();
    const sock = () => Object.assign(new FakeSocket(), { ping: vi.fn(), terminate: vi.fn() });
    const quiet = sock(); const lively = sock();
    lively.ping.mockImplementation(() => lively.emit('pong'));
    server.addClient(quiet, 'phone-quiet', '100.64.0.2');
    server.addClient(lively, 'phone-lively', '100.64.0.3', { sendsReady: true });
    await vi.advanceTimersByTimeAsync(3 * 20_000);
    expect(quiet.terminate).not.toHaveBeenCalled();             // a phone that locks for a minute is not gone
    await vi.advanceTimersByTimeAsync(20_000);
    expect(quiet.terminate).toHaveBeenCalledTimes(1);           // terminate: a vanished network never finishes a close handshake
    expect(lively.terminate).not.toHaveBeenCalled();
    lively.emit('close', 1006, Buffer.from(''));
    const lines = log.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('[remote-server] ') && l.includes(' device '));
    expect(lines.every((l) => /^\[remote-server\] \d{4}-\d{2}-\d{2}T[\d:.]+Z device /.test(l))).toBe(true);
    expect(lines.some((l) => /disconnected: code 1006.*silent for \d+ s/.test(l))).toBe(true);
    expect(lines.some((l) => /connected/.test(l))).toBe(true);
    expect(lines.join('\n')).not.toMatch(/100\.64\.0\.|secret/);
  });
});

describe('what the computer shows other screens', () => {
  it('a crashed chat carries the ids a phone needs to resume it, once', async () => {
    const { server } = await newServer();
    const { ws, client } = addPhone(server, 'dev-crash');
    client.phase = 'live';
    const resume = { claudeSessionId: 'c1', projectSlug: '-p', projectPath: '/p' };
    server.noteCrashResume('s1', resume);
    server.onSessionExit('s1', 1);
    server.announceClosed('s1');
    const [first, second] = ws.ofType('session:destroyed');
    expect(first.payload.resume).toEqual(resume);
    expect(second.payload).toMatchObject({ sessionId: 's1', exitCode: 0 });
    expect(second.payload.resume).toBeUndefined();
  });

  afterEach(async () => { (await import('../src/main/ipc/session')).bindSessionOps(null); });

  it('session:destroyed carries the desktop\'s focus as it is, once, and a phone cannot report a selection', async () => {
    const { server } = await newServer({ config: { passwordHash: null }, opts: { getFocusSessionId: () => 's2' } });
    const { ws, client } = addPhone(server, 'dev-1');
    server.onSessionExit('s1', 0);
    expect(ws.frames).toEqual([{ type: 'session:destroyed', payload: { sessionId: 's1', exitCode: 0, focus: { sessionId: 's2' } } }]);

    // A phone closing a session hears it end once, from the exit (not a second, shorter notice).
    ws.frames.length = 0;
    const { bindSessionOps } = await import('../src/main/ipc/session');
    bindSessionOps({ destroySession: async (id: string) => { server.onSessionExit(id, 0); return true; } } as any);
    await server.handleMessage(client, JSON.stringify({ type: 'session:destroy', id: 'd1', payload: { sessionId: 's1' } }));
    expect(ws.ofType('session:destroyed')).toHaveLength(1);
    expect(ws.frames.find((f) => f.id === 'd1')?.payload).toBe(true);

    ws.frames.length = 0;
    await server.handleMessage(client, JSON.stringify({ type: 'session:selected', id: 'x1', payload: { sessionId: 'evil' } }));
    expect(ws.frames).toEqual([]);                              // ignored, and not answered "unsupported"
  });

  it('a theme change from one phone reaches the computer\'s windows and the other phones, not itself; junk is ignored', async () => {
    const toWindows = vi.fn();
    const { server } = await newServer({ config: { passwordHash: null }, opts: { broadcastToWindows: (ch: string, p: unknown) => { if (ch === 'appearance:sync') toWindows(p); } } });
    const a = addPhone(server, 'phone-a'); const b = addPhone(server, 'phone-b');
    await server.handleMessage(a.client, JSON.stringify({ type: 'appearance:broadcast', payload: { theme: 'meadow-mist' } }));
    expect(toWindows).toHaveBeenCalledWith({ theme: 'meadow-mist' });
    expect(b.ws.ofType('appearance:sync').map((f) => f.payload)).toEqual([{ theme: 'meadow-mist' }]);
    expect(a.ws.ofType('appearance:sync')).toEqual([]);
    await server.handleMessage(a.client, JSON.stringify({ type: 'appearance:broadcast', payload: 'midnight' }));
    expect(toWindows).toHaveBeenCalledTimes(1);
    expect(b.ws.ofType('appearance:sync')).toHaveLength(1);
  });
});

describe('a phone\'s live page sockets', () => {
  const HOME = { id: 'ha', kind: 'device', service: 'Home Assistant', address: '192.168.4.54:8123', access: 'full', socketHello: '{"type":"auth","access_token":"{{key}}"}' };
  let root: string;
  let service: ReturnType<typeof import('../src/main/pages/pages-service').initPagesService>;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'remote-live-'));
    const { SecretsStore } = await import('../src/main/providers/secrets-store');
    const { getSecretStorage } = await import('../src/main/providers/secret-storage');
    const { PageConnectionsStore } = await import('../src/main/pages/connections-store');
    const { initPagesService } = await import('../src/main/pages/pages-service');
    const personal = join(root, 'Personal');
    const userData = join(root, 'userData');
    service = initPagesService({
      personalRoot: () => personal, listProjects: async () => [], deviceId: () => 'dev-1', localFallbackDir: () => join(root, 'local'),
      connections: new PageConnectionsStore(userData, new SecretsStore(userData, getSecretStorage())), broadcast: () => {},
      lookup: async () => { throw new Error('no DNS'); },
      liveSocketConnect: () => Object.assign(new EventEmitter(), { send: () => {}, terminate: () => {} }) as never,
    });
    const pageDir = join(personal, 'Pages', 'home');
    await fsp.mkdir(pageDir, { recursive: true });
    await fsp.writeFile(join(pageDir, 'page.json'), JSON.stringify({ name: 'Home', description: 'd', icon: 'page', connections: [HOME] }));
    await fsp.writeFile(join(pageDir, 'page.html'), '<p>hi</p>');
    await service.approve('personal:home', { ha: 'ha-long-lived-token-value' }, { remote: false });
  });
  afterEach(() => { service.stop(); rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });

  // WHY: the live-socket caps count them, so one left behind for its 60 s lease made the phone's reopen fail.
  it.each([['closes', ['close', 1006, Buffer.alloc(0)]], ['errors', ['error', new Error('read ECONNRESET')]]] as const)('are closed when the phone\'s connection %s', async (_how, ev) => {
    const { server } = await newServer({ config: { passwordHash: null } });
    const { ws, client } = addPhone(server, 'phone-a');
    await server.handleMessage(client, JSON.stringify({ type: 'pages:socket-open', id: 'r1', payload: { page: 'personal:home', frame: 'f', url: 'http://192.168.4.54:8123/api/websocket' } }));
    expect(ws.frames.find((f) => f.id === 'r1')?.payload).toMatchObject({ ok: true });
    expect(service.sockets.count).toBe(1);
    (ws.emit as (...a: unknown[]) => void)(...ev);
    expect(service.sockets.count).toBe(0);
  });
});
