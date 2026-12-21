import {
  describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach,
} from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { nativeStoreSlug, ccProjectSlug } from '../src/main/slug-encoding';

// Mock electron before importing ipc-handlers: the families it wires import electron at module scope. (It no
// longer imports main.ts — the permission overrides moved to app-signals.ts, 2026-10-14.)
vi.mock('electron', () => {
  // getAllWindows is a static method on the real BrowserWindow class —
  // broadcastToAllWindows (called after a successful tags:create/update/delete)
  // needs it to return an iterable, or those handlers throw before ever
  // reaching emitConversationMetaChanged.
  const BrowserWindowMock: any = vi.fn(() => ({ loadURL: vi.fn(), on: vi.fn(), webContents: { send: vi.fn() } }));
  BrowserWindowMock.getAllWindows = vi.fn(() => []);
  BrowserWindowMock.fromWebContents = vi.fn(() => ({ focus: vi.fn() }));
  return {
    // whenReady must never resolve — otherwise main.ts runs its entire init chain
    // (createWindow, RemoteServer, SyncService, etc.) which hits unmocked APIs.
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

// Passthrough: records which chats had their handoff pin released.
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

// A phone's session:create: the same table entry a window reaches, with no window behind it.
const phoneCreate = (opts: any) => findChannel('session:create')!.handler(opts, { door: 'remote', runtime: null, broadcast: () => {} } as any);
import * as conversationsService from '../src/main/conversations/service';
import { startConversationStore, stopConversationStore, getConversationStore, pruneNativePhantomRecords } from '../src/main/conversations/service';
import { startTagRegistry } from '../src/main/conversations/tag-registry-service';

// WHY no test here may touch the network: every registerIpcHandlers call starts the app's update
// check, a real request to GitHub. Its reply landing mid-test changed the status payload and failed
// the status-push dedupe test on a loaded machine, and a unit test must not depend on GitHub's
// timing or availability. Any socket or fetch a test opens is recorded and fails the file in afterAll.
const networkAttempts: string[] = [];
let releaseChecks = 0;
beforeAll(async () => {
  // The update check's https.get answers with a network error, as if offline: the app keeps its
  // "no update known" status, exactly as it does on a machine with no connection.
  const https = await import('node:https');
  vi.spyOn(https.default, 'get').mockImplementation((() => {
    releaseChecks++;
    const req = new EventEmitter() as EventEmitter & { destroy: () => void };
    req.destroy = () => {};
    queueMicrotask(() => req.emit('error', new Error('offline (stubbed in ipc-handlers.test.ts)')));
    return req;
  }) as any);
  const net = await import('node:net');
  vi.spyOn(net.Socket.prototype, 'connect').mockImplementation(function (this: any, ...args: any[]) {
    const o = args[0];
    networkAttempts.push(typeof o === 'object' && o ? `${o.host ?? o.path ?? '?'}:${o.port ?? ''}` : String(o));
    throw new Error('ipc-handlers.test.ts: a test opened a network socket');
  } as any);
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
    networkAttempts.push(`fetch ${String(input?.url ?? input)}`);
    throw new Error('ipc-handlers.test.ts: a test called fetch');
  });
});
afterAll(() => {
  expect(networkAttempts, 'a test in this file reached for the network').toEqual([]);
  expect(releaseChecks, 'the update check no longer goes through https.get: the stub above is not standing in for it').toBeGreaterThan(0);
});

describe('IPC Handlers', () => {
  it('registers all expected IPC channels', () => {
    const mockIpcMain = {
      handle: vi.fn(),
      on: vi.fn(),
    };
    const mockSessionManager = {
      createSession: vi.fn(() => ({ id: '1', name: 'test', cwd: '/tmp', status: 'active' })),
      destroySession: vi.fn(() => true),
      listSessions: vi.fn(() => []),
      // WHY (review F8): the shared update service can announce a status change after this test ended, and the status push then reads sessions.
      getSession: vi.fn(() => undefined),
      sendInput: vi.fn(),
      resizeSession: vi.fn(),
      on: vi.fn(),
    };
    const mockWindow = { webContents: { send: vi.fn() }, isDestroyed: () => false };
    // Fix: registerIpcHandlers now requires a skillProvider with a configStore
    const mockSkillProvider = {
      configStore: { getPackages: vi.fn(() => ({})) },
      getInstalled: vi.fn(() => []),
      listMarketplace: vi.fn(() => []),
      getSkillDetail: vi.fn(),
      search: vi.fn(() => []),
      install: vi.fn(),
      uninstall: vi.fn(),
      getFavorites: vi.fn(() => []),
      setFavorite: vi.fn(),
      getChips: vi.fn(() => []),
      setChips: vi.fn(),
      getOverrides: vi.fn(() => ({})),
      setOverride: vi.fn(),
      createPromptSkill: vi.fn(),
      deletePromptSkill: vi.fn(),
      publish: vi.fn(),
      generateShareLink: vi.fn(),
      importFromLink: vi.fn(),
      getCuratedDefaults: vi.fn(() => []),
    };

    registerWithRuntime(registerIpcHandlers, mockIpcMain as any, mockSessionManager as any, mockWindow as any, mockSkillProvider as any);

    const registeredChannels = mockIpcMain.handle.mock.calls.map((c: any) => c[0]);
    expect(registeredChannels).toContain('session:create');
    expect(registeredChannels).toContain('session:destroy');
    expect(registeredChannels).toContain('session:list');
  });
});

describe('skills:uninstall bundled-plugin rejection', () => {
  // Shared mock infrastructure for this suite — recreated before each test
  // so handler registrations don't bleed across tests.
  let mockIpcMain: { handle: ReturnType<typeof vi.fn>; on: ReturnType<typeof vi.fn> };
  let mockSessionManager: any;
  let mockWindow: any;

  beforeEach(() => {
    mockIpcMain = { handle: vi.fn(), on: vi.fn() };
    mockSessionManager = {
      createSession: vi.fn(() => ({ id: '1', name: 'test', cwd: '/tmp', status: 'active' })),
      destroySession: vi.fn(() => true),
      listSessions: vi.fn(() => []),
      sendInput: vi.fn(),
      resizeSession: vi.fn(),
      broadcastReloadPlugins: vi.fn(),
      on: vi.fn(),
    };
    mockWindow = { webContents: { send: vi.fn() }, isDestroyed: () => false };
  });

  it('rejects uninstall for bundled plugin IDs without calling skillProvider.uninstall', async () => {
    const uninstall = vi.fn();
    const mockSkillProvider = {
      configStore: { getPackages: vi.fn(() => ({})) },
      uninstall,
      install: vi.fn(),
      installMany: vi.fn(),
      ensureBundledPluginsInstalled: vi.fn(),
      ensureMigrated: vi.fn(),
    };
    registerWithRuntime(registerIpcHandlers, 
      mockIpcMain as any,
      mockSessionManager as any,
      mockWindow as any,
      mockSkillProvider as any,
    );
    const handler = (mockIpcMain.handle as any).mock.calls.find(
      (c: any) => c[0] === 'skills:uninstall',
    )[1];
    const result = await handler({}, { id: 'wecoded-themes-plugin' });
    expect(result).toEqual({ ok: false, error: 'bundled', type: 'plugin' });
    expect(uninstall).not.toHaveBeenCalled();
  });

  it('falls through to skillProvider.uninstall for non-bundled IDs', async () => {
    const uninstall = vi.fn().mockResolvedValue({ type: 'plugin' });
    const mockSkillProvider = {
      configStore: { getPackages: vi.fn(() => ({})) },
      uninstall,
      resolveUninstallTarget: vi.fn().mockResolvedValue('some-other-plugin'),
      install: vi.fn(),
      installMany: vi.fn(),
      ensureBundledPluginsInstalled: vi.fn(),
      ensureMigrated: vi.fn(),
    };
    registerWithRuntime(registerIpcHandlers, 
      mockIpcMain as any,
      mockSessionManager as any,
      mockWindow as any,
      mockSkillProvider as any,
    );
    const handler = (mockIpcMain.handle as any).mock.calls.find(
      (c: any) => c[0] === 'skills:uninstall',
    )[1];
    await handler({}, { id: 'some-other-plugin' });
    expect(uninstall).toHaveBeenCalledWith('some-other-plugin');
  });
});

describe('registered holder handoff', () => {
  it('pins until the captured CC PTY exit, despite session-exit removing its mapping', async () => {
    const { TranscriptWatcher } = await import('../src/main/transcript-watcher');
    const source = path.join(os.tmpdir(), 'observed', 'c1.jsonl');
    const watcher = vi.spyOn(TranscriptWatcher.prototype, 'pageSourceFor').mockReturnValue({ jsonlPath: source, subagentsDir: '', startOffset: 0, cwd: '/tmp' });
    try {
      const ipc = { handle: vi.fn(), on: vi.fn() };
      const info = { id: 'desktop-c1', provider: 'claude', cwd: '/tmp', status: 'active' };
      let live: typeof info | undefined;
      let exitStop!: () => void;
      const stopPending = new Promise<void>((resolve) => { exitStop = resolve; });
      const manager = {
        createSession: vi.fn(() => { live = info; return info; }),
        getSession: vi.fn(() => live), listSessions: vi.fn(() => live ? [live] : []),
        destroySession: vi.fn(() => true), on: vi.fn(), sendInput: vi.fn(() => true), resizeSession: vi.fn(),
        stopSessionForHandoff: vi.fn(async () => { await stopPending; live = undefined;
          for (const [, exit] of manager.on.mock.calls.filter((c: any) => c[0] === 'session-exit')) exit(info.id);
          return { status: 'stopped' as const };
        }),
      };
      const release = vi.fn(async () => {});
      const setHolderTakeover = vi.fn();
      registerWithRuntime(registerIpcHandlers, ipc as any, manager as any,
        { webContents: { send: vi.fn() }, isDestroyed: () => false } as any,
        { configStore: { getPackages: vi.fn(() => ({})) } } as any,
        undefined as any, undefined, undefined, undefined, undefined,
        { client: { acquire: vi.fn(async () => ({ ok: true })), release }, setHolderTakeover,
          requester: {}, syncEnabled: () => true, deviceId: 'sender' } as any);
      const open = (ipc.handle as any).mock.calls.find((c: any) => c[0] === 'session:create')[1];
      await open({ sender: { id: 1 } }, { name: 'Resume', cwd: '/tmp', skipPermissions: false, resumeSessionId: 'c1' });
      const holder = setHolderTakeover.mock.calls[0][0];
      holder('c1', { deviceId: 'requester', device: 'Other' }, '88e7c065-15db-43d5-8576-00d13b145c8a');
      await vi.waitFor(() => expect(manager.stopSessionForHandoff).toHaveBeenCalledWith(info.id));
      expect(release).not.toHaveBeenCalled();
      exitStop();
      await vi.waitFor(() => expect(release).toHaveBeenCalledWith('c1'));
      expect(manager.destroySession).not.toHaveBeenCalled();
    } finally { watcher.mockRestore(); }
  });
});

describe('session:create resumed admission', () => {
  it.each(['stops', 'fails'])('ordinary native exit %s before releasing or reopening', async (outcome) => {
    const { NativeSessionHost } = await import('../src/main/harness/native-session-host');
    let finish!: () => void;
    const stop = new Promise<void>((resolve, reject) => { finish = () => outcome === 'fails' ? reject(new Error('writer still appending')) : resolve(); });
    const destroy = vi.spyOn(NativeSessionHost.prototype, 'destroy').mockImplementation(() => stop);
    try {
      const ipc = { handle: vi.fn(), on: vi.fn() };
      const info = { id: 'native-c1', provider: 'native', cwd: '/tmp', status: 'active' };
      const manager = {
        createSession: vi.fn(() => ({ ...info, provider: 'claude' })), getSession: vi.fn(() => undefined),
        destroySession: vi.fn(() => true), listSessions: vi.fn(() => []),
        on: vi.fn(), sendInput: vi.fn(), resizeSession: vi.fn(),
      };
      const acquire = vi.fn(async () => ({ ok: true }));
      const release = vi.fn(async () => {});
      registerWithRuntime(registerIpcHandlers, ipc as any, manager as any,
        { webContents: { send: vi.fn() }, isDestroyed: () => false } as any,
        { configStore: { getPackages: vi.fn(() => ({})) } } as any,
        undefined as any, undefined, undefined, undefined, undefined,
        { client: { acquire, release }, setHolderTakeover: vi.fn(), requester: {}, syncEnabled: () => true } as any);
      // Register the identity through creation; the host teardown is a deferred
      // native append-chain drain, as on an ordinary native session exit.
      const open = (ipc.handle as any).mock.calls.find((c: any) => c[0] === 'session:create')[1];
      await open({ sender: { id: 1 } }, { name: 'Resume', cwd: '/tmp', skipPermissions: false, resumeSessionId: info.id });
      acquire.mockClear();
      const exit = [...manager.on.mock.calls].reverse().find((c: any) => c[0] === 'session-exit')![1];
      exit(info.id);
      const retry = open({ sender: { id: 1 } }, { name: 'Resume', cwd: '/tmp', skipPermissions: false, resumeSessionId: info.id });
      expect(release).not.toHaveBeenCalled();
      expect(acquire).not.toHaveBeenCalled();
      finish();
      if (outcome === 'fails') {
        await expect(retry).rejects.toThrow('previous writer could not be stopped');
        expect(release).not.toHaveBeenCalled();
      } else {
        await expect(retry).resolves.toMatchObject({ id: info.id });
        expect(release).toHaveBeenCalledBefore(acquire);
      }
    } finally { finish(); destroy.mockRestore(); }
  });

  // A window close destroys the chat without SESSION_DESTROY, and the chat is gone before session-exit is heard.
  it('releases a closed native chat\'s handoff pin once its writer has stopped', async () => {
    const { NativeSessionHost } = await import('../src/main/harness/native-session-host');
    let finish!: () => void;
    const stop = new Promise<void>((resolve) => { finish = resolve; });
    const destroy = vi.spyOn(NativeSessionHost.prototype, 'destroy').mockImplementation(() => stop);
    try {
      const manager = { getSession: vi.fn(() => undefined), listSessions: vi.fn(() => []), on: vi.fn(), createSession: vi.fn(), destroySession: vi.fn(), sendInput: vi.fn(), resizeSession: vi.fn() };
      registerWithRuntime(registerIpcHandlers, { handle: vi.fn(), on: vi.fn() } as any, manager as any,
        { webContents: { send: vi.fn() }, isDestroyed: () => false } as any,
        { configStore: { getPackages: vi.fn(() => ({})) } } as any,
        undefined as any, undefined, undefined, undefined, undefined,
        { client: { acquire: vi.fn(), release: vi.fn(async () => {}) }, setHolderTakeover: vi.fn(), requester: {}, syncEnabled: () => true } as any);
      handoffEnded.length = 0;
      for (const [, exit] of manager.on.mock.calls.filter((c: any) => c[0] === 'session-exit')) exit('native-closed', 0, 'native');
      expect(handoffEnded).toEqual([]); // not before the writer has stopped
      finish();
      await vi.waitFor(() => expect(handoffEnded).toContain('native-closed'));
    } finally { finish(); destroy.mockRestore(); }
  });

  it('releases a CC lease when its worker exits before creation settles', async () => {
    const ipc = { handle: vi.fn(), on: vi.fn() };
    const info = { id: 'desktop-c1', provider: 'claude', cwd: '/tmp', status: 'active' };
    let live: typeof info | undefined;
    const manager = {
      createSession: vi.fn(() => {
        live = info;
        queueMicrotask(() => {
          live = undefined;
          for (const [, exit] of manager.on.mock.calls.filter((c: any) => c[0] === 'session-exit')) exit(info.id);
        });
        return info;
      }),
      getSession: vi.fn(() => live), listSessions: vi.fn(() => []),
      destroySession: vi.fn(() => true), on: vi.fn(), sendInput: vi.fn(), resizeSession: vi.fn(),
    };
    const release = vi.fn(async () => {});
    registerWithRuntime(registerIpcHandlers, ipc as any, manager as any,
      { webContents: { send: vi.fn() }, isDestroyed: () => false } as any,
      { configStore: { getPackages: vi.fn(() => ({})) } } as any,
      undefined as any, undefined, undefined, undefined, undefined,
      { client: { acquire: vi.fn(async () => ({ ok: true })), release }, setHolderTakeover: vi.fn(), requester: {}, syncEnabled: () => true } as any);
    const open = (ipc.handle as any).mock.calls.find((c: any) => c[0] === 'session:create')[1];
    await expect(open({ sender: { id: 1 } }, { name: 'Resume', cwd: '/tmp', skipPermissions: false, resumeSessionId: 'c1' }))
      .rejects.toThrow('ended before startup completed');
    expect(release).toHaveBeenCalledWith('c1');
  });
  it.each(['exit', 'failed teardown'])('does not release a possible native writer on %s during startup', async (scenario) => {
    const { NativeSessionHost } = await import('../src/main/harness/native-session-host');
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const createNative = vi.spyOn(NativeSessionHost.prototype, 'create').mockImplementation(async () => { await gate; if (scenario === 'failed teardown') throw new Error('startup failed'); return undefined as never; });
    const destroyNative = vi.spyOn(NativeSessionHost.prototype, 'destroy').mockImplementation(async () => {
      if (scenario === 'failed teardown') throw new Error('teardown failed');
    });
    try {
      const ipc = { handle: vi.fn(), on: vi.fn() };
      const info = { id: 'native-c1', provider: 'native', cwd: '/tmp', status: 'active' };
      let live: typeof info | undefined;
      const manager = {
        createSession: vi.fn(() => { live = info; return info; }), getSession: vi.fn(() => live),
        destroySession: vi.fn(() => { live = undefined; return true; }), listSessions: vi.fn(() => []),
        on: vi.fn(), sendInput: vi.fn(), resizeSession: vi.fn(),
      };
      const release = vi.fn(async () => {});
      registerWithRuntime(registerIpcHandlers, ipc as any, manager as any,
        { webContents: { send: vi.fn() }, isDestroyed: () => false } as any,
        { configStore: { getPackages: vi.fn(() => ({})) } } as any,
        undefined as any, undefined, undefined, undefined, undefined,
        { client: { acquire: vi.fn(async () => ({ ok: true })), release }, setHolderTakeover: vi.fn(), requester: {}, syncEnabled: () => true } as any);
      const open = (ipc.handle as any).mock.calls.find((c: any) => c[0] === 'session:create')[1];
      const opening = open({ sender: { id: 1 } }, {
        provider: 'native', resumeSessionId: info.id, cwd: '/tmp', name: 'Resume', skipPermissions: false,
        binding: { providerId: 'test', modelId: 'test' },
      });
      await vi.waitFor(() => expect(createNative).toHaveBeenCalled());
      if (scenario === 'exit') {
        live = undefined;
        for (const [, exit] of manager.on.mock.calls.filter((c: any) => c[0] === 'session-exit')) exit(info.id);
      }
      finish();
      await expect(opening).rejects.toThrow(scenario === 'exit' ? 'ended before startup completed' : 'teardown failed');
      expect(destroyNative).toHaveBeenCalledWith(info.id);
      if (scenario === 'exit') expect(release).toHaveBeenCalledWith(info.id);
      else {
        expect(manager.destroySession).not.toHaveBeenCalled();
        expect(release).not.toHaveBeenCalled();
      }
    } finally { finish(); createNative.mockRestore(); destroyNative.mockRestore(); }
  });

  it('rejects a held lease before calling the real creation site', async () => {
    const ipc = { handle: vi.fn(), on: vi.fn() };
    const manager = {
      createSession: vi.fn(), getSession: vi.fn(() => undefined), listSessions: vi.fn(() => []),
      destroySession: vi.fn(), on: vi.fn(), sendInput: vi.fn(), resizeSession: vi.fn(),
    };
    const acquire = vi.fn(async () => ({ ok: false, holder: { device: 'Other computer' } }));
    const release = vi.fn(async () => {});
    registerWithRuntime(registerIpcHandlers, ipc as any, manager as any,
      { webContents: { send: vi.fn() }, isDestroyed: () => false } as any,
      { configStore: { getPackages: vi.fn(() => ({})) } } as any,
      undefined as any, undefined, undefined, undefined, undefined,
      { client: { acquire, release }, setHolderTakeover: vi.fn(), requester: {}, syncEnabled: () => true } as any);
    const create = (ipc.handle as any).mock.calls.find((c: any) => c[0] === 'session:create')[1];
    expect(await create({ sender: { id: 1 } }, { name: 'Resume', cwd: '/tmp', skipPermissions: false, resumeSessionId: 'c1' }))
      .toEqual({ status: 'lease-denied', device: 'Other computer' });
    expect(acquire).toHaveBeenCalledWith('c1');
    expect(manager.createSession).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
  });

  it('releases admission instead of starting after the requesting window closes', async () => {
    const ipc = { handle: vi.fn(), on: vi.fn() };
    const manager = {
      createSession: vi.fn(() => ({ id: 'live', provider: 'claude', cwd: '/tmp', status: 'active' })),
      getSession: vi.fn(), listSessions: vi.fn(() => []), destroySession: vi.fn(),
      on: vi.fn(), sendInput: vi.fn(), resizeSession: vi.fn(),
    };
    let closed = false;
    const acquire = vi.fn(async () => { closed = true; return { ok: true }; });
    const release = vi.fn(async () => {});
    registerWithRuntime(registerIpcHandlers, ipc as any, manager as any,
      { webContents: { send: vi.fn() }, isDestroyed: () => false } as any,
      { configStore: { getPackages: vi.fn(() => ({})) } } as any,
      undefined as any, undefined, undefined, undefined, undefined,
      { client: { acquire, release }, setHolderTakeover: vi.fn(), requester: {}, syncEnabled: () => true } as any);
    const create = (ipc.handle as any).mock.calls.find((c: any) => c[0] === 'session:create')[1];
    await expect(create({ sender: { id: 1, isDestroyed: () => closed } },
      { name: 'Resume', cwd: '/tmp', skipPermissions: false, resumeSessionId: 'c1' })).rejects.toThrow('window closed');
    expect(manager.createSession).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledWith('c1');
  });

  it.each([{ from: 1, kind: 'main' }, { from: 2, kind: 'main' }, { from: 3, kind: 'buddy' }])('focuses an existing writer from $kind window $from, but not a new buddy session', async ({ from, kind }) => {
    const { webContents } = await import('electron');
    const ownerContents = { send: vi.fn() };
    vi.mocked(webContents.fromId).mockReturnValue(ownerContents as any);
    const ipc = { handle: vi.fn(), on: vi.fn() };
    const info = { id: 'c1', cwd: '/tmp', provider: 'claude', status: 'active' };
    let live: typeof info | undefined;
    const manager = {
      createSession: vi.fn(() => { live = info; return info; }), getSession: vi.fn(() => live),
      listSessions: vi.fn(() => []), destroySession: vi.fn(() => true),
      on: vi.fn(), sendInput: vi.fn(), resizeSession: vi.fn(),
    };
    const registry = { on: vi.fn(), assignSession: vi.fn(), getOwner: vi.fn(() => 1), getKind: vi.fn(() => kind), getLeaderId: vi.fn(() => 1) };
    registerWithRuntime(registerIpcHandlers, ipc as any, manager as any,
      { webContents: { send: vi.fn() }, isDestroyed: () => false } as any,
      { configStore: { getPackages: vi.fn(() => ({})) } } as any,
      undefined as any, undefined, undefined, undefined, registry as any);
    const create = (ipc.handle as any).mock.calls.find((c: any) => c[0] === 'session:create')[1];
    // First creation stores its identity before any hook or native await.
    expect(await create({ sender: { id: kind === 'buddy' ? from : 1 } }, { name: 'Resume', cwd: '/tmp', skipPermissions: false, resumeSessionId: 'c1' })).toBe(info);
    expect(ownerContents.send).not.toHaveBeenCalled();
    expect(await create({ sender: { id: from } }, { name: 'Resume', cwd: '/tmp', skipPermissions: false, resumeSessionId: 'c1' })).toMatchObject({ ...info, reused: true });
    expect(ownerContents.send).toHaveBeenCalledWith('session:focus-request', info.id);
    expect(manager.createSession).toHaveBeenCalledOnce();
    expect(registry.assignSession).toHaveBeenCalledOnce();
  });

  // WHY (combined branch, replaces a remote-server test that stubbed the
  // create and so could not fail): a phone's reopen of a conversation the
  // desktop already has open goes through the REAL RemoteServer into the shared
  // create path and its already-open check — answered `reused`, no second session.
  it('a phone reopening a conversation already open on the desktop gets that session, not a second one', async () => {
    const { RemoteServer } = await import('../src/main/remote-server');
    const { EventEmitter } = await import('events');
    const ipc = { handle: vi.fn(), on: vi.fn() };
    const info = { id: 'c3', cwd: '/tmp', provider: 'claude', status: 'active' };
    let live: typeof info | undefined;
    const manager = Object.assign(new EventEmitter(), {
      createSession: vi.fn(() => { live = info; return info; }), getSession: vi.fn(() => live),
      listSessions: vi.fn(() => (live ? [live] : [])), destroySession: vi.fn(() => true),
      sendInput: vi.fn(), resizeSession: vi.fn(),
    });
    const server: any = new RemoteServer(manager as any, Object.assign(new EventEmitter(), { respond: vi.fn(() => true) }) as any,
      { enabled: true, port: 9900, passwordHash: null, toSafeObject: () => ({}) } as any);
    registerWithRuntime(registerIpcHandlers, ipc as any, manager as any,
      { webContents: { send: vi.fn() }, isDestroyed: () => false } as any,
      { configStore: { getPackages: vi.fn(() => ({})) } } as any,
      undefined as any, undefined, undefined, server);
    const create = (ipc.handle as any).mock.calls.find((c: any) => c[0] === 'session:create')[1];
    expect(await create({ sender: { id: 1 } }, { name: 'Resume', cwd: '/tmp', skipPermissions: false, resumeSessionId: 'c3' })).toBe(info);
    const sent: any[] = [];
    await server.handleMessage({ ws: { readyState: 1, send: (raw: string) => sent.push(JSON.parse(raw)) } },
      JSON.stringify({ type: 'session:create', id: 'p1', payload: { name: 'x', cwd: '/tmp', skipPermissions: false, resumeSessionId: 'c3' } }));
    expect(sent[0].payload).toMatchObject({ id: 'c3', reused: true });
    expect(manager.createSession).toHaveBeenCalledOnce();
  });

  // WHY (combined branch): a session a phone opened has no owning window. A
  // desktop reopen of it used to answer `reused` with no focus request, so the
  // desktop never switched to it (bugfix-chatfiles did; master's reuse did not).
  // Its events go to the primary mainWindow (sendForSession's ownerless route),
  // so that window — and only while it lives — is asked to select it. The leader
  // window (id 7 here) never lists it and must not be raised.
  it.each([{ mainClosed: false }, { mainClosed: true }])('an ownerless reopened writer focuses the primary window only while it is open (closed: $mainClosed)', async ({ mainClosed }) => {
    const { webContents, BrowserWindow } = await import('electron');
    const leaderContents = { send: vi.fn() };
    vi.mocked(webContents.fromId).mockReset();
    vi.mocked(webContents.fromId).mockImplementation((id: number) => (id === 7 ? leaderContents : undefined) as any);
    const focus = vi.fn();
    (BrowserWindow as any).fromWebContents = vi.fn(() => ({ focus }));
    const ipc = { handle: vi.fn(), on: vi.fn() };
    const info = { id: 'c2', cwd: '/tmp', provider: 'claude', status: 'active' };
    let live: typeof info | undefined;
    const manager = {
      createSession: vi.fn(() => { live = info; return info; }), getSession: vi.fn(() => live),
      listSessions: vi.fn(() => []), destroySession: vi.fn(() => true),
      on: vi.fn(), sendInput: vi.fn(), resizeSession: vi.fn(),
    };
    const registry = { on: vi.fn(), assignSession: vi.fn(), getOwner: vi.fn(() => undefined), getKind: vi.fn(() => 'main'), getLeaderId: vi.fn(() => 7) };
    const remoteServer = {
      broadcast: vi.fn(), setSessionMetaWiring: vi.fn(), setLastTopic: vi.fn(),
      getClientCount: vi.fn(() => 0), broadcastStatusData: vi.fn(), onStatusChange: vi.fn(() => () => {}),
    };
    const mainSend = vi.fn();
    registerWithRuntime(registerIpcHandlers, ipc as any, manager as any,
      { webContents: { send: mainSend }, isDestroyed: () => mainClosed } as any,
      { configStore: { getPackages: vi.fn(() => ({})) } } as any,
      undefined as any, undefined, undefined, remoteServer as any, registry as any);
    const create = (ipc.handle as any).mock.calls.find((c: any) => c[0] === 'session:create')[1];
    expect(await phoneCreate({ name: 'Resume', cwd: '/tmp', skipPermissions: false, resumeSessionId: 'c2' })).toBe(info);
    expect(registry.assignSession).not.toHaveBeenCalled();
    mainSend.mockClear();
    expect(await create({ sender: { id: 1 } }, { name: 'Resume', cwd: '/tmp', skipPermissions: false, resumeSessionId: 'c2' })).toMatchObject({ ...info, reused: true });
    const focused = mainSend.mock.calls.filter((c) => c[0] === 'session:focus-request');
    expect(focused).toEqual(mainClosed ? [] : [['session:focus-request', 'c2']]);
    expect(leaderContents.send).not.toHaveBeenCalled();
    expect(focus).toHaveBeenCalledTimes(mainClosed ? 0 : 1);
    expect(manager.createSession).toHaveBeenCalledOnce();
  });
});

describe('session:create native resume — missing stored header', () => {
  // Regression for Task 13 review item 1: resuming a native session whose saved
  // data is gone (nativeHost.resume() → false) AND with no binding to start a
  // fresh one must surface a session-error transcript event, or the renderer is
  // left with a live SessionInfo backed by nothing and a silently empty chat.
  it('rejects and tears down a resumed id without a native harness', async () => {
    const mockIpcMain = { handle: vi.fn(), on: vi.fn() };
    const mockSessionManager = {
      // Mock a NATIVE SessionInfo for the resumed id — createSession's real
      // native branch uses resumeSessionId AS the id, so we mirror that here.
      // The id points at a session that was never persisted, so the real
      // NativeSessionHost.resume() reads no header from disk and returns false.
      createSession: vi.fn(() => ({ id: 'ghost-native-1', name: 'Resuming…', cwd: '/tmp', status: 'active', provider: 'native' })),
      destroySession: vi.fn(() => true),
      listSessions: vi.fn(() => []),
      sendInput: vi.fn(),
      resizeSession: vi.fn(),
      on: vi.fn(),
    };
    const mockWindow = { webContents: { send: vi.fn() }, isDestroyed: () => false };
    const mockSkillProvider = {
      configStore: { getPackages: vi.fn(() => ({})) },
      install: vi.fn(),
      installMany: vi.fn(),
      ensureBundledPluginsInstalled: vi.fn(),
      ensureMigrated: vi.fn(),
    };
    // F2 (code review 2026-09-24): a resumed session is optimistically tracked
    // as "open" the instant it's created (S-sent — it already has messages),
    // but every failure branch of a native resume tore the session down via a
    // bare destroySession and never untracked it — so an unresumable
    // conversation (saved data gone, project folder missing, lease held
    // elsewhere) stayed a phantom "open" entry and got wrongly re-offered by
    // the next Welcome back screen. A resume that failed is not "open".
    const welcomeBackStore = {
      ready: Promise.resolve(),
      track: vi.fn(), untrack: vi.fn(), remap: vi.fn(),
      offerIds: vi.fn(() => []), forget: vi.fn(),
      flush: vi.fn(async () => {}), startup: vi.fn(async () => {}),
    };

    registerWithRuntime(registerIpcHandlers, 
      mockIpcMain as any,
      mockSessionManager as any,
      mockWindow as any,
      mockSkillProvider as any,
      undefined as any, undefined, undefined, undefined, undefined, undefined, undefined,
      welcomeBackStore as any,
    );

    const handler = (mockIpcMain.handle as any).mock.calls.find(
      (c: any) => c[0] === 'session:create',
    )[1];

    // Resume a native id with NO binding → resume() returns false → error path.
    await expect(handler(
      { sender: { id: 1 } },
      { provider: 'native', resumeSessionId: 'ghost-native-1', cwd: '/tmp', name: 'Resuming…', skipPermissions: false },
    )).rejects.toThrow('saved data is missing');
    expect(mockSessionManager.destroySession).toHaveBeenCalledWith('ghost-native-1');
    expect(welcomeBackStore.track).toHaveBeenCalledWith('ghost-native-1', 'ghost-native-1', 'native', false);
    expect(welcomeBackStore.untrack).toHaveBeenCalledWith('ghost-native-1');
  });

  // Combined branch: bugfix-remote's session creator became master's
  // setSessionCreate (the SAME createSession IPC uses, admission included).
  it('a session a phone creates runs the same native start: the remote host is handed it', async () => {
    const mockIpcMain = { handle: vi.fn(), on: vi.fn() };
    const mockSessionManager = {
      createSession: vi.fn(), destroySession: vi.fn(() => true), listSessions: vi.fn(() => []),
      sendInput: vi.fn(), resizeSession: vi.fn(), on: vi.fn(),
    };
    const mockWindow = { webContents: { send: vi.fn() }, isDestroyed: () => false };
    const mockSkillProvider = { configStore: { getPackages: vi.fn(() => ({})) } };
    const remoteServer = {
      broadcast: vi.fn(),
      setSessionMetaWiring: vi.fn(), setLastTopic: vi.fn(),
      getClientCount: vi.fn(() => 0), broadcastStatusData: vi.fn(), onStatusChange: vi.fn(() => () => {}),
    };
    registerWithRuntime(registerIpcHandlers, 
      mockIpcMain as any, mockSessionManager as any, mockWindow as any, mockSkillProvider as any,
      undefined as any, undefined, undefined, remoteServer as any,
    );
    mockSessionManager.createSession.mockReturnValue({ id: 'ghost-native-2', name: 'Resuming…', cwd: '/tmp', status: 'active', provider: 'native' });
    // The resume with no stored data and no binding: the phone's create runs the
    // desktop's native start, which refuses it and tears the session down.
    await expect(phoneCreate(
      { provider: 'native', resumeSessionId: 'ghost-native-2', cwd: '/tmp', name: 'Resuming…', skipPermissions: false },
    )).rejects.toThrow('saved data is missing');
    expect(mockSessionManager.createSession).toHaveBeenCalledOnce();
    expect(mockSessionManager.destroySession).toHaveBeenCalledWith('ghost-native-2');
  });

  // A "No folder" conversation started from a phone must open in the app's private empty folder, as one started
  // on the computer does (remote-access.md, 2026-09-16). The shared create applies the swap, so a phone cannot
  // skip it — it used to depend on the phone door being handed its own copy of the rewrite.
  it('a "No folder" conversation a phone starts opens in the app-owned empty folder', async () => {
    const { NO_FOLDER_CWD, NO_FOLDER_DIR_NAME } = await import('../src/shared/no-folder');
    const mockIpcMain = { handle: vi.fn(), on: vi.fn() };
    const mockSessionManager = {
      createSession: vi.fn((o: any) => ({ id: 'nf-1', name: 'x', cwd: o.cwd, status: 'active', provider: 'claude' })),
      destroySession: vi.fn(() => true), listSessions: vi.fn(() => []), getSession: vi.fn(),
      sendInput: vi.fn(), resizeSession: vi.fn(), on: vi.fn(),
    };
    registerWithRuntime(registerIpcHandlers, mockIpcMain as any, mockSessionManager as any,
      { webContents: { send: vi.fn() }, isDestroyed: () => false } as any, { configStore: { getPackages: vi.fn(() => ({})) } } as any);
    await phoneCreate({ name: 'x', cwd: NO_FOLDER_CWD, skipPermissions: false });
    const cwd = mockSessionManager.createSession.mock.calls[0][0].cwd;
    expect(cwd).not.toBe(NO_FOLDER_CWD);
    expect(cwd.endsWith(NO_FOLDER_DIR_NAME)).toBe(true);
  });
});

// Task 5 gap (final review): TAGS_UPDATE and TAGS_DELETE denormalize into the
// chatsearch metadata snapshot (meta-builder.ts resolves tag ids -> LABELS once,
// at build time, into each conversation row) but never told chatsearch to
// rebuild — so renaming or deleting a tag left the index serving the old label
// (or a since-deleted one) until an unrelated refresh happened to catch up.
describe('tags:update / tags:delete signal chatsearch', () => {
  let tmp: string;
  let mockIpcMain: { handle: ReturnType<typeof vi.fn>; on: ReturnType<typeof vi.fn> };
  let mockSessionManager: any;
  let mockWindow: any;
  let mockSkillProvider: any;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-tags-ipc-'));
    // Real tag registry against a tmp dir — no fs mocking, and the handlers
    // short-circuit to {ok:false} if getTagRegistry() returns null, so a real
    // registry is required to reach the success path at all.
    startTagRegistry({ tagsRoot: tmp });

    mockIpcMain = { handle: vi.fn(), on: vi.fn() };
    mockSessionManager = {
      createSession: vi.fn(() => ({ id: '1', name: 'test', cwd: '/tmp', status: 'active' })),
      destroySession: vi.fn(() => true),
      listSessions: vi.fn(() => []),
      sendInput: vi.fn(),
      resizeSession: vi.fn(),
      on: vi.fn(),
    };
    mockWindow = { webContents: { send: vi.fn() }, isDestroyed: () => false };
    mockSkillProvider = {
      configStore: { getPackages: vi.fn(() => ({})) },
      install: vi.fn(),
      installMany: vi.fn(),
      ensureBundledPluginsInstalled: vi.fn(),
      ensureMigrated: vi.fn(),
    };
  });

  afterEach(() => {
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }); } catch { /* best-effort cleanup */ }
  });

  function handlerFor(channel: string) {
    registerWithRuntime(registerIpcHandlers, mockIpcMain as any, mockSessionManager as any, mockWindow as any, mockSkillProvider as any);
    return (mockIpcMain.handle as any).mock.calls.find((c: any) => c[0] === channel)[1];
  }

  it('tags:update signals chatsearch after a successful rename', async () => {
    const spy = vi.spyOn(conversationsService, 'emitConversationMetaChanged');
    const update = handlerFor('tags:update');
    const create = handlerFor('tags:create');
    const created = await create({}, { label: 'Old Label', color: 'tag-gray' });

    const result = await update({}, { id: created.tag.id, patch: { label: 'New Label' } });

    expect(result.ok).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it('tags:update does not signal chatsearch when the registry rejects the update', async () => {
    const spy = vi.spyOn(conversationsService, 'emitConversationMetaChanged');
    const update = handlerFor('tags:update');

    const result = await update({}, { id: 'tag_does_not_exist', patch: { label: 'New Label' } });

    expect(result.ok).toBe(false);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('tags:delete signals chatsearch after a successful delete', async () => {
    const spy = vi.spyOn(conversationsService, 'emitConversationMetaChanged');
    const del = handlerFor('tags:delete');
    const create = handlerFor('tags:create');
    const created = await create({}, { label: 'Doomed Tag', color: 'tag-gray' });

    const result = await del({}, { id: created.tag.id });

    expect(result.ok).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });
});

// Security regression: transcript:read-meta validated the caller-supplied path
// with startsWith(claudeProjects) and NO trailing path separator, so a SIBLING
// directory like ~/.claude/projects-evil/x.jsonl passed the containment check
// and its contents leaked. The model:read-last handler next door already used
// the correct `claudeProjects + path.sep` prefix — these tests pin the
// transcript:read-meta handler to the same rule.
describe('transcript:read-meta path containment', () => {
  let tmpHome: string;
  let homedirSpy: ReturnType<typeof vi.spyOn>;
  let mockIpcMain: { handle: ReturnType<typeof vi.fn>; on: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-transcript-meta-'));
    // Point os.homedir() at the tmp dir so the handler's ~/.claude/projects
    // containment root lives inside the fixture, not the real home.
    homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
    mockIpcMain = { handle: vi.fn(), on: vi.fn() };
  });

  afterEach(() => {
    homedirSpy.mockRestore();
    try { fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }); } catch { /* best-effort cleanup */ }
  });

  function handlerFor(channel: string) {
    const mockSessionManager: any = {
      createSession: vi.fn(), destroySession: vi.fn(), listSessions: vi.fn(() => []),
      sendInput: vi.fn(), resizeSession: vi.fn(), on: vi.fn(),
    };
    const mockWindow: any = { webContents: { send: vi.fn() }, isDestroyed: () => false };
    const mockSkillProvider: any = {
      configStore: { getPackages: vi.fn(() => ({})) },
      install: vi.fn(), installMany: vi.fn(),
      ensureBundledPluginsInstalled: vi.fn(), ensureMigrated: vi.fn(),
    };
    registerWithRuntime(registerIpcHandlers, mockIpcMain as any, mockSessionManager, mockWindow, mockSkillProvider);
    return (mockIpcMain.handle as any).mock.calls.find((c: any) => c[0] === channel)[1];
  }

  it('rejects a transcript in a sibling dir like ~/.claude/projects-evil', async () => {
    const evilDir = path.join(tmpHome, '.claude', 'projects-evil');
    fs.mkdirSync(evilDir, { recursive: true });
    const evilFile = path.join(evilDir, 'x.jsonl');
    fs.writeFileSync(evilFile, JSON.stringify({ model: 'leaked-model' }) + '\n');

    const handler = handlerFor('transcript:read-meta');
    expect(await handler({}, { path: evilFile })).toBeNull();
  });

  it('still reads a transcript inside ~/.claude/projects', async () => {
    const okDir = path.join(tmpHome, '.claude', 'projects', 'some-project');
    fs.mkdirSync(okDir, { recursive: true });
    const okFile = path.join(okDir, 'x.jsonl');
    fs.writeFileSync(okFile, JSON.stringify({ model: 'test-model' }) + '\n');

    const handler = handlerFor('transcript:read-meta');
    const meta = await handler({}, { path: okFile });
    expect(meta?.model).toBe('test-model');
  });
});

describe('dialog:open-file attachment picker filters', () => {
  // Pins Destin's 2026-08-12 request: the paperclip picker must OPEN showing
  // ALL files, on every platform. The way to get that from Electron is to pass
  // NO `filters` key at all: on Linux the XDG portal ignores our ordering
  // (wildcard stripped, "*.*" appended last, no current_filter emitted —
  // electron#43491) and on Windows the dialog skips a leading All Files entry
  // when picking its default (electron#19492), so ANY filter list defaults
  // the dialog to the first named category (Images) instead of all files.
  // A lone All-Files filter is no fix either: its '*' becomes the glob '*.*',
  // which on Linux excludes extensionless files like Makefile.
  async function getDialogOptions(channel: string) {
    const mockIpcMain = { handle: vi.fn(), on: vi.fn() };
    const mockSessionManager = {
      createSession: vi.fn(), destroySession: vi.fn(), listSessions: vi.fn(() => []),
      sendInput: vi.fn(), resizeSession: vi.fn(), on: vi.fn(),
    };
    const mockWindow = { webContents: { send: vi.fn() }, isDestroyed: () => false };
    const mockSkillProvider = { configStore: { getPackages: vi.fn(() => ({})) } };
    registerWithRuntime(registerIpcHandlers, 
      mockIpcMain as any, mockSessionManager as any, mockWindow as any, mockSkillProvider as any,
    );
    const { dialog } = await import('electron');
    (dialog.showOpenDialog as any).mockResolvedValue({ canceled: true, filePaths: [] });
    const handler = (mockIpcMain.handle as any).mock.calls.find(
      (c: any) => c[0] === channel,
    )[1];
    await handler({});
    return (dialog.showOpenDialog as any).mock.calls.at(-1)[1];
  }

  it('passes NO filters key, so the dialog shows all files on every platform', async () => {
    const options = await getDialogOptions('dialog:open-file');
    expect('filters' in options).toBe(false);
  });

  it('still requests an openFile + multiSelections dialog', async () => {
    const options = await getDialogOptions('dialog:open-file');
    expect(options.properties).toEqual(['openFile', 'multiSelections']);
  });

  it('open-sound keeps its audio filter FIRST and wildcard last', async () => {
    // The sound picker's intended default IS its first concrete filter (Audio
    // Files). Electron's Linux rewrite only strips/moves the wildcard entry to
    // the end — already its position here — so the portal's first listed filter
    // stays Audio Files and the default is correct on all platforms. This pin
    // fails if someone reorders the list or adds a category above Audio Files.
    const options = await getDialogOptions('dialog:open-sound');
    const names = options.filters.map((f: { name: string }) => f.name);
    expect(names[0]).toBe('Audio Files');
    expect(options.filters.at(-1)).toEqual({ name: 'All Files', extensions: ['*'] });
  });
});

// Simplification audit W2: the 10 s status push used to re-read every status
// file and send the same payload to every window, minimised or not. These pin
// the three changes: an unchanged payload is not re-sent, the tick does nothing
// while no window is visible and no phone is connected, and the first look
// afterwards (a focus, a phone connecting) gets a push at once.
describe('status push: deduplicated, paused while nobody can see it, resumed on first look', () => {
  // Every fs read the build makes resolves as a microtask, so one fake-timer
  // advance settles a whole build — no real disk, no sleeps.
  let usageJson: string | null;
  let readFile: ReturnType<typeof vi.spyOn>;
  let stat: ReturnType<typeof vi.spyOn>;
  let updateStatus: ReturnType<typeof vi.spyOn>;
  let updateAnnounce: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    // WHY pinned: the payload carries the update status, held by ONE shared update service that every
    // registerIpcHandlers call in this file asks to check for a release. When those checks were real,
    // a reply landing mid-test changed the payload between two ticks with no file changed ("expected
    // 2 to be 1" on a loaded machine). The file-wide stub now answers them offline; the gate's dedupe is
    // what these tests pin, so the update status is also held still here, whatever a check answers.
    const { getUpdateService } = await import('../src/main/update-service');
    updateStatus = vi.spyOn(getUpdateService(), 'getUpdateStatus').mockReturnValue(
      { current: '0.0.0-test', latest: '0.0.0-test', update_available: false, download_url: null } as any,
    );
    // WHY: a status change the shared update service announces pushes at once, audience or not (a "ready to restart"
    // must show right away). An earlier registration's check settling mid-test on a loaded machine was one push too
    // many ("expected 1 to be 0" in the phone-audience test, 2026-12-09). No test here is about that push, so mute it.
    updateAnnounce = vi.spyOn(getUpdateService(), 'onStatusChange').mockReturnValue(() => {});
    usageJson = null;
    readFile = vi.spyOn(fs.promises, 'readFile').mockImplementation(async (p: any) => {
      if (String(p).endsWith('.usage-cache.json') && usageJson != null) return usageJson;
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    stat = vi.spyOn(fs.promises, 'stat').mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    // (The release check the build kicks is answered offline by the file-wide stub at the top.)
  });
  afterEach(() => {
    readFile.mockRestore(); stat.mockRestore(); updateStatus.mockRestore(); updateAnnounce.mockRestore();
    vi.useRealTimers();
  });

  async function boot(opts: { clients?: () => number } = {}) {
    const win = {
      visible: true,
      webContents: { send: vi.fn() },
      isDestroyed: () => false,
      isVisible() { return win.visible; },
      isMinimized: () => false,
      on: vi.fn(),
    };
    // A SET of listeners, like the real server: the status push and the per-session summary push (one-core R5-1) both listen.
    const statusListeners = new Set<(s: any) => void>();
    const remoteServer = opts.clients ? {
      getClientCount: opts.clients,
      broadcastStatusData: vi.fn(),
      onStatusChange: vi.fn((cb: (s: any) => void) => { statusListeners.add(cb); return () => { statusListeners.delete(cb); }; }),
      broadcast: vi.fn(),
      // Wiring the handlers hand a real server at boot; inert here.
      setSessionMetaWiring: vi.fn(), setLastTopic: vi.fn(),
    } : undefined;
    const mockSkillProvider = { configStore: { getPackages: vi.fn(() => ({})) }, getInstalled: vi.fn(() => []) };
    registerWithRuntime(registerIpcHandlers, 
      { handle: vi.fn(), on: vi.fn() } as any,
      { createSession: vi.fn(), destroySession: vi.fn(), listSessions: vi.fn(() => []), sendInput: vi.fn(), resizeSession: vi.fn(), on: vi.fn() } as any,
      win as any,
      mockSkillProvider as any,
      undefined as any, undefined, undefined, remoteServer as any,
    );
    const { app } = await import('electron');
    const focus = (app.on as any).mock.calls.filter((c: any[]) => c[0] === 'browser-window-focus').at(-1)[1] as () => void;
    const sends = () => win.webContents.send.mock.calls.filter((c: any[]) => c[0] === 'status:data').length;
    const tick = () => vi.advanceTimersByTimeAsync(10_000);
    return { win, sends, tick, focus, phoneConnects: () => { for (const l of [...statusListeners]) l({ clientCount: 1 }); }, remoteServer };
  }

  it('sends a changed payload once and does not repeat an identical one', async () => {
    const { sends, tick } = await boot();
    await tick();
    expect(sends()).toBe(1);
    await tick();
    await tick();
    expect(sends()).toBe(1); // same files, same answer — nothing to tell the windows
    usageJson = '{"five_hour":{"used":1}}';
    await tick();
    expect(sends()).toBe(2);
  });

  it("says whether the first-use notice for Antigravity is still to be accepted", async () => {
    const { win, tick } = await boot();
    await tick();
    const pushed = win.webContents.send.mock.calls.filter((c: any[]) => c[0] === 'status:data').at(-1)![1];
    expect(pushed.agyNotice).toEqual({ needed: true, plugin: process.platform !== 'win32' });
  });

  it('skips the tick while the window is hidden, then pushes the moment it is focused again', async () => {
    const { win, sends, tick, focus } = await boot();
    await tick();
    expect(sends()).toBe(1);
    win.visible = false;
    usageJson = '{"five_hour":{"used":2}}';
    await tick();
    await tick();
    expect(sends()).toBe(1); // changed on disk, but nobody can see a status bar
    win.visible = true;
    focus();
    await vi.advanceTimersByTimeAsync(0);
    expect(sends()).toBe(2); // right away, not after the next 10 s tick
    focus();
    await vi.advanceTimersByTimeAsync(0);
    expect(sends()).toBe(2); // a focus with no missed tick behind it pushes nothing
  });

  it('remote:status over desktop IPC carries clientCount as a number, with or without a server', async () => {
    const remoteConfig = { keepAwakeHours: 0, port: 9900, toSafeObject: () => ({}) };
    const ipcMain = { handle: vi.fn(), on: vi.fn() };
    registerWithRuntime(registerIpcHandlers, 
      ipcMain as any,
      { createSession: vi.fn(), destroySession: vi.fn(), listSessions: vi.fn(() => []), sendInput: vi.fn(), resizeSession: vi.fn(), on: vi.fn() } as any,
      { webContents: { send: vi.fn() }, isDestroyed: () => false } as any,
      { configStore: { getPackages: vi.fn(() => ({})) }, getInstalled: vi.fn(() => []) } as any,
      undefined as any, undefined, remoteConfig as any, undefined,
    );
    const handler = ipcMain.handle.mock.calls.find((c: any[]) => c[0] === 'remote:status')![1];
    expect(await handler({})).toMatchObject({ state: 'stopped', port: 0, clientCount: 0 });
  });

  it('a connected phone counts as an audience, and a phone connecting gets the missed push', async () => {
    let clients = 0;
    const { win, sends, tick, phoneConnects, remoteServer } = await boot({ clients: () => clients });
    win.visible = false;
    await tick();
    expect(sends()).toBe(0);
    clients = 1;
    phoneConnects();
    await vi.advanceTimersByTimeAsync(0);
    expect(sends()).toBe(1);
    expect(remoteServer!.broadcastStatusData).toHaveBeenCalledTimes(1);
    usageJson = '{"five_hour":{"used":3}}';
    await tick(); // window still hidden — the phone keeps the tick alive
    expect(sends()).toBe(2);
  });
});

// A mock ipcMain/session manager/window/skill provider wired through the REAL
// registerIpcHandlers; handler(channel) returns what it registered.
// `welcomeBackStore` is an optional 2nd param (design 2026-09-24 §2 tests
// below pass a fake); every existing single-arg call site is unaffected.
function setup(sessionManagerOverrides: Record<string, unknown> = {}, welcomeBackStore?: unknown) {
  const mockIpcMain = { handle: vi.fn(), on: vi.fn() };
  const mockSessionManager = {
    createSession: vi.fn(),
    destroySession: vi.fn(() => true),
    listSessions: vi.fn(() => []),
    getSession: vi.fn(() => undefined),
    sendInput: vi.fn(),
    resizeSession: vi.fn(),
    on: vi.fn(),
    ...sessionManagerOverrides,
  };
  const mockWindow = { webContents: { send: vi.fn() }, isDestroyed: () => false };
  const mockSkillProvider = {
    configStore: { getPackages: vi.fn(() => ({})) },
    install: vi.fn(),
    installMany: vi.fn(),
    ensureBundledPluginsInstalled: vi.fn(),
    ensureMigrated: vi.fn(),
  };
  registerWithRuntime(registerIpcHandlers, 
    mockIpcMain as any,
    mockSessionManager as any,
    mockWindow as any,
    mockSkillProvider as any,
    undefined as any, undefined, undefined, undefined, undefined, undefined,
    undefined, welcomeBackStore as any,
  );
  const handler = (channel: string) =>
    (mockIpcMain.handle as any).mock.calls.find((c: any) => c[0] === channel)[1];
  return { handler, mockWindow, mockSessionManager };
}

// The three split-refusal messages of the native resume path (session:create).
// Each case drives the REAL handler with a REAL conversation store and asserts
// the EXACT copy, so a wording collapse or branch swap fails loudly.
describe('session:create native resume refusals', () => {
  let tmpHome: string;
  let tmpConvRoot: string;
  let prevHome: string | undefined;
  let prevUserProfile: string | undefined;

  // One home for the whole section: registerIpcHandlers kicks off background
  // init (ProviderRegistry.init → writes ~/.youcoded) that no test awaits, so
  // deleting the dir per-test raced those writes and surfaced as unhandled
  // ENOENT rejections. A single dir plus no mid-run deletion avoids it.
  beforeAll(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-refusal-'));
    // Redirect the home via $HOME rather than vi.spyOn(os, 'homedir'):
    // native-home.ts does `import * as os`, and the spy does NOT reach that
    // namespace binding — it left the fixture invisible. USERPROFILE is the
    // Windows equivalent and MUST be set too (desktop CI runs windows-latest).
    prevHome = process.env.HOME;
    prevUserProfile = process.env.USERPROFILE;
    process.env.HOME = tmpHome;
    process.env.USERPROFILE = tmpHome;
  });

  afterAll(() => {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile;
    // Deliberately not removed — see the note above: nothing
    // exposes a handle to await ProviderRegistry.init()'s background writes.
  });

  beforeEach(async () => {
    // Unlike the native-meta section below, this file does NOT write a native
    // transcript jsonl here — the whole point of these cases is that RESUME_ID's
    // transcript is absent under the redirected home.
    tmpConvRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-refusal-store-'));
    // REAL store (design's acceptance: a fake would let a write-to-wrong-bucket
    // regression pass). noteFlagChanged/noteSessionNote buffer until the store
    // settles 'ready'/'unavailable' (conversations/service.ts) — awaiting start
    // here means every call in a test sees the fast 'ready' path.
    await startConversationStore({
      conversationsRoot: tmpConvRoot,
      projectsDir: path.join(tmpHome, '.claude', 'projects'),
      topicsDir: path.join(tmpHome, '.claude', 'topics'),
      device: 'test-device',
    });
  });

  afterEach(() => {
    stopConversationStore();
    vi.restoreAllMocks();
    try { fs.rmSync(tmpConvRoot, { recursive: true, force: true }); } catch {}
  });

  const RESUME_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

  function createNativeResume(handler: any, cwd?: string) {
    return handler('session:create')(
      { sender: { id: 1 } },
      { provider: 'native', resumeSessionId: RESUME_ID, cwd, name: 'Resuming…', skipPermissions: false },
    );
  }

  describe('session:create native resume — split refusal messages', () => {
    it("refuses with the 'hasn't synced' message when the folder resolves but its transcript is absent", async () => {
      const { handler } = setup({
        createSession: vi.fn(() => ({ id: RESUME_ID, name: 'Resuming…', cwd: '/tmp', status: 'active', provider: 'native' })),
      });
      // Record resolves via originalPath (an existing dir) but NO
      // <home>/.youcoded/sessions/<slug>/<id>.jsonl exists for that dir.
      const projDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-refusal-proj-'));
      await getConversationStore()!.upsert({
        provider: 'native', id: RESUME_ID,
        projectName: path.basename(projDir), originalPath: projDir,
      });
      await expect(createNativeResume(handler, '/nonexistent-cwd')).rejects.toThrow(
        "This conversation hasn't synced to this device yet — its transcript isn't here.",
      );
      fs.rmSync(projDir, { recursive: true, force: true });
    });

    it("refuses with the 'project folder isn't on this device' message when nothing resolves the record", async () => {
      const { handler } = setup({
        createSession: vi.fn(() => ({ id: RESUME_ID, name: 'Resuming…', cwd: '/tmp', status: 'active', provider: 'native' })),
      });
      // originalPath does not exist; projectName matches no managed root or
      // saved folder under the redirected HOME → resolver returns null.
      await getConversationStore()!.upsert({
        provider: 'native', id: RESUME_ID,
        projectName: 'no-such-project-anywhere', originalPath: '/definitely/not/here',
      });
      await expect(createNativeResume(handler, '/nonexistent-cwd')).rejects.toThrow(
        "This conversation's project folder ('no-such-project-anywhere') isn't on this device.",
      );
    });

    it('refuses an existing transcript without a readable header instead of returning an empty session', async () => {
      const folder = path.join(tmpHome, '.youcoded', 'sessions', nativeStoreSlug(tmpHome));
      fs.mkdirSync(folder, { recursive: true });
      const file = path.join(folder, `${RESUME_ID}.jsonl`);
      fs.writeFileSync(file, '');
      const destroySession = vi.fn(() => true);
      const { handler } = setup({
        createSession: vi.fn(() => ({ id: RESUME_ID, cwd: tmpHome, status: 'active', provider: 'native' })),
        destroySession,
      });
      try {
        await expect(createNativeResume(handler, tmpHome)).rejects.toThrow('saved data could not be read');
        expect(destroySession).toHaveBeenCalledWith(RESUME_ID);
      } finally { fs.rmSync(file, { force: true }); }
    });

    // 2026-09-27: the fallback branch (no usable cwd, no record) used to call
    // create() whenever a binding was given — appending a SECOND header to a file
    // that exists but gave no readable header, and starting with no memory.
    it('the fallback branch refuses an existing unreadable transcript instead of writing a second header', async () => {
      const folder = path.join(tmpHome, '.youcoded', 'sessions', nativeStoreSlug(tmpHome));
      fs.mkdirSync(folder, { recursive: true });
      const file = path.join(folder, `${RESUME_ID}.jsonl`);
      fs.writeFileSync(file, '');
      const { handler } = setup({
        createSession: vi.fn(() => ({ id: RESUME_ID, cwd: tmpHome, status: 'active', provider: 'native' })),
      });
      try {
        await expect(handler('session:create')(
          { sender: { id: 1 } },
          { provider: 'native', resumeSessionId: RESUME_ID, cwd: '/nonexistent-cwd', name: 'Resuming…', skipPermissions: false,
            binding: { providerId: 'openrouter', modelId: 'm' } },
        )).rejects.toThrow('saved data could not be read');
        expect(fs.readFileSync(file, 'utf8')).toBe('');   // nothing appended
      } finally { fs.rmSync(file, { force: true }); }
    });

    it("refuses with the 'saved data is missing' message when there is no record and no binding", async () => {
      const { handler } = setup({
        createSession: vi.fn(() => ({ id: RESUME_ID, name: 'Resuming…', cwd: '/tmp', status: 'active', provider: 'native' })),
      });
      // No store record, cwd fails existsSync, no binding → resume() false path.
      await expect(createNativeResume(handler, '/nonexistent-cwd')).rejects.toThrow(
        'This conversation could not be resumed — its saved data is missing.',
      );
    });
  });
});

// A resumed Claude Code session's pill used to stay on the 'Resuming...'
// placeholder for the life of the session: only native resumes re-applied the
// stored title (native-resume-title.ts). Destin, 2026-09-24: "we should fix
// the 'resuming' [name] as well". The pill now gets the same name the Resume
// browser row showed — the stored title, else the conversation's opening words.
describe('session:create Claude Code resume names the pill', () => {
  let tmpHome: string;
  let tmpConvRoot: string;
  let prevHome: string | undefined;
  let prevUserProfile: string | undefined;
  const CONV = '11111111-2222-3333-4444-555555555555';

  beforeAll(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-cc-title-'));
    prevHome = process.env.HOME;
    prevUserProfile = process.env.USERPROFILE;
    process.env.HOME = tmpHome;
    process.env.USERPROFILE = tmpHome;
  });
  afterAll(() => {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile;
  });
  beforeEach(async () => {
    tmpConvRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-cc-title-store-'));
    await startConversationStore({
      conversationsRoot: tmpConvRoot,
      projectsDir: path.join(tmpHome, '.claude', 'projects'),
      topicsDir: path.join(tmpHome, '.claude', 'topics'),
      device: 'test-device',
    });
    // The conversation's transcript, where Claude Code keeps it for this cwd.
    const dir = path.join(tmpHome, '.claude', 'projects', ccProjectSlug(tmpHome));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${CONV}.jsonl`), JSON.stringify({
      type: 'user', promptId: 'p1', timestamp: '2026-09-24T12:00:00.000Z', sessionId: CONV,
      message: { role: 'user', content: 'what did we decide about the scroll bug' },
    }) + '\n');
  });
  afterEach(() => {
    stopConversationStore();
    try { fs.rmSync(tmpConvRoot, { recursive: true, force: true }); } catch {}
  });

  const resume = (handler: any) => handler('session:create')(
    { sender: { id: 1 } },
    { provider: 'claude', resumeSessionId: CONV, cwd: tmpHome, name: 'Resuming...', skipPermissions: false },
  );
  const renamedTo = (send: any) => (send.mock.calls as any[][])
    .filter((c) => c[0] === 'session:renamed' && c[1] === 'desktop-cc-1').map((c) => c[2]);

  it('puts the stored title on the pill', async () => {
    await getConversationStore()!.upsert({ provider: 'claude', id: CONV, projectName: path.basename(tmpHome), originalPath: tmpHome, title: 'Scroll bug decision' });
    const { handler, mockWindow } = setup({
      createSession: vi.fn(() => ({ id: 'desktop-cc-1', name: 'Resuming...', cwd: tmpHome, status: 'active', provider: 'claude' })),
    });
    await resume(handler);
    await vi.waitFor(() => expect(renamedTo(mockWindow.webContents.send)).toEqual(['Scroll bug decision']));
  });

  it('with no stored title, uses the opening words the Resume browser row shows', async () => {
    const { handler, mockWindow } = setup({
      createSession: vi.fn(() => ({ id: 'desktop-cc-1', name: 'Resuming...', cwd: tmpHome, status: 'active', provider: 'claude' })),
    });
    await resume(handler);
    await vi.waitFor(() => expect(renamedTo(mockWindow.webContents.send)).toEqual(['what did we decide about the scroll bug']));
  });
});

// Native sessions are real Conversation Store records, so
// session:set-flag/set-tag/set-note/get-meta/browse read and write them like any
// other session. A write-only test would pass against a regression where the
// write silently vanishes into the WRONG bucket, so the acceptance here is a
// full ROUND TRIP: write, then read the SAME value back through BOTH
// session:get-meta AND session:browse.
describe('native session meta through the real store', () => {
  // A persisted native session is one with a file at
  // <home>/.youcoded/sessions/<slug>/<sessionId>.jsonl — that's exactly what
  // SessionStore.has() scans, and what NativeSessionHost.isNativeSessionId()
  // consults for a session that is NOT currently live. Real file, real
  // ConversationStore (createConversationStore against a tmpdir, unmocked) —
  // no fakes standing in for the thing this test exists to prove works.
  const NATIVE_ID = '11111111-2222-3333-4444-555555555555';
  const CC_ID = '99999999-8888-7777-6666-555555555555';

  let tmpHome: string;
  let tmpConvRoot: string;
  let prevHome: string | undefined;
  let prevUserProfile: string | undefined;

  // One home for the whole section — same reason as the refusal section above.
  beforeAll(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-meta-parity-'));
    // $HOME + USERPROFILE, never a homedir spy — see the refusal section.
    prevHome = process.env.HOME;
    prevUserProfile = process.env.USERPROFILE;
    process.env.HOME = tmpHome;
    process.env.USERPROFILE = tmpHome;
  });

  afterAll(() => {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile;
    // Deliberately not removed — see the refusal section's note: nothing
    // exposes a handle to await ProviderRegistry.init()'s background writes.
  });

  beforeEach(async () => {
    const slugDir = path.join(tmpHome, '.youcoded', 'sessions', 'test-project');
    fs.mkdirSync(slugDir, { recursive: true });
    fs.writeFileSync(
      path.join(slugDir, `${NATIVE_ID}.jsonl`),
      JSON.stringify({ v: 1, sessionId: NATIVE_ID, harnessId: 'assistant', cwd: '/tmp/test-project', createdAt: Date.now() }) + '\n',
    );
    tmpConvRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-meta-parity-store-'));
    // REAL store (design's acceptance: a fake would let a write-to-wrong-bucket
    // regression pass). noteFlagChanged/noteSessionNote buffer until the store
    // settles 'ready'/'unavailable' (conversations/service.ts) — awaiting start
    // here means every call in a test sees the fast 'ready' path.
    await startConversationStore({
      conversationsRoot: tmpConvRoot,
      projectsDir: path.join(tmpHome, '.claude', 'projects'),
      topicsDir: path.join(tmpHome, '.claude', 'topics'),
      device: 'test-device',
    });
  });

  afterEach(() => {
    stopConversationStore();
    vi.restoreAllMocks();
    try { fs.rmSync(tmpConvRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }); } catch {}
  });

  describe('native session meta — round trip', () => {
    it('tag → persist → get-meta and browse both return it for a native session', async () => {
      const { handler } = setup();

      const setRes = await handler('session:set-tag')({ sender: { id: 1 } }, { sessionId: NATIVE_ID, tagId: 'tag_physics', value: true });
      expect(setRes).toEqual({ ok: true });

      const meta = await handler('session:get-meta')({ sender: { id: 1 } }, { sessionId: NATIVE_ID });
      expect(meta).toMatchObject({ tags: ['tag_physics'], note: '', supported: true });

      const rows = await handler('session:browse')();
      const row = rows.find((r: any) => r.sessionId === NATIVE_ID);
      expect(row).toBeTruthy();
      expect(row.provider).toBe('native');
      expect(row.tags).toEqual(['tag_physics']);
    });

    it('note → persist → get-meta returns it for a native session', async () => {
      const { handler } = setup();

      const setRes = await handler('session:set-note')({ sender: { id: 1 } }, { sessionId: NATIVE_ID, note: 'debugging the spinner regex' });
      expect(setRes).toEqual({ ok: true });

      const meta = await handler('session:get-meta')({ sender: { id: 1 } }, { sessionId: NATIVE_ID });
      expect(meta).toMatchObject({ note: 'debugging the spinner regex', supported: true });
    });

    it('a reserved flag round-trips for a native session (previously refused outright)', async () => {
      const { handler } = setup();

      const setRes = await handler('session:set-flag')({ sender: { id: 1 } }, { sessionId: NATIVE_ID, flag: 'priority', value: true });
      expect(setRes).toEqual({ ok: true });

      const rows = await handler('session:browse')();
      const row = rows.find((r: any) => r.sessionId === NATIVE_ID);
      expect(row?.flags).toMatchObject({ priority: true });
    });

    it('broadcast fires only after the record is readable', async () => {
      const { handler, mockWindow } = setup();
      const recordPath = path.join(tmpConvRoot, 'native', `${NATIVE_ID}.json`);
      let sawTagAtBroadcastTime: boolean | null = null;

      (mockWindow.webContents.send as any).mockImplementation((channel: string, ...args: any[]) => {
        if (channel !== 'session:meta-changed') return;
        // By the time sendForSession runs, the handler has already AWAITED
        // noteFlagChanged's write — read the file synchronously right here to
        // prove the record landed BEFORE this broadcast, not concurrently with
        // or after it (which would let a listener refetch and "confirm" a
        // change that hadn't actually persisted yet — the exact 2026-07-19
        // incident shape, just for the persistence-timing dimension).
        try {
          const rec = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
          sawTagAtBroadcastTime = !!rec?.flags?.['tag:tag_physics']?.value;
        } catch {
          sawTagAtBroadcastTime = false;
        }
      });

      const res = await handler('session:set-tag')({ sender: { id: 1 } }, { sessionId: NATIVE_ID, tagId: 'tag_physics', value: true });
      expect(res.ok).toBe(true);
      expect(sawTagAtBroadcastTime).toBe(true);
    });
  });

  // C1 (final review): a native record can exist in the store WITHOUT a local
  // ~/.youcoded/sessions file — the record synced from a peer but its transcript
  // hasn't been materialized here yet (Task 5 exposes full meta controls on such
  // store-only browse rows). isNativeSessionId() returns FALSE for it (SessionStore
  // .has() is live/on-disk only), so the OLD sessionProviderFor(isNativeSessionId
  // ? 'native' : 'claude') tagged it 'claude' → SEEDED a claude/<id>.json phantom
  // (blank transcriptRef, EPOCH lastActive) that syncs out and shadows the real
  // native record. The fix probes the store's native bucket before defaulting.
  describe('store-only native record — meta routes to the native bucket (C1)', () => {
    // UUID-shaped so it passes the store id guard; deliberately NOT the NATIVE_ID
    // that beforeEach lays a sessions file down for — this id has a store record
    // but NO ~/.youcoded/sessions file, so isNativeSessionId() answers false.
    const STORE_ONLY_ID = '22222222-3333-4444-5555-666666666666';

    async function seedStoreOnlyNative() {
      const store = getConversationStore()!;
      // A realistic synced-but-not-materialized native record: real activity, a
      // native-lane transcriptRef pointing at the space copy that hasn't been
      // pulled to ~/.youcoded/sessions on THIS device yet.
      await store.upsert({
        id: STORE_ONLY_ID,
        provider: 'native',
        lastActive: new Date().toISOString(),
        title: 'synced native session',
        transcriptRef: `native/transcripts/test-project/${STORE_ONLY_ID}.jsonl`,
      });
    }

    it('set-tag writes native/, creates NO claude phantom, and survives phantom-prune', async () => {
      const { handler } = setup();
      await seedStoreOnlyNative();
      // Precondition: no sessions file for this id, so it is NOT isNativeSessionId.
      const sessionsFile = path.join(tmpHome, '.youcoded', 'sessions', 'test-project', `${STORE_ONLY_ID}.jsonl`);
      expect(fs.existsSync(sessionsFile)).toBe(false);

      const res = await handler('session:set-tag')({ sender: { id: 1 } }, { sessionId: STORE_ONLY_ID, tagId: 'tag_physics', value: true });
      expect(res).toEqual({ ok: true });

      // The tag landed in the NATIVE bucket...
      const nativePath = path.join(tmpConvRoot, 'native', `${STORE_ONLY_ID}.json`);
      const nativeRec = JSON.parse(fs.readFileSync(nativePath, 'utf8'));
      expect(nativeRec.flags['tag:tag_physics']?.value).toBe(true);
      // ...and NO claude phantom was seeded.
      const claudePath = path.join(tmpConvRoot, 'claude', `${STORE_ONLY_ID}.json`);
      expect(fs.existsSync(claudePath)).toBe(false);

      // get-meta reads it back from the native bucket (same routing on the read).
      const meta = await handler('session:get-meta')({ sender: { id: 1 } }, { sessionId: STORE_ONLY_ID });
      expect(meta).toMatchObject({ tags: ['tag_physics'], supported: true });

      // pruneNativePhantomRecords (which only ever touches the claude bucket)
      // leaves the correctly-routed native record untouched.
      const pruned = await pruneNativePhantomRecords({ nativeHomeRoot: tmpHome });
      expect(pruned).toBe(0);
      expect(fs.existsSync(nativePath)).toBe(true);
      const stillTagged = JSON.parse(fs.readFileSync(nativePath, 'utf8'));
      expect(stillTagged.flags['tag:tag_physics']?.value).toBe(true);
    });

    it('set-note routes to the native bucket too', async () => {
      const { handler } = setup();
      await seedStoreOnlyNative();
      const res = await handler('session:set-note')({ sender: { id: 1 } }, { sessionId: STORE_ONLY_ID, note: 'peer-synced note' });
      expect(res).toEqual({ ok: true });
      const nativeRec = JSON.parse(fs.readFileSync(path.join(tmpConvRoot, 'native', `${STORE_ONLY_ID}.json`), 'utf8'));
      expect(nativeRec.note).toBe('peer-synced note');
      expect(fs.existsSync(path.join(tmpConvRoot, 'claude', `${STORE_ONLY_ID}.json`))).toBe(false);
    });
  });

  describe('Claude Code sessions — unaffected by the native unlock (regression)', () => {
    it('set-flag on a CC id still succeeds', async () => {
      const { handler } = setup();
      const res = await handler('session:set-flag')({ sender: { id: 1 } }, { sessionId: CC_ID, flag: 'complete', value: true });
      expect(res.ok).toBe(true);
    });

    it('set-flag on a LIVE CC session with no hook mapping yet still returns ok:true', async () => {
      // The pre-existing phantom-record gate skips the store WRITE here (the
      // desktop id isn't mapped to a claude id yet), but the flag re-applies
      // once the SessionStart hook lands the mapping — so this must NOT surface
      // as a failure the renderer reverts. Regression guard carried forward from
      // the retired stopgap test: canWriteStoreRecord's CC live-before-mapping
      // gate is untouched by this task, only its native-false branch was removed.
      const { handler } = setup({
        getSession: vi.fn(() => ({ id: CC_ID, name: 'live', cwd: '/tmp', status: 'active' })),
      });
      const res = await handler('session:set-flag')({ sender: { id: 1 } }, { sessionId: CC_ID, flag: 'priority', value: true });
      expect(res.ok).toBe(true);
      expect(res.unsupported).toBeUndefined();
    });

    it('get-meta on a CC id reports supported:true', async () => {
      const { handler } = setup();
      const meta = await handler('session:get-meta')({ sender: { id: 1 } }, { sessionId: CC_ID });
      expect(meta.supported).toBe(true);
    });

    it('an unknown flag name is still rejected before any provider logic', async () => {
      // Validation error, not a provider-derived path — ordering matters so a
      // typo surfaces as a typo even on a native session id.
      const { handler } = setup();
      const res = await handler('session:set-flag')({ sender: { id: 1 } }, { sessionId: NATIVE_ID, flag: 'bogus', value: true });
      expect(res.ok).toBe(false);
      expect(res.unsupported).toBeUndefined();
      expect(res.error).toContain('bogus');
    });
  });
});

// Welcome back (design 2026-09-24 §2, plan T2). Each hook is pinned against a
// fake store — `welcome-back-store.test.ts` (T1) already covers the store's
// own state machine, so these only prove ipc-handlers.ts calls it at the
// right moments, with the right ids.
describe('Welcome back tracking hooks', () => {
  function makeFakeStore() {
    return {
      ready: Promise.resolve(),
      track: vi.fn(), untrack: vi.fn(), remap: vi.fn(),
      offerIds: vi.fn(() => []), forget: vi.fn(),
      flush: vi.fn(async () => {}), startup: vi.fn(async () => {}),
    };
  }
  const mainWindow = () => ({ webContents: { send: vi.fn() }, isDestroyed: () => false } as any);
  const skillProvider = () => ({ configStore: { getPackages: vi.fn(() => ({})) } } as any);

  it('a resumed session is tracked at creation (already has messages — S-sent)', async () => {
    const ipc = { handle: vi.fn(), on: vi.fn() };
    const manager: any = {
      createSession: vi.fn(() => ({ id: 'desktop-r1', provider: 'claude', cwd: '/tmp', status: 'active' })),
      getSession: vi.fn(() => undefined), listSessions: vi.fn(() => []),
      destroySession: vi.fn(() => true), on: vi.fn(), sendInput: vi.fn(), resizeSession: vi.fn(),
    };
    const store = makeFakeStore();
    registerWithRuntime(registerIpcHandlers, ipc as any, manager, mainWindow(), skillProvider(),
      undefined as any, undefined, undefined, undefined, undefined, undefined, undefined, store as any);
    const open = (ipc.handle as any).mock.calls.find((c: any) => c[0] === 'session:create')[1];
    await open({ sender: { id: 1 } }, { name: 'Resume', cwd: '/tmp', skipPermissions: false, resumeSessionId: 'conv-1' });
    expect(store.track).toHaveBeenCalledWith('desktop-r1', 'conv-1', 'claude', false);
  });

  it('SESSION_DESTROY untracks the session; destroySession alone (an ordinary exit) does not', async () => {
    const ipc = { handle: vi.fn(), on: vi.fn() };
    const manager: any = {
      createSession: vi.fn(), getSession: vi.fn(() => undefined), listSessions: vi.fn(() => []),
      destroySession: vi.fn(() => true), on: vi.fn(), sendInput: vi.fn(), resizeSession: vi.fn(),
    };
    const store = makeFakeStore();
    registerWithRuntime(registerIpcHandlers, ipc as any, manager, mainWindow(), skillProvider(),
      undefined as any, undefined, undefined, undefined, undefined, undefined, undefined, store as any);

    // An ordinary process exit calls sessionManager.destroySession directly —
    // exactly like session-exit/destroyAll do — and must NOT untrack: that is
    // the case a crash or a quit must leave tracked (S-other-quit).
    manager.destroySession('desktop-d1');
    expect(store.untrack).not.toHaveBeenCalled();

    // The user's own X goes through the SESSION_DESTROY IPC handler instead.
    const destroy = (ipc.handle as any).mock.calls.find((c: any) => c[0] === 'session:destroy')[1];
    await destroy({}, { sessionId: 'desktop-d1' });
    expect(store.untrack).toHaveBeenCalledWith('desktop-d1');
  });

  // A phone's own X is the same explicit close: session:destroy is one table entry, so it runs the computer's
  // teardown and untracks. It used to run a shorter body of its own and needed its own untrack hook.
  it('a session a phone closes is untracked too, and one whose close fails is not', async () => {
    const ipc = { handle: vi.fn(), on: vi.fn() };
    const manager: any = {
      createSession: vi.fn(), getSession: vi.fn(() => undefined), listSessions: vi.fn(() => []),
      destroySession: vi.fn(() => true), on: vi.fn(), sendInput: vi.fn(), resizeSession: vi.fn(),
    };
    const store = makeFakeStore();
    registerWithRuntime(registerIpcHandlers, ipc as any, manager, mainWindow(), skillProvider(),
      undefined as any, undefined, undefined, undefined, undefined, undefined, undefined, store as any);
    const phone = { door: 'remote', runtime: null, broadcast: () => {} } as any;
    const destroy = (id: string) => findChannel('session:destroy')!.handler({ sessionId: id }, phone);
    expect(await destroy('desktop-p1')).toBe(true);
    expect(store.untrack).toHaveBeenCalledWith('desktop-p1');
    store.untrack.mockClear();
    manager.destroySession.mockReturnValueOnce(false);
    expect(await destroy('desktop-p2')).toBe(false);
    expect(store.untrack).not.toHaveBeenCalled();
  });

  it('the first user-message transcript event tracks a brand-new session, once', async () => {
    const { TranscriptWatcher } = await import('../src/main/transcript-watcher');
    const listeners: Record<string, Array<(...args: any[]) => void>> = {};
    const onSpy = vi.spyOn(TranscriptWatcher.prototype, 'on').mockImplementation(function (this: any, event: string | symbol, cb: any) {
      (listeners[event as string] ??= []).push(cb);
      return this;
    } as any); // WHY cast: a `this`-returning stub cannot satisfy the EventEmitter overload
    try {
      const ipc = { handle: vi.fn(), on: vi.fn() };
      const hookRelay = { on: vi.fn(), start: vi.fn() };
      const manager: any = {
        createSession: vi.fn(() => ({ id: 'desktop-c2', provider: 'claude', cwd: '/tmp', status: 'active' })),
        getSession: vi.fn(() => ({ id: 'desktop-c2', provider: 'claude', cwd: '/tmp' })), listSessions: vi.fn(() => []),
        destroySession: vi.fn(() => true), on: vi.fn(), sendInput: vi.fn(), resizeSession: vi.fn(),
      };
      const store = makeFakeStore();
      registerWithRuntime(registerIpcHandlers, ipc as any, manager, mainWindow(), skillProvider(),
        undefined as any, hookRelay as any, undefined, undefined, undefined, undefined, undefined, store as any);

      // A brand-new (non-resume) session gets its sessionIdMap entry from CC's
      // own SessionStart hook, not from creation — the LAST 'hook-event'
      // listener registered is the remap one (the FIRST is a status-push
      // trigger that isn't under test here and must not run against these fakes).
      const hookEvent = (hookRelay.on as any).mock.calls.findLast((c: any) => c[0] === 'hook-event')![1] as any;
      hookEvent({ sessionId: 'desktop-c2', payload: { session_id: 'conv-2', hook_event_name: 'SessionStart', source: 'startup' } });
      // Mapped, but no message yet — not remembered (S-sent: at least one message).
      expect(store.track).not.toHaveBeenCalled();

      const emit = listeners['transcript-event']?.[0];
      expect(emit).toBeTypeOf('function');
      const event = { type: 'user-message', sessionId: 'desktop-c2', uuid: 'u1', timestamp: 1, data: { text: 'hi' } };
      emit!(event);
      emit!(event); // a second message must not re-track — one write per session
      expect(store.track).toHaveBeenCalledTimes(1);
      expect(store.track).toHaveBeenCalledWith('desktop-c2', 'conv-2', 'claude', false);
    } finally { onSpy.mockRestore(); }
  });

  it('a hook that arrives after its chat closed is not mapped or watched again', () => {
    const hookRelay = { on: vi.fn(), start: vi.fn() };
    const manager: any = {
      createSession: vi.fn(), getSession: vi.fn(() => undefined), listSessions: vi.fn(() => []),
      destroySession: vi.fn(() => true), on: vi.fn(), sendInput: vi.fn(), resizeSession: vi.fn(),
    };
    const store = makeFakeStore();
    registerWithRuntime(registerIpcHandlers, { handle: vi.fn(), on: vi.fn() } as any, manager, mainWindow(), skillProvider(),
      undefined as any, hookRelay as any, undefined, undefined, undefined, undefined, undefined, store as any);
    const hook = (hookRelay.on as any).mock.calls.findLast((c: any) => c[0] === 'hook-event')![1] as any;
    hook({ sessionId: 'closed', payload: { session_id: 'conv', hook_event_name: 'PostToolUse' } });
    expect(store.remap).not.toHaveBeenCalled(); // the step taken just before its watchers are started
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
      const manager: any = {
        createSession: vi.fn(() => info), getSession: vi.fn(() => info), listSessions: vi.fn(() => [info]),
        destroySession: vi.fn(() => true), on: vi.fn(), sendInput: vi.fn(), resizeSession: vi.fn(),
      };
      registerWithRuntime(registerIpcHandlers, { handle: vi.fn(), on: vi.fn() } as any, manager, mainWindow(), skillProvider(),
        undefined as any, hookRelay as any, undefined, undefined, undefined, undefined, undefined, makeFakeStore() as any);
      const hook = (hookRelay.on as any).mock.calls.findLast((c: any) => c[0] === 'hook-event')![1] as any;
      const launched = (id: string) => hook({ sessionId: 'w1', payload: { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: {}, tool_response: { backgroundTaskId: id } } });
      launched('c1'); launched('c2');
      expect(ids()).toEqual(['c1', 'c2']);
      listeners['transcript-event'][0]({ type: 'background-task', sessionId: 'w1', uuid: 'n', timestamp: 1, data: { backgroundTask: { taskIds: ['c1'], status: 'completed' } } });
      expect(ids()).toEqual(['c2']);
      for (const c of manager.on.mock.calls) if (c[0] === 'session-exit') c[1]('w1', 0);
      launched('c3');
      expect(ids()).toEqual(['c3']);
    } finally { onSpy.mockRestore(); said.mockRestore(); }
  });

  it("a SessionStart remap updates a tracked session's remembered conversation id", async () => {
    const ipc = { handle: vi.fn(), on: vi.fn() };
    const hookRelay = { on: vi.fn(), start: vi.fn() };
    const manager: any = {
      createSession: vi.fn(() => ({ id: 'desktop-c3', provider: 'claude', cwd: '/tmp', status: 'active' })),
      getSession: vi.fn(() => ({ id: 'desktop-c3', provider: 'claude', cwd: '/tmp' })), listSessions: vi.fn(() => []),
      destroySession: vi.fn(() => true), on: vi.fn(), sendInput: vi.fn(), resizeSession: vi.fn(),
    };
    const store = makeFakeStore();
    registerWithRuntime(registerIpcHandlers, ipc as any, manager, mainWindow(), skillProvider(),
      undefined as any, hookRelay as any, undefined, undefined, undefined, undefined, undefined, store as any);
    const open = (ipc.handle as any).mock.calls.find((c: any) => c[0] === 'session:create')[1];
    await open({ sender: { id: 1 } }, { name: 'Resume', cwd: '/tmp', skipPermissions: false, resumeSessionId: 'conv-old' });
    store.remap.mockClear();

    const hookEvent = (hookRelay.on as any).mock.calls.findLast((c: any) => c[0] === 'hook-event')![1] as any;
    // /clear rotation: SessionStart reports a NEW claude id for the same desktop session.
    hookEvent({ sessionId: 'desktop-c3', payload: { session_id: 'conv-new', hook_event_name: 'SessionStart', source: 'clear' } });
    expect(store.remap).toHaveBeenCalledWith('desktop-c3', 'conv-new');
  });
});
