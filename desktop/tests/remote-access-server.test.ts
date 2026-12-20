// The remote-access server (src/main/remote-server.ts) as a phone experiences it: switching it on and off,
// what a phone may ask the computer to do, and what it is told when a request is wrong or unknown.
// WHY a second file: this one mocks http, ws, remote-config, session-browser and the conversations service
// for the whole file; tests/remote-access-connections.test.ts uses the real ones to drive the sign-in.
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPublish } from '../src/main/publish';
import { SessionRecords } from '../src/main/session-record';
import { FakeSocket, addPhone, drive, giveRuntime, newServer } from './helpers/remote-rig';

vi.mock('ws', async () => {
  const { EventEmitter: EE } = await import('events');
  class MockWebSocketServer extends EE { clients = new Set(); close = vi.fn((cb?: () => void) => cb?.()); constructor(_o?: unknown) { super(); } }
  const MockWebSocket: any = vi.fn();
  MockWebSocket.OPEN = 1;
  return { WebSocketServer: MockWebSocketServer, WebSocket: MockWebSocket };
});

// A test can turn the next listen() into a bind failure (port taken) so the start-failure path is exercised.
const listenBehavior: { mode: 'ok' | 'error'; calls: number; boundHost: string | null } = { mode: 'ok', calls: 0, boundHost: null };

// Remote access refuses to start without a private (Tailscale) address; real detection shells out.
vi.mock('../src/main/remote-config', async () => {
  const actual = await vi.importActual<typeof import('../src/main/remote-config')>('../src/main/remote-config');
  return {
    ...actual,
    RemoteConfig: Object.assign(function RemoteConfigStub() {} as unknown as typeof actual.RemoteConfig, actual.RemoteConfig, {
      detectTailscale: vi.fn(async () => ({ installed: true, connected: true, ip: '100.64.0.1', hostname: 'test-host', url: 'http://test-host:9900' })),
    }),
  };
});

vi.mock('http', async () => {
  const { EventEmitter: EE } = await import('events');
  function createServer(_handler?: any) {
    const emitter: any = new EE();
    return Object.assign(emitter, {
      listen: vi.fn((_port: number, hostOrCb?: string | (() => void), maybeCb?: () => void) => {
        const cb = typeof hostOrCb === 'function' ? hostOrCb : maybeCb;
        listenBehavior.boundHost = typeof hostOrCb === 'string' ? hostOrCb : null;
        listenBehavior.calls++;
        if (listenBehavior.mode === 'error') {
          const err: any = new Error('listen EADDRINUSE: address already in use :::9900');
          err.code = 'EADDRINUSE';
          setImmediate(() => emitter.emit('error', err)); // a real server reports asynchronously
          return emitter;
        }
        cb?.();
        return emitter;
      }),
      close: vi.fn((cb?: () => void) => cb?.()),
    });
  }
  return { default: { createServer }, createServer };
});

// session:get-meta / set-tag / set-note go through the conversation store and session:browse through the
// past-session scan; both are stubbed so these tests exercise the server's own wiring, not the disk.
const mockConversationsService = {
  getConversationStore: vi.fn<any>(),
  noteFlagChanged: vi.fn(async () => ({ ok: true })),
  noteSessionNote: vi.fn(async () => ({ ok: true })),
  emitConversationMetaChanged: vi.fn(),
};
vi.mock('../src/main/conversations/service', () => mockConversationsService);
const mockSessionBrowser = {
  listPastSessions: vi.fn<(active?: Set<string>, nativeEntries?: unknown[]) => Promise<any[]>>(async () => []),
  loadHistory: vi.fn(async () => ({ events: [] })),
};
// The REAL module first, so the server's safe-id guard is the actual regex; only the two scans are stubbed.
vi.mock('../src/main/session-browser', async (importOriginal) => ({ ...(await importOriginal<any>()), ...mockSessionBrowser }));

// WHY warmed once: the first lazy import pays the whole module graph (30 s+ under a loaded machine).
beforeAll(async () => { await import('../src/main/remote-server'); }, 120_000);
beforeEach(() => {
  vi.clearAllMocks();
  listenBehavior.mode = 'ok'; listenBehavior.calls = 0;
  mockConversationsService.getConversationStore.mockReset().mockReturnValue(null);
  mockConversationsService.noteFlagChanged.mockReset().mockResolvedValue({ ok: true });
  mockConversationsService.noteSessionNote.mockReset().mockResolvedValue({ ok: true });
  mockSessionBrowser.listPastSessions.mockReset().mockResolvedValue([]);
  mockSessionBrowser.loadHistory.mockReset().mockResolvedValue({ events: [] });
});
afterEach(async () => { (await import('../src/main/ipc/session')).bindSessionOps(null); });

describe('switching remote access on and off', () => {
  it('listens only on the private address, once; off clears everything; it can come back', async () => {
    const off = await newServer({ config: { enabled: false } });
    await off.server.start();
    expect(listenBehavior.calls).toBe(0);                       // switched off in settings: nothing opens
    expect(off.server.isRunning()).toBe(false);

    const { server, sessionManager, hookRelay } = await newServer();
    await server.start();
    expect(listenBehavior.boundHost).toBe('100.64.0.1');        // never every interface
    expect(server.getStatus()).toMatchObject({ state: 'listening', port: 9900 });
    // Hook events are published from main.ts now, so this server must not also listen to the relay.
    expect(hookRelay.listenerCount('permission-expired')).toBe(0);
    await server.start();                                       // a second start joins the first
    expect(listenBehavior.calls).toBe(1);
    expect(sessionManager.listenerCount('pty-output')).toBe(1); // else every terminal chunk reaches a phone twice

    server.stop();
    expect(server.isRunning()).toBe(false);
    expect(sessionManager.listenerCount('pty-output')).toBe(0);
    await server.start();
    expect(server.isRunning()).toBe(true);
    expect(listenBehavior.calls).toBe(2);
    server.stop();
  });

  it('a taken port reports the real reason, leaves nothing behind, and "off" clears the failure', async () => {
    listenBehavior.mode = 'error';
    const { server, sessionManager } = await newServer();
    await expect(server.start()).rejects.toThrow(/EADDRINUSE/); // the settings toggle awaits this: it must not hang
    expect(server.isRunning()).toBe(false);
    expect(server.getStatus()).toMatchObject({ state: 'failed', reason: expect.stringContaining('EADDRINUSE') });
    // A leftover listener would double-subscribe on the next try.
    expect(sessionManager.listenerCount('pty-output') + sessionManager.listenerCount('session-exit')).toBe(0);

    const seen: string[] = [];
    server.onStatusChange((st: any) => seen.push(st.state));
    server.stop();
    expect(server.getStatus()).toMatchObject({ state: 'stopped' });
    expect(server.getStatus().reason).toBeUndefined();          // the panel must not keep reading the old failure
    expect(seen).toContain('stopped');
  });

  it('every phone arriving or leaving is announced with the new count, once', async () => {
    const { server } = await newServer();
    const seen: number[] = [];
    server.onStatusChange((st: any) => seen.push(st.clientCount));
    const a = addPhone(server, 'dev-a'); const b = addPhone(server, 'dev-b');
    expect(seen).toEqual([1, 2]);
    a.ws.emit('close', 1000, Buffer.alloc(0));
    b.ws.emit('close', 1000, Buffer.alloc(0));
    b.ws.emit('close', 1000, Buffer.alloc(0));                  // a second close is not another departure
    expect(seen).toEqual([1, 2, 1, 0]);
    const [answer] = await drive(server, { type: 'remote:status', id: 's', payload: {} });
    expect(answer.payload).toMatchObject({ state: 'stopped', port: 9900, clientCount: 0 });
    expect(answer.payload.unsupported).toBeUndefined();
  });
});

describe('a phone starting and driving sessions', () => {
  const withCreate = async (createSession: unknown) => { (await import('../src/main/ipc/session')).bindSessionOps({ createSession } as any); };

  it('creates sessions only through the computer\'s shared admission, and always answers', async () => {
    const { server, sessionManager } = await newServer({ config: { passwordHash: null } });
    const create = vi.fn(async (_s: unknown, o: any) => (o.resumeSessionId === 'denied' ? { status: 'lease-denied', device: 'Other computer' } : { id: 'n1', provider: o.provider }));
    await withCreate(create);
    const ask = async (payload: any) => (await drive(server, { type: 'session:create', id: 'c', payload }))[0].payload;

    expect(await ask({ name: 'x', cwd: '/tmp', provider: 'native' })).toMatchObject({ id: 'n1', provider: 'native' });
    expect(create).toHaveBeenCalledWith(null, expect.objectContaining({ provider: 'native' })); // no window behind a phone
    expect(await ask({ provider: 'native', resumeSessionId: 'denied' })).toEqual({ status: 'lease-denied', device: 'Other computer' });
    expect(sessionManager.createSession).not.toHaveBeenCalled(); // the server's own creator is never a way around admission

    // A bare shell on the host is only for the app itself.
    create.mockClear();
    expect(await ask({ name: 'x', cwd: '/', provider: 'shell' })).toMatchObject({ ok: false, error: expect.any(String) });
    expect(create).not.toHaveBeenCalled();

    await withCreate(async () => { throw new Error('engine gone'); });
    expect(await ask({ name: 'x', cwd: '/tmp', provider: 'native' })).toEqual({ ok: false, error: 'engine gone' });
  });

  it('a create that arrives before the computer is ready waits for it, and ends plainly if it never is', async () => {
    vi.useFakeTimers();
    try {
      const { server, sessionManager } = await newServer({ config: { passwordHash: null } });
      const create = vi.fn(async () => ({ id: 'late' }));
      const pending = drive(server, { type: 'session:create', id: 'early', payload: { resumeSessionId: 'c1' } });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(create).not.toHaveBeenCalled();
      await withCreate(create);
      expect((await pending)[0].payload).toEqual({ id: 'late' });
      expect(sessionManager.createSession).not.toHaveBeenCalled();

      (await import('../src/main/ipc/session')).bindSessionOps(null);
      const never = drive(server, { type: 'session:create', id: 'never', payload: { resumeSessionId: 'c1' } });
      await vi.advanceTimersByTimeAsync(15_000);
      expect((await never)[0].payload).toMatchObject({ ok: false, error: expect.any(String) });
    } finally { vi.useRealTimers(); }
  });

  it('a run-in-terminal command with a carriage return is refused; an ordinary install command runs', async () => {
    const { server, sessionManager } = await newServer({ config: { passwordHash: null } });
    // `\r` already inside the text is the same keypress as Enter: it would run both halves unattended.
    const [refused] = await drive(server, { type: 'engine:run-in-terminal', id: 'r1', payload: { command: 'echo a\recho b' } });
    expect(refused.payload).toMatchObject({ ok: false, error: expect.stringMatching(/carriage return/) });
    expect(sessionManager.createSession).not.toHaveBeenCalled();

    (await import('../src/main/ipc/session')).bindSessionOps({ sessionManager } as any);
    const [ok] = await drive(server, { type: 'engine:run-in-terminal', id: 'r2', payload: { command: 'sudo pacman -S rocm; echo done' } });
    expect((sessionManager.createSession as any).mock.calls[0][0]).toMatchObject({ provider: 'shell', initialCommand: 'sudo pacman -S rocm; echo done' });
    expect(ok.payload).toEqual({ sessionId: '1' });
  });

  it('handoff requests are tied to the phone connection that made them and cancelled when it drops', async () => {
    const { server, sessionManager } = await newServer({ config: { passwordHash: null } });
    const route: any = vi.fn(async () => ({ id: 'attempt', status: 'waiting' }));
    route.cancelOwner = vi.fn();
    server.setHandoffRoute(route);
    const { bindHandoffRoute } = await import('../src/main/ipc/handoff');
    bindHandoffRoute(route);
    try {
      const a = addPhone(server, 'dev-a'); const b = addPhone(server, 'dev-b');
      // The owner a phone NAMES in its payload must not be believed: the connection's own identity is what counts.
      await server.handleMessage(a.client, JSON.stringify({ type: 'handoff:begin', id: 'r', payload: { owner: `remote:${b.client.id}`, conversationId: 'abc', provider: 'native' } }));
      expect(route).toHaveBeenCalledWith(`remote:${a.client.id}`, 'begin', expect.anything());
      expect(a.ws.frames.at(-1).payload).toEqual({ id: 'attempt', status: 'waiting' });
      a.ws.emit('close', 1006, Buffer.alloc(0));
      expect(route.cancelOwner).toHaveBeenCalledWith(`remote:${a.client.id}`);
      expect(route.cancelOwner).not.toHaveBeenCalledWith(`remote:${b.client.id}`); // the other phone keeps its attempt
      b.ws.close = vi.fn();                                     // shutdown must cancel by itself, not rely on the close event
      server.stop();
      expect(route.cancelOwner).toHaveBeenCalledWith(`remote:${b.client.id}`);
      expect(sessionManager.createSession).not.toHaveBeenCalled();
    } finally { bindHandoffRoute(undefined); }
  });

  it('messages, compaction, shell kills and admin passwords reach the YouCoded runtime; nothing leaks a password', async () => {
    const { server } = await newServer({ config: { passwordHash: null } });
    const ask = async (type: string, payload: unknown) => (await drive(server, { type, id: 'q', payload }))[0].payload;
    // Without a runtime every one answers "not live" rather than hanging.
    expect(await ask('native:kill-shell', { sessionId: 's1', shellId: 'sh' })).toEqual({ ok: false, reason: 'not-live' });
    expect(await ask('native:compact', { sessionId: 's1' })).toEqual({ ok: false, reason: 'not-live' });
    expect(await ask('native:submit-admin-password', { requestId: 'r', password: 'x' })).toBe(false);

    const SENTINEL = 'sentinel-password-should-never-be-logged-xyz';
    const send = vi.fn(() => ({ status: 'sent' }));
    const submitAdminPassword = vi.fn(() => true);
    const compact = vi.fn(async () => ({ ok: true }));
    giveRuntime(server, { nativeHost: {
      send, compact, submitAdminPassword, killShell: vi.fn(async () => ({ ok: true })),
      inputAdmission: () => 'ready-generation', inputAdmissionCurrent: (_id: string, a: unknown) => a === 'ready-generation',
    } });
    const spies = (['log', 'warn', 'error'] as const).map((k) => vi.spyOn(console, k).mockImplementation(() => {}));
    try {
      expect(await ask('native:submit-admin-password', { requestId: 'req-1', password: SENTINEL })).toBe(true);
      for (const [i, password] of [12345, null, undefined, {}, ''].entries()) {
        expect(await ask('native:submit-admin-password', { requestId: `bad-${i}`, password })).toBe(false); // never reaches the host
      }
      expect(submitAdminPassword).toHaveBeenCalledTimes(1);
      expect(submitAdminPassword).toHaveBeenCalledWith('req-1', SENTINEL);
      expect(JSON.stringify(spies.flatMap((s) => s.mock.calls))).not.toContain(SENTINEL);
    } finally { spies.forEach((s) => s.mockRestore()); }

    expect(await ask('native:kill-shell', { sessionId: 's1', shellId: 'sh' })).toEqual({ ok: true });
    expect(await ask('native:compact', { sessionId: 's1', focus: 'keep corrections' })).toEqual({ ok: true });
    expect(compact).toHaveBeenCalledWith('s1', 'keep corrections');
    // Attached files must reach the model-facing runtime; only string paths count.
    await ask('native:send', { sessionId: 's1', text: 'look /up/a.png', attachments: ['/up/a.png', 42] });
    expect(send).toHaveBeenCalledWith('s1', 'look /up/a.png', ['/up/a.png'], ['/up/a.png']);
    await ask('native:send', { sessionId: 's1', text: 'no files' });
    expect(send).toHaveBeenLastCalledWith('s1', 'no files', [], []);
  });

  it('context-size choices round-trip, and a refused or failed save is reported as one', async () => {
    const { server } = await newServer({ config: { passwordHash: null } });
    const ask = async (type: string, payload = {}) => (await drive(server, { type, id: 'ctx', payload }))[0].payload;
    expect(await ask('native:get-context-preferences')).toMatchObject({ ok: false });
    expect(await ask('native:set-context-preferences', { patch: { chatgpt: 'long' } })).toMatchObject({ ok: false });
    const contextSettings = {
      read: vi.fn(() => ({ openrouter: 'long', chatgpt: 'standard' })),
      update: vi.fn(async () => ({ openrouter: 'long', chatgpt: 'long' })),
    };
    giveRuntime(server, { contextSettings });
    expect(await ask('native:get-context-preferences')).toEqual({ openrouter: 'long', chatgpt: 'standard' });
    expect(await ask('native:set-context-preferences', { patch: { chatgpt: 'long' } })).toEqual({ openrouter: 'long', chatgpt: 'long' });
    expect(contextSettings.update).toHaveBeenCalledWith({ chatgpt: 'long' });
    contextSettings.update.mockRejectedValueOnce(new Error('lock held'));
    expect(await ask('native:set-context-preferences', { patch: { chatgpt: 'standard' } })).toMatchObject({ ok: false, error: 'lock held' });
    vi.stubEnv('YOUCODED_NATIVE', '0');                         // the kill switch turns the whole feature off
    try {
      expect(await ask('native:get-context-preferences')).toMatchObject({ ok: false });
      expect(await ask('native:set-context-preferences', { patch: {} })).toMatchObject({ ok: false });
      expect(contextSettings.update).toHaveBeenCalledTimes(2);
    } finally { vi.unstubAllEnvs(); }
  });

  it('per-model settings: the patch itself is saved, the stored record is read back, and a refusal or missing engine is honest', async () => {
    const { server } = await newServer({ config: { passwordHash: null } });
    const ask = async (type: string, payload: unknown) => (await drive(server, { type, id: 'm', payload }))[0].payload;
    // No engine: nothing, never a made-up record the user could "save" onto a machine with no engine.
    expect(await ask('models:settings', { modelId: 'alpha' })).toBeNull();
    expect(await ask('models:set-settings', { modelId: 'alpha', patch: { keepLoaded: true } })).toBeNull();
    expect(await ask('models:add-vision', { modelId: 'alpha' })).toBeNull(); // not a download that never starts

    const setModelSettings = vi.fn(async (_id: string, _p: unknown) => ({ keepLoaded: true }));
    const modelSettings = vi.fn(() => ({ keepLoaded: false, pendingApply: true, lastLoadError: 'out of device memory' }));
    giveRuntime(server, { engineManager: { setModelSettings, modelSettings } });
    expect(await ask('models:set-settings', { modelId: 'alpha', patch: { keepLoaded: true } })).toMatchObject({ keepLoaded: true });
    expect(setModelSettings).toHaveBeenCalledWith('alpha', { keepLoaded: true }); // not the message envelope
    expect(await ask('models:settings', { modelId: 'alpha' })).toMatchObject({ pendingApply: true, lastLoadError: 'out of device memory' });
    expect(modelSettings).toHaveBeenCalledWith('alpha');

    setModelSettings.mockRejectedValueOnce(new Error('Context length must be at least 1024 tokens.'));
    // The failure marker rides along so the phone's page rejects it for any channel.
    expect(await ask('models:set-settings', { modelId: 'alpha', patch: { contextLength: 512 } }))
      .toEqual({ ok: false, error: 'Context length must be at least 1024 tokens.', tableHandlerFailed: true });
  });

  it('session defaults read and save as the desktop does, and the app enforces the save', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-defaults-'));
    const homedir = vi.spyOn(os, 'homedir').mockReturnValue(home);
    const { setPermissionOverridesSink } = await import('../src/main/prefs-service');
    try {
      fs.mkdirSync(path.join(home, '.claude'));
      fs.writeFileSync(path.join(home, '.claude', 'youcoded-defaults.json'), JSON.stringify({ permissionOverrides: { approveAll: true } }));
      const enforced = vi.fn();
      setPermissionOverridesSink(enforced);
      const { server } = await newServer({ config: { passwordHash: null } });
      const [got] = await drive(server, { type: 'defaults:get', id: 'd1' });
      expect(got.payload.permissionOverrides).toMatchObject({ approveAll: true, protectedDirectories: false });
      const [saved] = await drive(server, { type: 'defaults:set', id: 'd2', payload: { permissionOverrides: { protectedDirectories: true } } });
      expect(saved.payload.permissionOverrides).toMatchObject({ approveAll: true, protectedDirectories: true }); // merged, not replaced
      expect(enforced).toHaveBeenLastCalledWith(expect.objectContaining({ approveAll: true, protectedDirectories: true }));
      expect((await drive(server, { type: 'favorites:get', id: 'd3' }))[0].payload).toEqual([]);
    } finally {
      setPermissionOverridesSink(() => {});
      homedir.mockRestore();
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
    }
  });
});

describe('what a phone is told about requests the server cannot or will not run', () => {
  it('an unknown channel is answered at once, names itself, warns once, and silent pushes stay silent', async () => {
    const { server } = await newServer({ config: { passwordHash: null } });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (let i = 0; i < 3; i++) {
        const sent = await drive(server, { type: 'unbridged:poll', id: `poll-${i}`, payload: {} });
        expect(sent).toHaveLength(1);                           // every poll still answered, or the page waits 30 s
        expect(sent[0]).toMatchObject({ type: 'unbridged:poll:response', id: `poll-${i}`, payload: { ok: false, unsupported: true } });
        expect(sent[0].payload.error).toContain('unbridged:poll');
      }
      expect(warn).toHaveBeenCalledTimes(1);                    // a once-a-second poll must not flood the log
      await drive(server, { type: 'unbridged:other', id: 'o', payload: {} });
      expect(warn).toHaveBeenCalledTimes(2);
      expect(await drive(server, { type: 'some:notification', payload: {} })).toHaveLength(0);
    } finally { warn.mockRestore(); }
  });

  it('answers about this device\'s finished requests only, for ten minutes and the last 200, else "unknown"', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { server } = await newServer({ config: { passwordHash: null } });
      server.noteCompleted('phone-a:1:7');
      server.noteCompleted('phone-b:1:9');
      const [o] = await drive(server, { type: 'remote:request-outcome', id: 'o', payload: { ids: ['phone-a:1:7', 'phone-b:1:9'] } }, { deviceId: 'phone-a' });
      expect(o.payload.outcomes).toEqual({ 'phone-a:1:7': 'completed', 'phone-b:1:9': 'unknown' }); // not another device's business
      vi.advanceTimersByTime(9 * 60_000);
      expect(server.outcomeOf('phone-a:1:7')).toBe('completed');
      vi.advanceTimersByTime(2 * 60_000);
      expect(server.outcomeOf('phone-a:1:7')).toBe('unknown');  // never a guessed "completed"
      for (let n = 0; n < 201; n++) server.noteCompleted(`phone-a:2:${n}`);
      expect(server.outcomeOf('phone-a:2:0')).toBe('unknown');
      expect(server.outcomeOf('phone-a:2:200')).toBe('completed');
    } finally { vi.useRealTimers(); }
  });

  it('the account bridge: signed out until bound, then the host\'s state; account changes stay refused to a phone', async () => {
    const { server } = await newServer({ config: { passwordHash: null } });
    const ask = async (type: string) => (await drive(server, { type, id: 'a', payload: {} }))[0].payload;
    expect(await ask('account:signed-in')).toBe(false);         // not bound yet: must not hang or throw
    expect(await ask('account:user')).toBeNull();
    const { bindAccountDeps } = await import('../src/main/ipc/account');
    bindAccountDeps({ store: { getToken: () => 'tok', getUser: () => ({ login: 'destin' }) } as any, client: {} as any, installedSkillSource: null });
    expect(await ask('account:signed-in')).toBe(true);
    expect((await ask('account:user') as any).login).toBe('destin');
    for (const type of ['account:start', 'account:poll', 'account:refresh', 'account:sign-out', 'account:sign-out-all', 'account:update-profile', 'account:set-handle', 'account:delete', 'account:export']) {
      expect(await ask(type), type).toMatchObject({ ok: false, unsupported: true });
    }
  });

  it('terminal output reaches every phone live, and costs nothing when none is connected', async () => {
    const { SessionRecords: Records } = await import('../src/main/session-record');
    const { server } = await newServer();
    giveRuntime(server, { records: new Records() });
    const stringify = vi.spyOn(JSON, 'stringify');
    try {
      server.broadcast({ type: 'pty:output', payload: { sessionId: 's1', data: 'x' } });
      expect(stringify).not.toHaveBeenCalled();                 // runs on EVERY chunk, remote access on or not
      const ws = new FakeSocket();
      server.clients.add({ id: 'c1', ws, deviceId: 'd', ip: '', connectedAt: 0 });
      stringify.mockRestore();
      server.onPtyOutput('s1', 'hello');
      server.onPtyOutput('s1', '');                             // an empty chunk is still forwarded
      expect(ws.frames).toHaveLength(2);
      expect(ws.frames[0]).toMatchObject({ type: 'pty:output', payload: { sessionId: 's1', data: 'hello', offset: 0 } });
      expect(ws.frames[1]).toMatchObject({ payload: { data: '', offset: 5 } });
    } finally { stringify.mockRestore(); }
  });
});

describe('a phone reading and labelling conversations', () => {
  async function bindOps(opts: { map?: Record<string, string>; live?: string[]; native?: string[]; nativeEntries?: any[]; canWrite?: boolean } = {}) {
    const { bindSessionOps } = await import('../src/main/ipc/session');
    const nativeIds = new Set(opts.native ?? []);
    const live = new Set(opts.live ?? Object.keys(opts.map ?? {}));
    const sendForSession = vi.fn(); const remoteBroadcast = vi.fn();
    bindSessionOps({
      sessionManager: { listSessions: () => [...live].map((id) => ({ id, provider: nativeIds.has(id) ? 'native' : 'claude' })), getSession: (id: string) => (live.has(id) ? { id } : undefined), sendInput: vi.fn(), resizeSession: vi.fn() },
      sessionIdMap: new Map(Object.entries(opts.map ?? {})),
      nativeHost: { isNativeSessionId: (id: string) => nativeIds.has(id), listAsync: async () => opts.nativeEntries ?? [] },
      canWriteStoreRecord: () => opts.canWrite ?? true,
      publish: createPublish({
        records: new SessionRecords(),
        toWindows: (sessionId, channel, args) => sendForSession(sessionId, channel, ...args),
        toSockets: (message) => remoteBroadcast(message),
      }),
    } as any);
    return { sendForSession, remoteBroadcast };
  }
  const phone = async () => (await newServer({ config: { passwordHash: null } })).server;
  const ask = async (server: any, type: string, payload: unknown) => (await drive(server, { type, id: 'q', payload }))[0].payload;
  const svc = mockConversationsService;

  it('reads tags and the note from the right store bucket, the reserved flags too, and says so when unreadable', async () => {
    const server = await phone();
    const storeGet = vi.fn(async (provider: string, id: string) => {
      if (id === 'native-1') return { flags: { 'tag:tag_a': { value: true, updatedAt: 'x' } }, note: 'hi' };
      if (id === 'store-only' && provider === 'native') return { flags: { 'tag:tag_n': { value: true, updatedAt: 'x' } }, note: 'from peer' };
      if (id === 'flags') return { flags: { priority: { value: true, updatedAt: 'x' }, 'internal-thing': { value: true, updatedAt: 'x' } }, note: '' };
      return null;
    });
    svc.getConversationStore.mockReturnValue({ get: storeGet });
    await bindOps({ map: { 'desktop-1': 'native-1' }, native: ['native-1'] });
    // The id MAP's output (not the raw id) reaches the store, in the native bucket.
    expect(await ask(server, 'session:get-meta', { sessionId: 'desktop-1' })).toEqual({ tags: ['tag_a'], note: 'hi', supported: true, flags: {} });
    expect(storeGet).toHaveBeenCalledWith('native', 'native-1');
    await ask(server, 'session:get-meta', { sessionId: 'cc-session-abc' });
    expect(storeGet).toHaveBeenCalledWith('claude', 'cc-session-abc');
    // A native record synced from a peer (not live, not on disk) is found by probing, not read from the wrong bucket.
    expect(await ask(server, 'session:get-meta', { sessionId: 'store-only' })).toEqual({ tags: ['tag_n'], note: 'from peer', supported: true, flags: {} });
    expect(storeGet).not.toHaveBeenCalledWith('claude', 'store-only');
    expect((await ask(server, 'session:get-meta', { sessionId: 'flags' }) as any).flags).toEqual({ priority: true });

    svc.getConversationStore.mockReturnValue(null);
    // Not an empty note: the close prompt would show "No note" and then overwrite the real one.
    expect(await ask(server, 'session:get-meta', { sessionId: 'x' })).toMatchObject({ tags: [], note: '', supported: true, unreadable: expect.any(String) });
  });

  it('saving a tag: bad ids and the phantom-record gate skip the write, failures stay failures, success tells everyone', async () => {
    const server = await phone();
    const tag = (o: any = {}) => ask(server, 'session:set-tag', { sessionId: 'desktop-1', tagId: 'tag_abc', value: true, ...o });
    let seen = await bindOps({});
    expect(await tag({ tagId: 'not-a-tag' })).toMatchObject({ ok: false });
    expect(svc.noteFlagChanged).not.toHaveBeenCalled();
    await bindOps({ canWrite: false });
    expect(await tag()).toEqual({ ok: true });                  // skipped, not an error: it re-applies once the mapping lands
    expect(svc.noteFlagChanged).not.toHaveBeenCalled();

    svc.noteFlagChanged.mockResolvedValueOnce({ ok: false });
    svc.emitConversationMetaChanged.mockClear();
    seen = await bindOps({});
    expect((await tag() as any).ok).toBe(false);
    expect(svc.emitConversationMetaChanged).not.toHaveBeenCalled(); // a failed write is never smoothed into a signal
    svc.noteFlagChanged.mockRejectedValueOnce(new Error('store exploded'));
    expect(await tag()).toEqual({ ok: false, error: 'store exploded' }); // answered, not left hanging

    seen = await bindOps({ map: { 'desktop-1': 'native-1' }, native: ['native-1'] });
    expect(await tag()).toEqual({ ok: true });
    expect(svc.noteFlagChanged).toHaveBeenLastCalledWith('native-1', 'tag:tag_abc', true, true); // resolved id, native boolean
    expect(svc.emitConversationMetaChanged).toHaveBeenCalledTimes(1); // chatsearch hears about it (once: the failed writes before did not)
    expect(seen.remoteBroadcast).toHaveBeenCalledWith({ type: 'session:meta-changed', payload: { sessionId: 'native-1', flag: 'tag:tag_abc', value: true } }); // phones are told the conversation id
    expect(seen.sendForSession).toHaveBeenCalledWith('native-1', 'session:meta-changed', 'native-1', { flag: 'tag:tag_abc', value: true });
  });

  it('saving a note follows the same rules, and refuses a note over 8000 characters', async () => {
    const server = await phone();
    const note = (o: any = {}) => ask(server, 'session:set-note', { sessionId: 'desktop-1', note: 'hello', ...o });
    await bindOps({});
    expect(await note({ note: 'x'.repeat(8001) })).toMatchObject({ ok: false });
    expect(svc.noteSessionNote).not.toHaveBeenCalled();
    await bindOps({ canWrite: false });
    expect(await note()).toEqual({ ok: true });
    expect(svc.noteSessionNote).not.toHaveBeenCalled();
    await bindOps({});
    svc.noteSessionNote.mockResolvedValueOnce({ ok: false });
    svc.emitConversationMetaChanged.mockClear();
    expect((await note() as any).ok).toBe(false);
    expect(svc.emitConversationMetaChanged).not.toHaveBeenCalled();

    const seen = await bindOps({ map: { 'desktop-1': 'native-1' }, native: ['native-1'] });
    expect(await note({ note: 'note text' })).toEqual({ ok: true });
    expect(svc.noteSessionNote).toHaveBeenLastCalledWith('native-1', 'note text', true);
    expect(svc.emitConversationMetaChanged).toHaveBeenCalledTimes(1);
    expect(seen.remoteBroadcast).toHaveBeenCalledWith({ type: 'session:meta-changed', payload: { sessionId: 'native-1', note: 'note text' } });
    expect(seen.sendForSession).toHaveBeenCalledWith('native-1', 'session:meta-changed', 'native-1', { note: 'note text' });
  });

  it('the resume list hides what is open on the computer (by transcript id), unless open ones are asked for', async () => {
    const server = await phone();
    const nativeEntries = [{ id: 'native-9', provider: 'native' as const, slug: 'foo' }];
    const rows = [{ sessionId: 'claude-1', name: 'open one' }, { sessionId: 'past-1', name: 'past one' }];
    mockSessionBrowser.listPastSessions.mockResolvedValue(rows);
    const excluded = async () => [...(mockSessionBrowser.listPastSessions.mock.calls.at(-1)![0] ?? [])];

    await bindOps({ map: { 'desktop-1': 'claude-1', 'closed-1': 'claude-closed' }, live: ['desktop-1', 'new-native'], native: ['new-native'], nativeEntries });
    expect(await ask(server, 'session:browse', {})).toEqual(rows);
    // The mapped transcript id hides the open session (its desktop id matches no transcript); a stale entry for a
    // closed session does not; a brand-new native session not yet in the map is still hidden.
    expect((await excluded()).sort()).toEqual(['claude-1', 'new-native']);
    expect(mockSessionBrowser.listPastSessions.mock.calls[0][1]).toBe(nativeEntries);

    const listed = await ask(server, 'session:browse', { includeOpen: true });
    expect(mockSessionBrowser.listPastSessions.mock.calls.at(-1)![0]).toBeUndefined(); // nothing left out of the scan
    expect(listed).toEqual([{ sessionId: 'claude-1', name: 'open one', open: true }, { sessionId: 'past-1', name: 'past one' }]);
    expect(rows[0]).not.toHaveProperty('open');                 // the shared scan result is never edited in place
  });
});

describe('a phone asking for transcripts and history by path or id', () => {
  let tmpHome: string;
  let spies: Array<{ mockRestore(): void }>;
  let accessSpy: any;
  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-rs-transcript-'));
    // A slug folder must exist, or the probe loop never runs and the invalid-id cases pass vacuously.
    fs.mkdirSync(path.join(tmpHome, '.claude', 'projects', 'my-project'), { recursive: true });
    accessSpy = vi.spyOn(fs.promises, 'access');
    spies = [vi.spyOn(os, 'homedir').mockReturnValue(tmpHome), accessSpy];
  });
  afterEach(() => { spies.forEach((s) => s.mockRestore()); fs.rmSync(tmpHome, { recursive: true, force: true }); });
  const ask = async (type: string, payload: unknown) => (await drive((await newServer({ config: { passwordHash: null } })).server, { type, id: 'h', payload }))[0].payload;

  it('reads a transcript inside the projects folder but never a sibling like projects-evil, and never throws on junk', async () => {
    const ok = path.join(tmpHome, '.claude', 'projects', 'my-project', 'x.jsonl');
    const evilDir = path.join(tmpHome, '.claude', 'projects-evil');
    fs.mkdirSync(evilDir, { recursive: true });
    const evil = path.join(evilDir, 'x.jsonl');
    fs.writeFileSync(ok, JSON.stringify({ model: 'test-model' }) + '\n');
    fs.writeFileSync(evil, JSON.stringify({ model: 'leaked-model' }) + '\n');
    expect((await ask('transcript:read-meta', { path: ok }) as any)?.model).toBe('test-model');
    expect(await ask('transcript:read-meta', { path: evil })).toBeNull();
    for (const payload of [{ path: { evil: 1 } }, {}, null]) expect(await ask('transcript:read-meta', payload)).toBeNull();
  });

  it('history refuses traversal-shaped or missing ids without touching the disk, and probes the hinted folder first', async () => {
    for (const payload of [{ sessionId: '../../../etc/passwd', count: 10 }, { sessionId: 'foo/bar', count: 10 }, { count: 10 }]) {
      expect(await ask('session:history', payload)).toEqual([]);
    }
    expect(accessSpy).not.toHaveBeenCalled();                   // no file-existence oracle
    expect(mockSessionBrowser.loadHistory).not.toHaveBeenCalled();

    fs.writeFileSync(path.join(tmpHome, '.claude', 'projects', 'my-project', 'abc-123.jsonl'), '');
    const readdir = vi.spyOn(fs.promises, 'readdir');
    try {
      expect(await ask('session:history', { sessionId: 'abc-123', projectSlug: 'my-project', count: 5 })).toEqual({ events: [] });
      expect(mockSessionBrowser.loadHistory).toHaveBeenLastCalledWith('abc-123', 'my-project', 5, undefined);
      expect(readdir).not.toHaveBeenCalled();                   // the right hint avoids listing every project
      await ask('session:history', { sessionId: 'abc-123', projectSlug: 'old-folder', count: 5 });
      expect(readdir).toHaveBeenCalledTimes(1);                 // a stale hint still finds it, by scanning
      expect(mockSessionBrowser.loadHistory).toHaveBeenLastCalledWith('abc-123', 'my-project', 5, undefined);
    } finally { readdir.mockRestore(); }
  });
});
