import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { nativeStoreSlug, ccProjectSlug } from '../src/main/slug-encoding';

// What the app's window (and a phone) asks the background side to do, through the REAL registerIpcHandlers wired to fakes:
// opening / reopening conversations, tagging them, pickers, the status push and Welcome back. Opening-order and window
// ownership checks live in window-request-ownership.test.ts (it needs a different set of fakes).
vi.mock('electron', () => {
  // getAllWindows is static on the real BrowserWindow; broadcastToAllWindows needs it iterable after tags:* succeed.
  const BrowserWindowMock: any = vi.fn(() => ({ loadURL: vi.fn(), on: vi.fn(), webContents: { send: vi.fn() } }));
  BrowserWindowMock.getAllWindows = vi.fn(() => []);
  BrowserWindowMock.fromWebContents = vi.fn(() => ({ focus: vi.fn(), show: vi.fn(), isMinimized: () => false }));
  return {
    // whenReady never resolves, or main.ts would run its whole init chain against unmocked APIs.
    app: { isPackaged: false, getPath: vi.fn(() => '/tmp'), getVersion: vi.fn(() => '0.0.0-test'), whenReady: vi.fn(() => new Promise(() => {})), on: vi.fn(), quit: vi.fn(), setAppUserModelId: vi.fn(), commandLine: { appendSwitch: vi.fn() }, getGPUInfo: vi.fn(() => new Promise(() => {})) },
    ipcMain: { handle: vi.fn(), on: vi.fn() },
    BrowserWindow: BrowserWindowMock,
    webContents: { fromId: vi.fn() },
    Menu: { setApplicationMenu: vi.fn() },
    protocol: { registerSchemesAsPrivileged: vi.fn(), handle: vi.fn() },
    dialog: { showOpenDialog: vi.fn() },
    clipboard: { readImage: vi.fn(() => ({ isEmpty: () => true })) },
    nativeImage: {},
    shell: { openExternal: vi.fn() },
    powerSaveBlocker: { start: vi.fn(() => 0), stop: vi.fn() },
  };
});

const handoffEnded = vi.hoisted(() => [] as string[]);
vi.mock('../src/main/conversations/handoff-attempt', async (original) => {
  const real = await original<typeof import('../src/main/conversations/handoff-attempt')>();
  return { ...real, createHandoffAttempts: (...args: Parameters<typeof real.createHandoffAttempts>) => {
    const made = real.createHandoffAttempts(...args);
    return { ...made, ended: (id: string) => { handoffEnded.push(id); made.ended(id); } };
  } };
});

import { registerIpcHandlers } from '../src/main/ipc-handlers';
import { registerWithRuntime } from './helpers/register-ipc';
import { findChannel } from '../src/main/ipc/channel-table';
import * as conversationsService from '../src/main/conversations/service';
import { startConversationStore, stopConversationStore, getConversationStore } from '../src/main/conversations/service';
import { startTagRegistry } from '../src/main/conversations/tag-registry-service';

// WHY no test here may touch the network: every registerIpcHandlers call starts the update check (a real GitHub
// request); its reply landing mid-test once changed the status payload. Any socket or fetch is recorded and fails the file.
const networkAttempts: string[] = [];
let releaseChecks = 0;
beforeAll(async () => {
  const https = await import('node:https');
  vi.spyOn(https.default, 'get').mockImplementation((() => {
    releaseChecks++;
    const req = new EventEmitter() as EventEmitter & { destroy: () => void };
    req.destroy = () => {};
    queueMicrotask(() => req.emit('error', new Error('offline (stubbed)')));
    return req;
  }) as any);
  const net = await import('node:net');
  vi.spyOn(net.Socket.prototype, 'connect').mockImplementation(function (this: any, ...args: any[]) {
    const o = args[0];
    networkAttempts.push(typeof o === 'object' && o ? `${o.host ?? o.path ?? '?'}:${o.port ?? ''}` : String(o));
    throw new Error('a test opened a network socket');
  } as any);
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
    networkAttempts.push(`fetch ${String(input?.url ?? input)}`);
    throw new Error('a test called fetch');
  });
});
afterAll(() => {
  expect(networkAttempts, 'a test in this file reached for the network').toEqual([]);
  // The stub must really stand in for the update check, or the guard above proves nothing.
  expect(releaseChecks).toBeGreaterThan(0);
});

// Positional slots after the skill provider: hookRelay, remoteConfig, remoteServer, window registry, sync lease, (skip), welcome-back store.
type Wire = { manager?: Record<string, unknown>; managerObj?: any; window?: any; skills?: any; hookRelay?: any; remoteConfig?: any;
  remoteServer?: any; registry?: any; lease?: any; welcomeBack?: any };
function wire(o: Wire = {}) {
  const ipc = { handle: vi.fn(), on: vi.fn() };
  const manager: any = o.managerObj ?? {
    createSession: vi.fn(), destroySession: vi.fn(() => true), listSessions: vi.fn(() => []), getSession: vi.fn(() => undefined),
    sendInput: vi.fn(), resizeSession: vi.fn(), on: vi.fn(), ...o.manager,
  };
  manager.isShuttingDown ??= () => false;
  const window: any = o.window ?? { webContents: { send: vi.fn() }, isDestroyed: () => false };
  const skills = o.skills ?? {
    configStore: { getPackages: vi.fn(() => ({})) }, getInstalled: vi.fn(() => []), install: vi.fn(), installMany: vi.fn(),
    ensureBundledPluginsInstalled: vi.fn(), ensureMigrated: vi.fn(),
  };
  registerWithRuntime(registerIpcHandlers, ipc as any, manager, window, skills as any,
    undefined as any, o.hookRelay, o.remoteConfig, o.remoteServer, o.registry, o.lease, undefined, o.welcomeBack);
  const handler = (channel: string) => (ipc.handle as any).mock.calls.find((c: any) => c[0] === channel)[1];
  return { ipc, manager, window, handler };
}
const setup = (manager: Record<string, unknown> = {}, welcomeBack?: unknown) => wire({ manager, welcomeBack });
// A phone reaches the same table entry a window does, with no window behind it.
const phone = { door: 'remote', runtime: null, broadcast: () => {} } as any;
const phoneCreate = (opts: any) => findChannel('session:create')!.handler(opts, phone);
const lease = (acquire: any = vi.fn(async () => ({ ok: true })), release: any = vi.fn(async () => {}), extra: object = {}) =>
  ({ client: { acquire, release }, setHolderTakeover: vi.fn(), requester: {}, syncEnabled: () => true, ...extra });
const resumeOpts = (id: string, extra: object = {}) => ({ name: 'Resume', cwd: '/tmp', skipPermissions: false, resumeSessionId: id, ...extra });
const E1 = { sender: { id: 1 } };
const exitHandlers = (manager: any) => manager.on.mock.calls.filter((c: any) => c[0] === 'session-exit').map((c: any) => c[1]);
const fakeWelcomeStore = () => ({
  ready: Promise.resolve(), track: vi.fn(), untrack: vi.fn(), closed: vi.fn(), remap: vi.fn(),
  offerIds: vi.fn(() => []), forget: vi.fn(), flush: vi.fn(async () => {}), startup: vi.fn(async () => {}),
});
// A live-tracking manager: createSession makes `info` live, getSession reports it.
function liveManager(info: any, extra: Record<string, unknown> = {}) {
  const state: { live?: any } = {};
  return { state, manager: { createSession: vi.fn(() => { state.live = info; return info; }), getSession: vi.fn(() => state.live), ...extra } };
}
const remoteStub = () => ({ broadcast: vi.fn(), setSessionMetaWiring: vi.fn(), setLastTopic: vi.fn(),
  getClientCount: vi.fn(() => 0), broadcastStatusData: vi.fn(), onStatusChange: vi.fn(() => () => {}) });

// One HOME per describe (registerIpcHandlers starts background init writing ~/.youcoded) plus a REAL conversation store, so a
// write to the wrong bucket cannot pass. $HOME + USERPROFILE, never a homedir spy (Windows reads USERPROFILE).
function useTempHome(prefix: string, restoreMocks = true) {
  const s = { home: '', convRoot: '' };
  let prevHome: string | undefined; let prevProfile: string | undefined;
  beforeAll(() => {
    s.home = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    prevHome = process.env.HOME; prevProfile = process.env.USERPROFILE;
    process.env.HOME = s.home; process.env.USERPROFILE = s.home;
  });
  afterAll(() => {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevProfile;
  });
  beforeEach(async () => {
    s.convRoot = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}store-`));
    await startConversationStore({ conversationsRoot: s.convRoot, projectsDir: path.join(s.home, '.claude', 'projects'),
      topicsDir: path.join(s.home, '.claude', 'topics'), device: 'test-device' });
  });
  afterEach(() => {
    stopConversationStore(); if (restoreMocks) vi.restoreAllMocks();
    try { fs.rmSync(s.convRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }); } catch { /* best-effort */ }
  });
  return s;
}

describe('reopening a conversation (admission and the sync lease)', () => {
  it('a bundled plugin cannot be uninstalled from a window, any other can', async () => {
    const uninstall = vi.fn().mockResolvedValue({ type: 'plugin' });
    const run = (id: string) => wire({ manager: { broadcastReloadPlugins: vi.fn() }, skills: { configStore: { getPackages: vi.fn(() => ({})) },
      install: vi.fn(), installMany: vi.fn(), ensureBundledPluginsInstalled: vi.fn(), ensureMigrated: vi.fn(), uninstall,
      resolveUninstallTarget: vi.fn().mockResolvedValue(id) } }).handler('skills:uninstall')({}, { id });
    expect(await run('wecoded-themes-plugin')).toMatchObject({ ok: false, type: 'plugin' });
    expect(uninstall).not.toHaveBeenCalled();
    await run('some-other-plugin');
    expect(uninstall).toHaveBeenCalledWith('some-other-plugin', expect.any(Function));
  });

  it('a handoff to another computer keeps the lease until the old Claude Code process has really exited', async () => {
    const { TranscriptWatcher } = await import('../src/main/transcript-watcher');
    const source = path.join(os.tmpdir(), 'observed', 'c1.jsonl');
    const watcher = vi.spyOn(TranscriptWatcher.prototype, 'pageSourceFor').mockReturnValue({ jsonlPath: source, subagentsDir: '', startOffset: 0, cwd: '/tmp' });
    try {
      const info = { id: 'desktop-c1', provider: 'claude', cwd: '/tmp', status: 'active' };
      let exitStop!: () => void;
      const stopPending = new Promise<void>((resolve) => { exitStop = resolve; });
      const { state, manager: lm } = liveManager(info);
      const manager: any = { ...lm, listSessions: vi.fn(() => state.live ? [state.live] : []), destroySession: vi.fn(() => true),
        on: vi.fn(), sendInput: vi.fn(() => true), resizeSession: vi.fn(),
        stopSessionForHandoff: vi.fn(async () => { await stopPending; state.live = undefined;
          for (const exit of exitHandlers(manager)) exit(info.id);
          return { status: 'stopped' as const };
        }) };
      const release = vi.fn(async () => {});
      const l = lease(vi.fn(async () => ({ ok: true })), release, { deviceId: 'sender' });
      const { handler } = wire({ managerObj: manager, lease: l });
      await handler('session:create')(E1, resumeOpts('c1'));
      l.setHolderTakeover.mock.calls[0][0]('c1', { deviceId: 'requester', device: 'Other' }, '88e7c065-15db-43d5-8576-00d13b145c8a');
      await vi.waitFor(() => expect(manager.stopSessionForHandoff).toHaveBeenCalledWith(info.id));
      expect(release).not.toHaveBeenCalled();
      exitStop();
      await vi.waitFor(() => expect(release).toHaveBeenCalledWith('c1'));
      expect(manager.destroySession).not.toHaveBeenCalled();
    } finally { watcher.mockRestore(); }
  });

  it.each(['stops', 'fails'])('a reopen right after a native chat exits waits for the old writer, which %s', async (outcome) => {
    const { NativeSessionHost } = await import('../src/main/harness/native-session-host');
    let finish!: () => void;
    const stop = new Promise<void>((resolve, reject) => { finish = () => outcome === 'fails' ? reject(new Error('writer still appending')) : resolve(); });
    const destroy = vi.spyOn(NativeSessionHost.prototype, 'destroy').mockImplementation(() => stop);
    try {
      const info = { id: 'native-c1', provider: 'native', cwd: '/tmp', status: 'active' };
      const acquire = vi.fn(async () => ({ ok: true }));
      const release = vi.fn(async () => {});
      const { handler, manager } = wire({ manager: { createSession: vi.fn(() => ({ ...info, provider: 'claude' })) }, lease: lease(acquire, release) });
      const open = handler('session:create');
      await open(E1, resumeOpts(info.id));
      acquire.mockClear();
      [...exitHandlers(manager)].reverse()[0](info.id);
      const retry = open(E1, resumeOpts(info.id));
      expect(release).not.toHaveBeenCalled();
      expect(acquire).not.toHaveBeenCalled();
      finish();
      if (outcome === 'fails') {
        await expect(retry).rejects.toThrow();
        expect(release).not.toHaveBeenCalled();
      } else {
        await expect(retry).resolves.toMatchObject({ id: info.id });
        expect(release).toHaveBeenCalledBefore(acquire);
      }
    } finally { finish(); destroy.mockRestore(); }
  });

  it('releases the lease when Claude Code ends before opening finishes, and when the window closes first', async () => {
    const info = { id: 'desktop-c1', provider: 'claude', cwd: '/tmp', status: 'active' };
    let live: any;
    const manager: any = { getSession: vi.fn(() => live), listSessions: vi.fn(() => []), destroySession: vi.fn(() => true),
      on: vi.fn(), sendInput: vi.fn(), resizeSession: vi.fn(),
      createSession: vi.fn(() => { live = info; queueMicrotask(() => { live = undefined; for (const exit of exitHandlers(manager)) exit(info.id); }); return info; }) };
    const release = vi.fn(async () => {});
    const reasonOf = (p: Promise<unknown>) => p.then(() => 'did not reject', (e: Error) => e.message);
    const endedReason = await reasonOf(wire({ managerObj: manager, lease: lease(undefined, release) }).handler('session:create')(E1, resumeOpts('c1')));
    expect(endedReason).toMatch(/ended/);
    expect(release).toHaveBeenCalledWith('c1');

    let closed = false;
    const release2 = vi.fn(async () => {});
    const w = wire({ manager: { createSession: vi.fn(() => ({ id: 'live', provider: 'claude', cwd: '/tmp', status: 'active' })) },
      lease: lease(vi.fn(async () => { closed = true; return { ok: true }; }), release2) });
    const closedReason = await reasonOf(w.handler('session:create')({ sender: { id: 1, isDestroyed: () => closed } }, resumeOpts('c1')));
    expect(closedReason).toMatch(/window/i);
    expect(closedReason).not.toBe(endedReason); // the two causes read differently
    expect(w.manager.createSession).not.toHaveBeenCalled();
    expect(release2).toHaveBeenCalledWith('c1');
  });

  it.each(['exit', 'failed teardown'])('never frees a lease a native writer may still hold: %s during startup', async (scenario) => {
    const { NativeSessionHost } = await import('../src/main/harness/native-session-host');
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const createNative = vi.spyOn(NativeSessionHost.prototype, 'create').mockImplementation(async () => { await gate; if (scenario === 'failed teardown') throw new Error('startup failed'); return undefined as never; });
    const destroyNative = vi.spyOn(NativeSessionHost.prototype, 'destroy').mockImplementation(async () => {
      if (scenario === 'failed teardown') throw new Error('teardown failed');
    });
    try {
      const info = { id: 'native-c1', provider: 'native', cwd: '/tmp', status: 'active' };
      const { state, manager: lm } = liveManager(info);
      const release = vi.fn(async () => {});
      const { handler, manager } = wire({ manager: { ...lm, destroySession: vi.fn(() => { state.live = undefined; return true; }) }, lease: lease(undefined, release) });
      const opening = handler('session:create')(E1, { provider: 'native', resumeSessionId: info.id, cwd: '/tmp', name: 'Resume', skipPermissions: false,
        binding: { providerId: 'test', modelId: 'test' } });
      await vi.waitFor(() => expect(createNative).toHaveBeenCalled());
      if (scenario === 'exit') { state.live = undefined; for (const exit of exitHandlers(manager)) exit(info.id); }
      finish();
      await expect(opening).rejects.toThrow(scenario === 'exit' ? /ended/ : 'teardown failed');
      expect(destroyNative).toHaveBeenCalledWith(info.id);
      if (scenario === 'exit') expect(release).toHaveBeenCalledWith(info.id);
      else { expect(manager.destroySession).not.toHaveBeenCalled(); expect(release).not.toHaveBeenCalled(); }
    } finally { finish(); createNative.mockRestore(); destroyNative.mockRestore(); }
  });

  it('a lease held elsewhere stops the reopen before anything is created', async () => {
    const acquire = vi.fn(async () => ({ ok: false, holder: { device: 'Other computer' } }));
    const release = vi.fn(async () => {});
    const { handler, manager } = wire({ lease: lease(acquire, release) });
    expect(await handler('session:create')(E1, resumeOpts('c1'))).toEqual({ status: 'lease-denied', device: 'Other computer' });
    expect(acquire).toHaveBeenCalledWith('c1');
    expect(manager.createSession).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
  });

  it.each([{ from: 1, kind: 'main' }, { from: 2, kind: 'main' }, { from: 3, kind: 'buddy' }])('focuses an existing writer from $kind window $from, but not a new buddy session', async ({ from, kind }) => {
    const { webContents } = await import('electron');
    const ownerContents = { id: 1, send: vi.fn() };
    vi.mocked(webContents.fromId).mockReturnValue(ownerContents as any);
    const info = { id: 'c1', cwd: '/tmp', provider: 'claude', status: 'active' };
    const registry = { on: vi.fn(), assignSession: vi.fn(), getOwner: vi.fn(() => 1), getKind: vi.fn(() => kind), getLeaderId: vi.fn(() => 1) };
    const { handler, manager } = wire({ manager: liveManager(info).manager, registry });
    const create = handler('session:create');
    expect(await create({ sender: { id: kind === 'buddy' ? from : 1 } }, resumeOpts('c1'))).toBe(info);
    expect(ownerContents.send).not.toHaveBeenCalled();
    const again = await create({ sender: { id: from } }, resumeOpts('c1'));
    expect(again).toMatchObject({ ...info, reused: true });
    expect((again as any).elsewhere).toBe(from === 1 ? undefined : true);
    expect(ownerContents.send).toHaveBeenCalledWith('session:focus-request', info.id);
    expect(manager.createSession).toHaveBeenCalledOnce();
    expect(registry.assignSession).toHaveBeenCalledOnce();
  });

  it.each([1, 0])('a Claude chat ending with code %i tells the screen what Resume needs only when it crashed', async (code) => {
    const info = { id: 'desk-1', provider: 'claude', cwd: '/tmp/my.project', status: 'active' };
    const { handler, manager, window } = wire({ manager: { createSession: vi.fn(() => info) } });
    const heard = (name: string, ...args: unknown[]) => { for (const [, cb] of manager.on.mock.calls.filter((c: any) => c[0] === name)) cb(...args); };
    await handler('session:create')(E1, resumeOpts('c1', { cwd: info.cwd }));
    heard('session-created', info);
    heard('session-exit', info.id, code, 'claude');
    expect(window.webContents.send.mock.calls.find((c: any) => c[0] === 'session:destroyed')!.slice(1)).toEqual(code === 0 ? [info.id, 0, undefined, 'c1']
      : [info.id, 1, { claudeSessionId: 'c1', projectSlug: '-tmp-my-project', projectPath: '/tmp/my.project' }, 'c1']);
  });

  it('starts no Claude chat without Claude Code, and asks only for Claude chats', async () => {
    const ensureClaudeCode = vi.fn(async () => { throw new Error('not installed'); });
    const { handler, manager } = wire({ manager: { createSession: vi.fn(() => ({ id: 'sh1', provider: 'shell', cwd: '/tmp', status: 'active' })), ensureClaudeCode } });
    const open = handler('session:create');
    await expect(open(E1, resumeOpts('c-missing'))).rejects.toThrow('not installed');
    expect(manager.createSession).not.toHaveBeenCalled();
    await open(E1, { name: 'n', cwd: '/tmp', skipPermissions: false, provider: 'shell' });
    expect(ensureClaudeCode).toHaveBeenCalledTimes(1);
  });

  it('releases a closed native chat\'s handoff pin once its writer has stopped', async () => {
    const { NativeSessionHost } = await import('../src/main/harness/native-session-host');
    let finish!: () => void;
    const stop = new Promise<void>((resolve) => { finish = resolve; });
    const destroy = vi.spyOn(NativeSessionHost.prototype, 'destroy').mockImplementation(() => stop);
    try {
      const { manager } = wire({ lease: lease() });
      handoffEnded.length = 0;
      for (const exit of exitHandlers(manager)) exit('native-closed', 0, 'native');
      expect(handoffEnded).toEqual([]); // not before the writer has stopped
      finish();
      await vi.waitFor(() => expect(handoffEnded).toContain('native-closed'));
    } finally { finish(); destroy.mockRestore(); }
  });

  it('a phone reopening a conversation already open on the desktop gets that session, not a second one', async () => {
    const { RemoteServer } = await import('../src/main/remote-server');
    const info = { id: 'c3', cwd: '/tmp', provider: 'claude', status: 'active' };
    const { state, manager: lm } = liveManager(info);
    const manager = Object.assign(new EventEmitter(), { ...lm, listSessions: vi.fn(() => (state.live ? [state.live] : [])),
      destroySession: vi.fn(() => true), sendInput: vi.fn(), resizeSession: vi.fn() });
    const server: any = new RemoteServer(manager as any, Object.assign(new EventEmitter(), { respond: vi.fn(() => true) }) as any,
      { enabled: true, port: 9900, passwordHash: null, toSafeObject: () => ({}) } as any);
    const { handler } = wire({ managerObj: manager, remoteServer: server });
    expect(await handler('session:create')(E1, resumeOpts('c3'))).toBe(info);
    const sent: any[] = [];
    await server.handleMessage({ ws: { readyState: 1, send: (raw: string) => sent.push(JSON.parse(raw)) } },
      JSON.stringify({ type: 'session:create', id: 'p1', payload: { name: 'x', cwd: '/tmp', skipPermissions: false, resumeSessionId: 'c3' } }));
    expect(sent[0].payload).toMatchObject({ id: 'c3', reused: true });
    expect(manager.createSession).toHaveBeenCalledOnce();
  });

  // A registry that names no owner for a session a phone opened; a desktop reopen must ask the primary window (only while it lives) to select it.
  // The leader window (id 7) never lists it and must not be raised.
  it.each([{ mainClosed: false }, { mainClosed: true }])('an ownerless reopened writer focuses the primary window only while it is open (closed: $mainClosed)', async ({ mainClosed }) => {
    const { webContents, BrowserWindow } = await import('electron');
    const leaderContents = { send: vi.fn() };
    vi.mocked(webContents.fromId).mockReset();
    vi.mocked(webContents.fromId).mockImplementation((id: number) => (id === 7 ? leaderContents : undefined) as any);
    const focus = vi.fn();
    (BrowserWindow as any).fromWebContents = vi.fn(() => ({ focus, show: vi.fn(), isMinimized: () => false }));
    const info = { id: 'c2', cwd: '/tmp', provider: 'claude', status: 'active' };
    const registry = { on: vi.fn(), assignSession: vi.fn(), getOwner: vi.fn(() => undefined), getKind: vi.fn(() => 'main'), getLeaderId: vi.fn(() => 7) };
    const mainSend = vi.fn();
    const { handler, manager } = wire({ manager: liveManager(info).manager, registry, remoteServer: remoteStub(),
      window: { webContents: { send: mainSend }, isDestroyed: () => mainClosed } });
    expect(await phoneCreate(resumeOpts('c2'))).toBe(info);
    // the primary window is given the phone's chat, so closing it asks and its notices are right
    expect(registry.assignSession).toHaveBeenCalledWith('c2', 7);
    mainSend.mockClear();
    expect(await handler('session:create')(E1, resumeOpts('c2'))).toMatchObject({ ...info, reused: true });
    expect(mainSend.mock.calls.filter((c) => c[0] === 'session:focus-request')).toEqual(mainClosed ? [] : [['session:focus-request', 'c2']]);
    expect(leaderContents.send).not.toHaveBeenCalled();
    expect(focus).toHaveBeenCalledTimes(mainClosed ? 0 : 1);
    expect(manager.createSession).toHaveBeenCalledOnce();
  });
});

describe('resuming a native conversation whose saved data is gone or unreadable', () => {
  const t = useTempHome('yc-refusal-');
  const RESUME_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const nativeInfo = (cwd = '/tmp') => ({ id: RESUME_ID, name: 'Resuming…', cwd, status: 'active', provider: 'native' });
  const resume = (handler: any, cwd?: string, extra: object = {}) =>
    handler('session:create')(E1, { provider: 'native', resumeSessionId: RESUME_ID, cwd, name: 'Resuming…', skipPermissions: false, ...extra });
  // An existing but EMPTY transcript: it exists, yet gives no readable header.
  const emptyTranscript = () => {
    const folder = path.join(t.home, '.youcoded', 'sessions', nativeStoreSlug(t.home));
    fs.mkdirSync(folder, { recursive: true });
    const file = path.join(folder, `${RESUME_ID}.jsonl`);
    fs.writeFileSync(file, '');
    return file;
  };
  const reasonOf = (p: Promise<unknown>) => p.then(() => { throw new Error('expected a refusal'); }, (e: Error) => e.message);

  it('each cause gets its own refusal, the dead session is torn down, and Welcome back forgets it', async () => {
    const store = fakeWelcomeStore();
    const projDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-refusal-proj-'));
    const file = emptyTranscript();
    const reasons: Record<string, string> = {};
    try {
      // No record in the store yet: the transcript exists but has no readable header (with and without a model to start fresh with).
      const w = wire({ manager: { createSession: vi.fn(() => nativeInfo(t.home)) }, welcomeBack: store });
      reasons.unreadable = await reasonOf(resume(w.handler, t.home));
      expect(w.manager.destroySession).toHaveBeenCalledWith(RESUME_ID);
      // WHY: the fallback branch once created a fresh session whenever a binding was given, appending a SECOND header.
      expect(await reasonOf(resume(w.handler, '/nonexistent-cwd', { binding: { providerId: 'openrouter', modelId: 'm' } }))).toBe(reasons.unreadable);
      expect(fs.readFileSync(file, 'utf8')).toBe('');
      // No record, no transcript, no binding.
      fs.rmSync(file, { force: true });
      reasons.missing = await reasonOf(resume(w.handler, '/nonexistent-cwd'));
      // A record whose folder resolves, but the transcript is not on this device.
      await getConversationStore()!.upsert({ provider: 'native', id: RESUME_ID, projectName: path.basename(projDir), originalPath: projDir });
      reasons.notSynced = await reasonOf(resume(w.handler, '/nonexistent-cwd'));
      expect(reasons.notSynced).not.toContain(path.basename(projDir)); // the folder is here: it is the transcript that is missing
      // A record pointing at a folder that is nowhere on this device.
      await getConversationStore()!.upsert({ provider: 'native', id: RESUME_ID, projectName: 'no-such-project-anywhere', originalPath: '/definitely/not/here' });
      reasons.noFolder = await reasonOf(resume(w.handler, '/nonexistent-cwd'));
      expect(reasons.noFolder).toContain('no-such-project-anywhere'); // names the folder it could not find
      expect(w.manager.destroySession).toHaveBeenCalledTimes(5);
      // A resume is tracked as open at creation; a refused one must be untracked or Welcome back re-offers a phantom.
      expect(store.track).toHaveBeenCalledWith(RESUME_ID, RESUME_ID, 'native', false, expect.any(String), undefined);
      expect(store.untrack).toHaveBeenCalledWith(RESUME_ID);
      expect(new Set(Object.values(reasons)).size).toBe(4);
    } finally { fs.rmSync(file, { force: true }); fs.rmSync(projDir, { recursive: true, force: true }); }
  });

  it('a session a phone creates runs the same native start and the same refusal; "No folder" lands in the app-owned empty folder', async () => {
    const w = wire({ remoteServer: remoteStub(),
      manager: { createSession: vi.fn((o: any) => ({ id: 'ghost-native-2', name: 'x', cwd: o.cwd, status: 'active', provider: o.provider ?? 'claude' })) } });
    await expect(phoneCreate({ provider: 'native', resumeSessionId: 'ghost-native-2', cwd: '/tmp', name: 'x', skipPermissions: false })).rejects.toThrow();
    expect(w.manager.createSession).toHaveBeenCalledOnce();
    expect(w.manager.destroySession).toHaveBeenCalledWith('ghost-native-2');
    const { NO_FOLDER_CWD, NO_FOLDER_DIR_NAME } = await import('../src/shared/no-folder');
    await phoneCreate({ name: 'x', cwd: NO_FOLDER_CWD, skipPermissions: false });
    const cwd = (w.manager.createSession as any).mock.calls[1][0].cwd;
    expect(cwd).not.toBe(NO_FOLDER_CWD);
    expect(cwd.endsWith(NO_FOLDER_DIR_NAME)).toBe(true);
  });
});

describe('starting a new conversation', () => {
  // The folder list is ordered by last use and only a start that really produced a session counts.
  it('notes the folder as used only after a real session exists', async () => {
    const folders = await import('../src/main/folders-service');
    const noted = vi.spyOn(folders, 'noteFolderUsed').mockImplementation(() => {});
    try {
      const good = setup({ createSession: vi.fn(() => ({ id: 'new-1', name: 'x', cwd: '/tmp/proj', status: 'active', provider: 'claude' })) });
      await good.handler('session:create')(E1, { name: 'x', cwd: '/tmp/proj', skipPermissions: false });
      await vi.waitFor(() => expect(noted).toHaveBeenCalledWith('/tmp/proj'));
      noted.mockClear();
      const empty = setup({ createSession: vi.fn(() => ({ id: '', name: 'x', cwd: '/tmp/proj', status: 'active', provider: 'claude' })) }); // a start that produced no usable id
      await empty.handler('session:create')(E1, { name: 'x', cwd: '/tmp/proj', skipPermissions: false }).catch(() => {});
      // settle: nothing more can arrive after the start's own promise chain has run
      await new Promise((r) => setTimeout(r, 50));
      expect(noted).not.toHaveBeenCalled();
    } finally { noted.mockRestore(); }
  });
});

describe('resuming a Claude Code conversation names the pill', () => {
  const t = useTempHome('yc-cc-title-', false);
  const CONV = '11111111-2222-3333-4444-555555555555';
  beforeEach(() => {
    const dir = path.join(t.home, '.claude', 'projects', ccProjectSlug(t.home));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${CONV}.jsonl`), JSON.stringify({
      type: 'user', promptId: 'p1', timestamp: '2026-09-24T12:00:00.000Z', sessionId: CONV,
      message: { role: 'user', content: 'what did we decide about the scroll bug' },
    }) + '\n');
  });

  it.each([
    ['the stored title', 'Scroll bug decision', true],
    ['the opening words, when no title is stored', 'what did we decide about the scroll bug', false],
  ])('uses %s', async (_n, expected, stored) => {
    if (stored) await getConversationStore()!.upsert({ provider: 'claude', id: CONV, projectName: path.basename(t.home), originalPath: t.home, title: expected });
    const { handler, window } = setup({
      createSession: vi.fn(() => ({ id: 'desktop-cc-1', name: 'Resuming...', cwd: t.home, status: 'active', provider: 'claude' })),
    });
    await handler('session:create')(E1, { provider: 'claude', resumeSessionId: CONV, cwd: t.home, name: 'Resuming...', skipPermissions: false });
    const renamed = () => (window.webContents.send.mock.calls as any[][])
      .filter((c) => c[0] === 'session:renamed' && c[1] === 'desktop-cc-1').map((c) => c[2]);
    await vi.waitFor(() => expect(renamed()).toEqual([expected]));
  });

  // A crashed chat keeps its tab, so its tags and note belong to the conversation, never to the tab's id.
  const crash = async (opts: Record<string, unknown>) => {
    let live: any;
    const { handler, manager } = setup({
      createSession: vi.fn(() => (live = { id: 'desktop-cc-1', name: 'x', cwd: t.home, status: 'active', provider: 'claude' })),
      getSession: vi.fn(() => live),
    });
    await handler('session:create')(E1, { provider: 'claude', cwd: t.home, name: 'x', skipPermissions: false, ...opts });
    live = undefined;
    for (const exit of exitHandlers(manager)) exit('desktop-cc-1', 1, 'claude');
    return (channel: string, payload: object) => handler(channel)(E1, { sessionId: 'desktop-cc-1', ...payload });
  };
  const record = (id: string) => path.join(t.convRoot, 'claude', `${id}.json`);

  it('tells the screen a terminal cannot be noted or tagged', async () => {
    const { handler } = setup({ getSession: vi.fn(() => ({ id: 'desktop-cc-1', name: 'fish', cwd: t.home, status: 'active', provider: 'shell' })) });
    const meta = await handler('session:get-meta')(E1, { sessionId: 'desktop-cc-1' });
    expect(meta.supported).toBe(false);
    expect(meta.unsupportedReason).toBeTruthy();
  });

  it('saves a crashed chat\'s note on its conversation', async () => {
    const ask = await crash({ resumeSessionId: CONV });
    expect(await ask('session:set-note', { note: 'why it died' })).toEqual({ ok: true });
    expect((await ask('session:get-meta', {})).note).toBe('why it died');
    expect(fs.existsSync(record(CONV))).toBe(true);
    expect(fs.existsSync(record('desktop-cc-1'))).toBe(false);
  });

  it('refuses to save for a chat that crashed before it had a conversation', async () => {
    const ask = await crash({});
    expect((await ask('session:set-note', { note: 'n' })).ok).toBe(false);
    expect((await ask('session:set-tag', { tagId: 'tag_x', value: true })).ok).toBe(false);
    expect((await ask('session:set-flag', { flag: 'priority', value: true })).ok).toBe(false);
    expect((await ask('session:get-meta', {})).supported).toBe(false);
    expect(fs.existsSync(record('desktop-cc-1'))).toBe(false);
  });
});

describe('tags and pickers', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-tags-ipc-'));
    startTagRegistry({ tagsRoot: tmp }); // a real registry: the handlers short-circuit to {ok:false} without one
  });
  afterEach(() => { try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }); } catch { /* best-effort */ } });

  // Tag edits are copied into the chatsearch snapshot (ids to labels), so each real change must tell chatsearch to rebuild.
  it('renaming or deleting a tag tells chatsearch to rebuild; a refused update does not', async () => {
    const spy = vi.spyOn(conversationsService, 'emitConversationMetaChanged');
    const { handler } = wire();
    for (const [channel, label, args] of [
      ['tags:update', 'Old Label', (id: string) => ({ id, patch: { label: 'New Label' } })],
      ['tags:delete', 'Doomed Tag', (id: string) => ({ id })],
    ] as const) {
      const created = await handler('tags:create')({}, { label, color: 'tag-gray' });
      spy.mockClear();
      expect((await handler(channel)({}, args(created.tag.id))).ok).toBe(true);
      expect(spy).toHaveBeenCalledTimes(1);
    }
    spy.mockClear();
    expect((await handler('tags:update')({}, { id: 'tag_does_not_exist', patch: { label: 'New Label' } })).ok).toBe(false);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  // The paperclip picker must OPEN on all files everywhere: ANY filter list defaults the dialog to its first category on
  // Windows/Linux, and a lone '*' excludes extensionless files (Makefile) on Linux.
  it('the attachment picker passes no filters; the sound picker puts audio first and the wildcard last', async () => {
    const { dialog } = await import('electron');
    const options = async (channel: string) => {
      (dialog.showOpenDialog as any).mockResolvedValue({ canceled: true, filePaths: [] });
      await wire().handler(channel)({});
      return (dialog.showOpenDialog as any).mock.calls.at(-1)[1];
    };
    const files = await options('dialog:open-file');
    expect('filters' in files).toBe(false);
    expect(files.properties).toEqual(['openFile', 'multiSelections']);
    const sound = await options('dialog:open-sound');
    expect(sound.filters.at(-1)).toEqual({ name: 'All Files', extensions: ['*'] });
    expect(sound.filters[0]).not.toEqual(sound.filters.at(-1));
  });
});

// The 10 s status push: an unchanged payload is not re-sent, the tick idles while no window is visible and no phone is connected,
// and the first look afterwards (a focus, a phone connecting) pushes at once.
describe('status push: deduplicated, paused while nobody can see it, resumed on first look', () => {
  let usageJson: string | null;
  let restores: Array<{ mockRestore(): void }>;
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    // WHY pinned: a real update check landing mid-test changed the payload between two ticks.
    const { getUpdateService } = await import('../src/main/update-service');
    // WHY muted: a status change the shared update service announces pushes at once, audience or not (a "ready to restart"
    // must show right away). An earlier registration's check settling mid-test on a loaded machine was one push too many.
    // No test here is about that push.
    usageJson = null;
    const enoent = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    restores = [
      vi.spyOn(getUpdateService(), 'getUpdateStatus').mockReturnValue({ current: '0.0.0-test', latest: '0.0.0-test', update_available: false, download_url: null } as any),
      vi.spyOn(fs.promises, 'readFile').mockImplementation(async (p: any) => {
        if (String(p).endsWith('.usage-cache.json') && usageJson != null) return usageJson;
        throw enoent();
      }),
      vi.spyOn(fs.promises, 'stat').mockRejectedValue(enoent()),
      vi.spyOn(getUpdateService(), 'onStatusChange').mockReturnValue(() => {}),
    ];
  });
  afterEach(() => { restores.forEach((r) => r.mockRestore()); vi.useRealTimers(); });

  async function boot(clients?: () => number) {
    const win = { visible: true, webContents: { send: vi.fn() }, isDestroyed: () => false, isVisible() { return win.visible; }, isMinimized: () => false, on: vi.fn() };
    const listeners = new Set<(s: any) => void>(); // a SET like the real server: the status push and the per-session summary both listen
    const remoteServer = clients ? { ...remoteStub(), getClientCount: clients,
      onStatusChange: vi.fn((cb: (s: any) => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; }) } : undefined;
    wire({ window: win, remoteServer });
    const { app } = await import('electron');
    const focus = (app.on as any).mock.calls.filter((c: any[]) => c[0] === 'browser-window-focus').at(-1)[1] as () => void;
    return { win, remoteServer, focus, tick: () => vi.advanceTimersByTimeAsync(10_000),
      sends: () => win.webContents.send.mock.calls.filter((c: any[]) => c[0] === 'status:data').length,
      phoneConnects: () => { for (const l of [...listeners]) l({ clientCount: 1 }); } };
  }

  it('sends a changed payload once, skips ticks while hidden, and pushes the moment it is focused again', async () => {
    const { win, sends, tick, focus } = await boot();
    await tick();
    expect(sends()).toBe(1);
    await tick(); await tick();
    expect(sends()).toBe(1); // same files, same answer
    usageJson = '{"five_hour":{"used":1}}';
    await tick();
    expect(sends()).toBe(2);
    win.visible = false;
    usageJson = '{"five_hour":{"used":2}}';
    await tick(); await tick();
    expect(sends()).toBe(2); // changed on disk, but nobody can see a status bar
    win.visible = true;
    focus();
    await vi.advanceTimersByTimeAsync(0);
    expect(sends()).toBe(3); // right away, not after the next tick
    focus();
    await vi.advanceTimersByTimeAsync(0);
    expect(sends()).toBe(3); // a focus with no missed tick behind it pushes nothing
  });

  it('says whether the first-use notice for Antigravity is still to be accepted', async () => {
    const { win, tick } = await boot();
    await tick();
    const pushed = win.webContents.send.mock.calls.filter((c: any[]) => c[0] === 'status:data').at(-1)![1];
    expect(pushed.agyNotice).toEqual({ needed: true, plugin: true });
  });

  it('a connected phone counts as an audience and gets the missed push; remote:status always reports a client count', async () => {
    let clients = 0;
    const { win, sends, tick, phoneConnects, remoteServer } = await boot(() => clients);
    win.visible = false;
    await tick();
    expect(sends()).toBe(0);
    clients = 1;
    phoneConnects();
    await vi.advanceTimersByTimeAsync(0);
    expect(sends()).toBe(1);
    expect(remoteServer!.broadcastStatusData).toHaveBeenCalledTimes(1);
    usageJson = '{"five_hour":{"used":3}}';
    await tick(); // window still hidden: the phone keeps the tick alive
    expect(sends()).toBe(2);
    const { handler } = wire({ remoteConfig: { keepAwakeHours: 0, port: 9900, toSafeObject: () => ({}) } });
    expect(await handler('remote:status')({})).toMatchObject({ state: 'stopped', port: 0, clientCount: 0 });
  });
});

// Native sessions are real Conversation Store records: write then read the SAME value back through BOTH session:get-meta AND
// session:browse, so a write that silently lands in the WRONG bucket cannot pass.
describe('tagging and flagging conversations through the real store', () => {
  const NATIVE_ID = '11111111-2222-3333-4444-555555555555';
  const CC_ID = '99999999-8888-7777-6666-555555555555';
  const STORE_ONLY_ID = '22222222-3333-4444-5555-666666666666'; // a store record but NO ~/.youcoded/sessions file
  const t = useTempHome('yc-meta-parity-');
  beforeEach(() => {
    const slugDir = path.join(t.home, '.youcoded', 'sessions', 'test-project');
    fs.mkdirSync(slugDir, { recursive: true });
    fs.writeFileSync(path.join(slugDir, `${NATIVE_ID}.jsonl`),
      JSON.stringify({ v: 1, sessionId: NATIVE_ID, harnessId: 'assistant', cwd: '/tmp/test-project', createdAt: Date.now() }) + '\n');
  });
  const call = (handler: (c: string) => any, channel: string, payload: object) => handler(channel)(E1, payload);
  const rec = (bucket: string, id = STORE_ONLY_ID) => path.join(t.convRoot, bucket, `${id}.json`);

  it('browse with includeOpen names the open chat to switch to', async () => {
    const { handler } = setup({ listSessions: vi.fn(() => [{ id: NATIVE_ID, provider: 'native' }]) });
    const rows = await handler('session:browse')(E1, { includeOpen: true });
    expect(rows.find((r: any) => r.sessionId === NATIVE_ID)).toMatchObject({ open: true, openSessionId: NATIVE_ID });
    expect((await handler('session:browse')()).some((r: any) => r.sessionId === NATIVE_ID)).toBe(false);
  });

  it('a native conversation keeps its tag, note and flag in the native bucket, and announces a change only once it is saved', async () => {
    const { handler, window } = setup();
    let tagSavedAtBroadcast: boolean | null = null;
    (window.webContents.send as any).mockImplementation((channel: string) => {
      if (channel !== 'session:meta-changed') return;
      // The handler already AWAITED the write: reading the file here proves the record landed BEFORE the broadcast.
      try { tagSavedAtBroadcast = !!JSON.parse(fs.readFileSync(rec('native', NATIVE_ID), 'utf8'))?.flags?.['tag:tag_physics']?.value; } catch { tagSavedAtBroadcast = false; }
    });
    // The note goes first: it must CREATE the record in the native bucket itself (a later write would only update an existing one).
    expect(await call(handler, 'session:set-note', { sessionId: NATIVE_ID, note: 'debugging the spinner regex' })).toEqual({ ok: true });
    expect(await call(handler, 'session:set-tag', { sessionId: NATIVE_ID, tagId: 'tag_physics', value: true })).toEqual({ ok: true });
    expect(tagSavedAtBroadcast).toBe(true);
    expect(await call(handler, 'session:set-flag', { sessionId: NATIVE_ID, flag: 'priority', value: true })).toEqual({ ok: true });
    expect(await call(handler, 'session:get-meta', { sessionId: NATIVE_ID })).toMatchObject({ tags: ['tag_physics'], note: 'debugging the spinner regex', supported: true, flags: { priority: true } });
    const row = (await handler('session:browse')()).find((r: any) => r.sessionId === NATIVE_ID);
    expect(row).toMatchObject({ provider: 'native', tags: ['tag_physics'], flags: { priority: true } });
  });

  // A native record can exist in the store WITHOUT a local sessions file (synced from a peer). It was once tagged 'claude' and
  // SEEDED a claude/<id>.json phantom that syncs out and shadows the real native record.
  it('a conversation synced from another computer is written to the native bucket, never a claude phantom', async () => {
    const { handler } = setup();
    await getConversationStore()!.upsert({ id: STORE_ONLY_ID, provider: 'native', lastActive: new Date().toISOString(),
      title: 'synced native session', transcriptRef: `native/transcripts/test-project/${STORE_ONLY_ID}.jsonl` });
    expect(await call(handler, 'session:set-tag', { sessionId: STORE_ONLY_ID, tagId: 'tag_physics', value: true })).toEqual({ ok: true });
    expect(await call(handler, 'session:set-note', { sessionId: STORE_ONLY_ID, note: 'peer-synced note' })).toEqual({ ok: true });
    expect(JSON.parse(fs.readFileSync(rec('native'), 'utf8'))).toMatchObject({ flags: { 'tag:tag_physics': { value: true } }, note: 'peer-synced note' });
    expect(fs.existsSync(rec('claude'))).toBe(false);
    expect(await call(handler, 'session:get-meta', { sessionId: STORE_ONLY_ID })).toMatchObject({ tags: ['tag_physics'], supported: true });
  });

  it('Claude Code conversations still flag fine, a live one with no hook mapping yet does not report a failure, and a typo is a typo', async () => {
    // Read BEFORE any write: a conversation with no record yet takes a different path than one with a record.
    expect((await call(setup().handler, 'session:get-meta', { sessionId: CC_ID })).supported).toBe(true);
    expect((await call(setup().handler, 'session:set-flag', { sessionId: CC_ID, flag: 'complete', value: true })).ok).toBe(true);
    // The phantom-record gate skips the WRITE for a live CC session with no mapping yet; the flag re-applies at SessionStart,
    // so the renderer must not see a failure and revert.
    const live = setup({ getSession: vi.fn(() => ({ id: CC_ID, name: 'live', cwd: '/tmp', status: 'active' })) });
    const res = await call(live.handler, 'session:set-flag', { sessionId: CC_ID, flag: 'priority', value: true });
    expect(res.ok).toBe(true);
    expect(res.unsupported).toBeUndefined();
    const typo = await call(setup().handler, 'session:set-flag', { sessionId: NATIVE_ID, flag: 'bogus', value: true });
    expect(typo).toMatchObject({ ok: false, error: expect.stringContaining('bogus') });
    expect(typo.unsupported).toBeUndefined();
  });
});

// Each Welcome back hook against a fake store (welcome-back-memory.test.ts covers the store itself): these prove the handlers call it
// at the right moments with the right ids.
describe('Welcome back tracking hooks', () => {
  const claudeManager = (id: string) => ({ createSession: vi.fn(() => ({ id, provider: 'claude', cwd: '/tmp', status: 'active' })) });
  // The LAST 'hook-event' listener is the remap one (the first is a status-push trigger not under test).
  const lastHookEvent = (hookRelay: any) => (hookRelay.on as any).mock.calls.findLast((c: any) => c[0] === 'hook-event')![1] as any;

  it('a chat dropped with its closed window is tracked again when reopened', async () => {
    const { untrackClosedChat } = await import('../src/main/app-signals');
    const store = fakeWelcomeStore();
    const { handler } = wire({ manager: claudeManager('desk-1'), welcomeBack: store });
    await handler('session:create')(E1, resumeOpts('conv-1'));
    expect(store.track).toHaveBeenCalledTimes(1);
    untrackClosedChat('desk-1');
    expect(store.untrack).toHaveBeenCalledWith('desk-1');
    await handler('session:create')(E1, resumeOpts('conv-2'));
    expect(store.track).toHaveBeenCalledTimes(2);
  });

  it('a resumed session is tracked at creation; only the explicit X (window or phone) untracks, a failed close does not', async () => {
    const store = fakeWelcomeStore();
    const { handler, manager } = wire({ manager: claudeManager('desktop-r1'), welcomeBack: store });
    await handler('session:create')(E1, resumeOpts('conv-1'));
    expect(store.track).toHaveBeenCalledWith('desktop-r1', 'conv-1', 'claude', false, expect.any(String), undefined);
    // An ordinary exit calls destroySession directly and must NOT untrack: a crash or quit leaves it tracked.
    manager.destroySession('desktop-d1');
    expect(store.untrack).not.toHaveBeenCalled();
    await handler('session:destroy')({}, { sessionId: 'desktop-d1' });
    expect(store.untrack).toHaveBeenCalledWith('desktop-d1');
    const destroy = (id: string) => findChannel('session:destroy')!.handler({ sessionId: id }, phone);
    expect(await destroy('desktop-p1')).toBe(true);
    expect(store.untrack).toHaveBeenCalledWith('desktop-p1');
    store.untrack.mockClear();
    (manager.destroySession as any).mockReturnValueOnce(false);
    expect(await destroy('desktop-p2')).toBe(false);
    expect(store.untrack).not.toHaveBeenCalled();
  });

  // The chips' running list (main/running-work-tracker.ts): the hook, the end notice and the exit all have to reach it.
  it('a Claude Code hook reaches the running-work list, an end notice takes a command off, and an exit forgets it', async () => {
    const { TranscriptWatcher } = await import('../src/main/transcript-watcher');
    const { SessionLiveFacts } = await import('../src/main/session-live');
    const listeners: Record<string, Array<(...args: any[]) => void>> = {};
    const onSpy = vi.spyOn(TranscriptWatcher.prototype, 'on').mockImplementation(function (this: any, event: string | symbol, cb: any) {
      (listeners[event as string] ??= []).push(cb);
      return this;
    } as any);
    const said = vi.spyOn(SessionLiveFacts.prototype, 'runningWork').mockImplementation(() => {});
    const ids = () => said.mock.calls.at(-1)?.[1].items.map((i) => i.id);
    try {
      const hookRelay = { on: vi.fn(), start: vi.fn() };
      const info = { id: 'w1', provider: 'claude', cwd: '/tmp', status: 'active' };
      const { handler, manager } = wire({ manager: { createSession: vi.fn(() => info), getSession: vi.fn(() => info), listSessions: vi.fn(() => [info]), on: vi.fn() }, hookRelay });
      await handler('session:create')(E1, { name: 'New', cwd: '/tmp', skipPermissions: false });
      const hook = lastHookEvent(hookRelay);
      const launched = (id: string) => hook({ sessionId: 'w1', payload: { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: {}, tool_response: { backgroundTaskId: id } } });
      launched('c1'); launched('c2');
      expect(ids()).toEqual(['c1', 'c2']);
      listeners['transcript-event'][0]({ type: 'background-task', sessionId: 'w1', uuid: 'n', timestamp: 1, data: { backgroundTask: { taskIds: ['c1'], status: 'completed' } } });
      expect(ids()).toEqual(['c2']);
      for (const c of (manager as any).on.mock.calls) if (c[0] === 'session-exit') c[1]('w1', 0);
      launched('c3');
      expect(ids()).toEqual(['c3']);
    } finally { onSpy.mockRestore(); said.mockRestore(); }
  });

  it('the first user message tracks a brand-new session once; a /clear rotation updates the remembered conversation id', async () => {
    const { TranscriptWatcher } = await import('../src/main/transcript-watcher');
    const listeners: Record<string, Array<(...args: any[]) => void>> = {};
    const onSpy = vi.spyOn(TranscriptWatcher.prototype, 'on').mockImplementation(function (this: any, event: string | symbol, cb: any) {
      (listeners[event as string] ??= []).push(cb);
      return this;
    } as any); // WHY cast: a `this`-returning stub cannot satisfy the EventEmitter overload
    try {
      const hookRelay = { on: vi.fn(), start: vi.fn() };
      const store = fakeWelcomeStore();
      // The hook belongs to a chat that is running; one for a closed chat is ignored.
      const running = { id: 'desktop-c2', provider: 'claude', cwd: '/tmp', status: 'active' };
      const { handler } = wire({ manager: { ...claudeManager('desktop-c2'), getSession: vi.fn(() => running), isTalkOnly: vi.fn(() => false) }, hookRelay, welcomeBack: store });
      // A brand-new session gets its sessionIdMap entry from CC's SessionStart hook, not from creation.
      lastHookEvent(hookRelay)({ sessionId: 'desktop-c2', payload: { session_id: 'conv-2', hook_event_name: 'SessionStart', source: 'startup' } });
      expect(store.track).not.toHaveBeenCalled(); // mapped, but no message yet
      expect(listeners['transcript-event']?.length).toBeGreaterThan(0);
      // Every listener, as the real watcher would: more than one reads a chat's messages.
      const emit = (e: unknown) => { for (const cb of listeners['transcript-event']) cb(e); };
      const event = { type: 'user-message', sessionId: 'desktop-c2', uuid: 'u1', timestamp: 1, data: { text: 'hi' } };
      emit(event);
      emit(event); // a second message must not re-track
      expect(store.track).toHaveBeenCalledTimes(1);
      expect(store.track).toHaveBeenCalledWith('desktop-c2', 'conv-2', 'claude', false, expect.any(String), '/tmp');
      await handler('session:create')(E1, resumeOpts('conv-old'));
      store.remap.mockClear();
      const ended = vi.spyOn(conversationsService, 'noteSessionEnded').mockImplementation(() => {});
      lastHookEvent(hookRelay)({ sessionId: 'desktop-c2', payload: { session_id: 'conv-new', hook_event_name: 'SessionStart', source: 'clear' } });
      expect(store.remap).toHaveBeenCalledWith('desktop-c2', 'conv-new');
      // The cleared conversation is no longer open here, so other devices' copies of it may land again.
      expect(ended.mock.calls).toEqual([['conv-old']]);
      ended.mockRestore();
    } finally { onSpy.mockRestore(); }
  });
});

describe('what is remembered about a chat that was started, or has ended', () => {
  useTempHome('yc-ended-chat-');
  const exit = (manager: any, id: string) => { for (const cb of exitHandlers(manager)) cb(id, 1); };
  const destroy = (id: string) => findChannel('session:destroy')!.handler({ sessionId: id }, phone);

  it("a chat's opening text is dropped once it has had a message", async () => {
    const { TranscriptWatcher } = await import('../src/main/transcript-watcher');
    const listeners: Array<(event: unknown) => void> = [];
    vi.spyOn(TranscriptWatcher.prototype, 'on').mockImplementation(function (this: any, name: string | symbol, cb: any) {
      if (name === 'transcript-event') listeners.push(cb);
      return this;
    } as any);
    const info: any = { id: 'p1', provider: 'claude', cwd: '/tmp', status: 'active', initialInput: '/page-builder ' };
    wire({ manager: { createSession: vi.fn(() => info), getSession: vi.fn(() => info), listSessions: vi.fn(() => [info]) }, welcomeBack: fakeWelcomeStore() });
    const say = (data: object, type = 'user-message') => { for (const cb of listeners) cb({ type, sessionId: 'p1', uuid: 'u', timestamp: 1, data }); };
    say({ text: 'hello' }, 'assistant-text');
    say({ text: 'a helper finished', injected: 'specialist-report' });
    expect(info.initialInput).toBe('/page-builder ');
    say({ text: '/page-builder a tracker', slashCommand: true });
    expect(info.initialInput).toBeUndefined();
  });

  it('a hook that arrives after its chat closed is not mapped again', () => {
    const hookRelay = { on: vi.fn(), start: vi.fn() };
    const store = fakeWelcomeStore();
    wire({ hookRelay, welcomeBack: store });
    const hook = hookRelay.on.mock.calls.filter((c: any) => c[0] === 'hook-event').pop()![1];
    hook({ sessionId: 'closed', payload: { session_id: 'conv', hook_event_name: 'PostToolUse' } });
    expect(store.remap).not.toHaveBeenCalled();
  });

  it('a crash keeps the chat for Welcome back, and closing the crashed chat drops it and tells phones', async () => {
    const store = fakeWelcomeStore();
    const remote = { ...remoteStub(), announceClosed: vi.fn() };
    const { manager } = wire({ manager: { destroySession: vi.fn(() => false) }, welcomeBack: store, remoteServer: remote });
    exit(manager, 'desktop-c1');
    expect(store.untrack).not.toHaveBeenCalled();
    expect(remote.announceClosed).not.toHaveBeenCalled();
    await destroy('desktop-c1');
    expect(store.untrack).toHaveBeenCalledWith('desktop-c1');
    expect(remote.announceClosed).toHaveBeenCalledWith('desktop-c1');
  });

  it('closing a crashed chat reaches a second window that holds it, not only the leader', async () => {
    const { webContents } = await import('electron');
    const second = { send: vi.fn(), isDestroyed: () => false };
    const leader = { send: vi.fn(), isDestroyed: () => false };
    vi.mocked(webContents.fromId).mockReset();
    vi.mocked(webContents.fromId).mockImplementation((id: number) => (id === 7 ? leader : second) as any);
    // The exit has already dropped who owned it.
    const registry = { on: vi.fn(), getWindowIds: vi.fn(() => [7, 8]), getLeaderId: vi.fn(() => 7), endSession: vi.fn(),
      resolveAudience: vi.fn(() => ({ windowIds: new Set<number>() })), getKind: vi.fn(() => 'main') };
    const { manager } = wire({ manager: { destroySession: vi.fn(() => false) }, registry });
    exit(manager, 'desktop-c8');
    second.send.mockClear();
    await destroy('desktop-c8');
    expect(second.send).toHaveBeenCalledWith('session:destroyed', 'desktop-c8', 0);
  });
});
