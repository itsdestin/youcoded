import {
  describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach,
} from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { nativeStoreSlug, ccProjectSlug } from '../src/main/slug-encoding';

// Mock electron before importing ipc-handlers: the families it wires import electron at module scope.
vi.mock('electron', () => {
  // getAllWindows is static: broadcastToAllWindows needs an iterable or the tag handlers throw first.
  const BrowserWindowMock: any = vi.fn(() => ({ loadURL: vi.fn(), on: vi.fn(), webContents: { send: vi.fn() } }));
  BrowserWindowMock.getAllWindows = vi.fn(() => []);
  BrowserWindowMock.fromWebContents = vi.fn(() => ({ focus: vi.fn(), show: vi.fn(), isMinimized: () => false }));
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
import { startConversationStore, stopConversationStore, getConversationStore } from '../src/main/conversations/service';
import { startTagRegistry } from '../src/main/conversations/tag-registry-service';

// No test here may touch the network: registerIpcHandlers starts a real update check whose reply lands mid-test.
// Any socket or fetch is recorded and fails the file in afterAll.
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
      // The shared update service can announce after this test ended, and the status push then reads sessions.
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
    expect(uninstall).toHaveBeenCalledWith('some-other-plugin', expect.any(Function));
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

  it.each([1, 0])('a Claude chat ending with code %i tells the screen what Resume needs only when it crashed', async (code) => {
    const ipc = { handle: vi.fn(), on: vi.fn() };
    const info = { id: 'desk-1', provider: 'claude', cwd: '/tmp/my.project', status: 'active' };
    const manager = {
      createSession: vi.fn(() => info), getSession: vi.fn(() => undefined),
      destroySession: vi.fn(() => true), listSessions: vi.fn(() => []),
      on: vi.fn(), sendInput: vi.fn(), resizeSession: vi.fn(),
    };
    const send = vi.fn();
    registerWithRuntime(registerIpcHandlers, ipc as any, manager as any,
      { webContents: { send }, isDestroyed: () => false } as any,
      { configStore: { getPackages: vi.fn(() => ({})) } } as any);
    const heard = (name: string, ...args: unknown[]) => { for (const [, cb] of manager.on.mock.calls.filter((c: any) => c[0] === name)) cb(...args); };
    const open = (ipc.handle as any).mock.calls.find((c: any) => c[0] === 'session:create')[1];
    await open({ sender: { id: 1 } }, { name: 'Resume', cwd: info.cwd, skipPermissions: false, resumeSessionId: 'c1' });
    heard('session-created', info);
    heard('session-exit', info.id, code, 'claude');
    expect(send.mock.calls.find((c) => c[0] === 'session:destroyed')!.slice(1)).toEqual(code === 0 ? [info.id, 0]
      : [info.id, 1, { claudeSessionId: 'c1', projectSlug: '-tmp-my-project', projectPath: '/tmp/my.project' }]);
  });

  it('starts no Claude chat without Claude Code, and asks only for Claude chats', async () => {
    const ipc = { handle: vi.fn(), on: vi.fn() };
    const manager = {
      createSession: vi.fn(() => ({ id: 'sh1', provider: 'shell', cwd: '/tmp', status: 'active' })), getSession: vi.fn(() => undefined),
      destroySession: vi.fn(() => true), listSessions: vi.fn(() => []), on: vi.fn(), sendInput: vi.fn(), resizeSession: vi.fn(),
      ensureClaudeCode: vi.fn(async () => { throw new Error('not installed'); }),
    };
    registerWithRuntime(registerIpcHandlers, ipc as any, manager as any,
      { webContents: { send: vi.fn() }, isDestroyed: () => false } as any,
      { configStore: { getPackages: vi.fn(() => ({})) } } as any);
    const open = (ipc.handle as any).mock.calls.find((c: any) => c[0] === 'session:create')[1];
    await expect(open({ sender: { id: 1 } }, { name: 'Resume', cwd: '/tmp', skipPermissions: false, resumeSessionId: 'c-missing' })).rejects.toThrow('not installed');
    expect(manager.createSession).not.toHaveBeenCalled();
    await open({ sender: { id: 1 } }, { name: 'n', cwd: '/tmp', skipPermissions: false, provider: 'shell' });
    expect(manager.ensureClaudeCode).toHaveBeenCalledTimes(1);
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
    const ownerContents = { id: 1, send: vi.fn() };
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
    const again = await create({ sender: { id: from } }, { name: 'Resume', cwd: '/tmp', skipPermissions: false, resumeSessionId: 'c1' });
    expect(again).toMatchObject({ ...info, reused: true });
    // Window 1 owns it. Any other asker is told so, or it would add a tab that never updates and whose X ends the real chat.
    expect((again as any).elsewhere).toBe(from === 1 ? undefined : true);
    expect(ownerContents.send).toHaveBeenCalledWith('session:focus-request', info.id);
    expect(manager.createSession).toHaveBeenCalledOnce();
    expect(registry.assignSession).toHaveBeenCalledOnce();
  });

  // Through the REAL RemoteServer into the shared create path: a stubbed create could not fail.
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

  // A phone-opened session has no owning window; its events go to the primary window, so only that window (while it
  // lives) is asked to select it on a desktop reopen.
  it.each([{ mainClosed: false }, { mainClosed: true }])('an ownerless reopened writer focuses the primary window only while it is open (closed: $mainClosed)', async ({ mainClosed }) => {
    const { webContents, BrowserWindow } = await import('electron');
    const leaderContents = { send: vi.fn() };
    vi.mocked(webContents.fromId).mockReset();
    vi.mocked(webContents.fromId).mockImplementation((id: number) => (id === 7 ? leaderContents : undefined) as any);
    const focus = vi.fn();
    (BrowserWindow as any).fromWebContents = vi.fn(() => ({ focus, show: vi.fn(), isMinimized: () => false }));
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
  // A native resume with no saved data and no binding must surface session-error, not a silently empty live chat.
  it('rejects and tears down a resumed id without a native harness', async () => {
    const mockIpcMain = { handle: vi.fn(), on: vi.fn() };
    const mockSessionManager = {
      // Native resume uses resumeSessionId AS the id; it was never persisted, so resume() returns false.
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
    // A resume is tracked as "open" at once, so every failure branch must untrack it or Welcome back re-offers it.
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

  // A "No folder" conversation from a phone must open in the app's private empty folder, via the shared create.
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

// The chatsearch snapshot stores tag LABELS, so renaming or deleting a tag must signal a rebuild.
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

describe('dialog:open-file attachment picker filters', () => {
  // The paperclip picker must open showing ALL files, so pass NO `filters` key: with any list, Linux portal
  // (electron#43491) and Windows (electron#19492) default to the first named category, and a lone '*' filter hides
  // extensionless files on Linux.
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
    // The sound picker's default IS its first filter (Audio Files): do not reorder the list.
    const options = await getDialogOptions('dialog:open-sound');
    const names = options.filters.map((f: { name: string }) => f.name);
    expect(names[0]).toBe('Audio Files');
    expect(options.filters.at(-1)).toEqual({ name: 'All Files', extensions: ['*'] });
  });
});

// The 10 s status push: unchanged payload not re-sent, no work while no window is visible and no phone connected,
// and a push at once on the first look afterwards.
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
    // The update status comes from ONE shared service, so hold it still: a real check landing between ticks changes
    // the payload.
    const { getUpdateService } = await import('../src/main/update-service');
    updateStatus = vi.spyOn(getUpdateService(), 'getUpdateStatus').mockReturnValue(
      { current: '0.0.0-test', latest: '0.0.0-test', update_available: false, download_url: null } as any,
    );
    // A status change pushes at once regardless of audience; an earlier check settling mid-test is one push too many.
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
    // A SET of listeners, as the real server: two pushes listen.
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
    expect(pushed.agyNotice).toEqual({ needed: true, plugin: true });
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

// Closing a whole window drops its chats from Welcome back from main.ts. The same chat opened again must be remembered again.
describe('Welcome back after a window closed with its chats', () => {
  it('forgets through the same path, so a reopened chat is tracked again', async () => {
    const { untrackClosedChat } = await import('../src/main/app-signals');
    const store = { ready: Promise.resolve(), track: vi.fn(), untrack: vi.fn(), remap: vi.fn(), offerIds: vi.fn(() => []), forget: vi.fn() };
    const { handler } = setup({ createSession: vi.fn(() => ({ id: 'desk-1', name: 'x', cwd: '/tmp', status: 'active', provider: 'claude' })) }, store);
    const resume = (id: string) => handler('session:create')({ sender: { id: 1 } }, { name: 'x', cwd: '/tmp', skipPermissions: false, resumeSessionId: id });
    await resume('conv-1');
    expect(store.track).toHaveBeenCalledTimes(1);
    untrackClosedChat('desk-1');
    expect(store.untrack).toHaveBeenCalledWith('desk-1');
    await resume('conv-2');
    expect(store.track).toHaveBeenCalledTimes(2);
  });

  it('keeps the chat\'s saved questions: only closing the chat itself removes its Inbox card', async () => {
    const { untrackClosedChat } = await import('../src/main/app-signals');
    const { setInboxService } = await import('../src/main/inbox/inbox-service');
    const store = { ready: Promise.resolve(), track: vi.fn(), untrack: vi.fn(), remap: vi.fn(), offerIds: vi.fn(() => []), forget: vi.fn() };
    const { handler } = setup({}, store);
    const inbox = { chatClosed: vi.fn(), schedule: vi.fn() };
    setInboxService(inbox as never);
    try {
      untrackClosedChat('desk-1'); // the window closed with "Resume on Next Launch?" off
      expect(store.untrack).toHaveBeenCalledWith('desk-1');
      expect(inbox.chatClosed).not.toHaveBeenCalled();
      await handler('session:destroy')({ sender: { id: 1 } }, 'desk-1');
      expect(inbox.chatClosed).toHaveBeenCalledTimes(1);
    } finally { setInboxService(null); }
  });
});

// Mocks wired through the REAL registerIpcHandlers; handler(channel) returns what it registered.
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

  // One home for the whole section, never deleted mid-run: unawaited init writes ~/.youcoded and would raise ENOENT.
  beforeAll(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-refusal-'));
    // Redirect via $HOME, not spyOn(os, 'homedir'): native-home.ts imports os as a namespace. USERPROFILE too (Windows).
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
    // A REAL store, so a write to the wrong bucket cannot pass. Await start: writes buffer until it settles.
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
        "This conversation hasn't synced to this device yet — its messages aren't here.",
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

    // The fallback branch must not call create() on an existing unreadable file (a second header, no memory).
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

// A resumed Claude Code pill takes the stored title, else the opening words, never staying 'Resuming...'.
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

  // A crashed chat keeps its tab, so its tags and note can still be set: they belong to the conversation, never to the tab's id.
  const crash = async (opts: Record<string, unknown>) => {
    let live: any;
    const on = vi.fn();
    const { handler } = setup({
      on,
      createSession: vi.fn(() => (live = { id: 'desktop-cc-1', name: 'x', cwd: tmpHome, status: 'active', provider: 'claude' })),
      getSession: vi.fn(() => live),
    });
    await handler('session:create')({ sender: { id: 1 } }, { provider: 'claude', cwd: tmpHome, name: 'x', skipPermissions: false, ...opts });
    live = undefined;
    for (const [, exit] of on.mock.calls.filter((c: any) => c[0] === 'session-exit')) exit('desktop-cc-1', 1, 'claude');
    return (channel: string, payload: object) => handler(channel)({ sender: { id: 1 } }, { sessionId: 'desktop-cc-1', ...payload });
  };
  const record = (id: string) => path.join(tmpConvRoot, 'claude', `${id}.json`);

  // Nothing is saved for a terminal, so the Close prompt must not offer a note, tags, Pin or Complete.
  it('tells the screen a terminal cannot be noted or tagged', async () => {
    const { handler } = setup({
      getSession: vi.fn(() => ({ id: 'desktop-cc-1', name: 'fish', cwd: tmpHome, status: 'active', provider: 'shell' })),
    });
    expect(await handler('session:get-meta')({ sender: { id: 1 } }, { sessionId: 'desktop-cc-1' }))
      .toMatchObject({ supported: false, unsupportedReason: "Terminals aren't saved, so they can't have notes or tags." });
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

// Native sessions are real Conversation Store records. Tests do a full round trip (write, then read through get-meta
// and browse): a write into the wrong bucket would pass a write-only test.
describe('native session meta through the real store', () => {
  // Persisted native = a real file at <home>/.youcoded/sessions/<slug>/<id>.jsonl (what SessionStore.has() scans),
  // with a real ConversationStore.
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
    // A REAL store, so a write to the wrong bucket cannot pass. Await start: writes buffer until it settles.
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

    it('browse with includeOpen names the open chat to switch to', async () => {
      const { handler, mockSessionManager } = setup() as any;
      mockSessionManager.listSessions.mockReturnValue([{ id: NATIVE_ID, provider: 'native' }]);

      const rows = await handler('session:browse')({ sender: { id: 1 } }, { includeOpen: true });
      expect(rows.find((r: any) => r.sessionId === NATIVE_ID)).toMatchObject({ open: true, openSessionId: NATIVE_ID });
      expect((await handler('session:browse')()).some((r: any) => r.sessionId === NATIVE_ID)).toBe(false);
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
        // Read synchronously here: the record must be on disk BEFORE the broadcast.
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

  // A synced native record can exist in the store with no local transcript (isNativeSessionId false); meta must go to
  // the native bucket, not seed a claude/<id>.json phantom that shadows it.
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

    it('set-tag writes native/, creates NO claude phantom', async () => {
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
      // The id is not mapped yet, so the write is skipped and re-applies after SessionStart: not a failure to revert.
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

// Welcome back: only that ipc-handlers calls the store at the right moments (welcome-back-store.test.ts covers it).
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

  // A phone's close is the same explicit close: it untracks.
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

  it('closing a chat that already crashed drops it from Welcome back', async () => {
    const ipc = { handle: vi.fn(), on: vi.fn() };
    const manager: any = {
      createSession: vi.fn(), getSession: vi.fn(() => undefined), listSessions: vi.fn(() => []),
      destroySession: vi.fn(() => false), on: vi.fn(), sendInput: vi.fn(), resizeSession: vi.fn(),
    };
    const store = makeFakeStore();
    registerWithRuntime(registerIpcHandlers, ipc as any, manager, mainWindow(), skillProvider(),
      undefined as any, undefined, undefined, undefined, undefined, undefined, undefined, store as any);
    for (const [event, listener] of manager.on.mock.calls) if (event === 'session-exit') listener('desktop-c1', 1);
    expect(store.untrack).not.toHaveBeenCalled(); // the crash itself keeps it: a restart still offers it
    await findChannel('session:destroy')!.handler({ sessionId: 'desktop-c1' }, { door: 'remote', runtime: null, broadcast: () => {} } as any);
    expect(store.untrack).toHaveBeenCalledWith('desktop-c1');
  });

  it('closing a crashed chat removes it from every screen, and a phone is told how to resume it', async () => {
    const ipc = { handle: vi.fn(), on: vi.fn() };
    const manager: any = {
      createSession: vi.fn(), getSession: vi.fn(() => undefined), listSessions: vi.fn(() => []),
      destroySession: vi.fn(() => false), on: vi.fn(), sendInput: vi.fn(), resizeSession: vi.fn(),
    };
    const remote: any = new Proxy({} as Record<string, any>, {
      get: (made, key: string) => (key === 'then' ? undefined : (made[key] ??= vi.fn())),
    });
    const window = mainWindow();
    registerWithRuntime(registerIpcHandlers, ipc as any, manager, window, skillProvider(),
      undefined as any, undefined, undefined, remote);
    for (const [event, listener] of manager.on.mock.calls) if (event === 'session-exit') listener('desktop-c9', 1);
    window.webContents.send.mockClear();
    await findChannel('session:destroy')!.handler({ sessionId: 'desktop-c9' }, { door: 'remote', runtime: null, broadcast: () => {} } as any);
    expect(window.webContents.send).toHaveBeenCalledWith('session:destroyed', 'desktop-c9', 0);
    expect(remote.announceClosed).toHaveBeenCalledWith('desktop-c9');
  });

  it('closing a crashed chat reaches a second window that holds it, not only the leader', async () => {
    const { webContents } = await import('electron');
    const second = { send: vi.fn(), isDestroyed: () => false };
    const leader = { send: vi.fn(), isDestroyed: () => false };
    vi.mocked(webContents.fromId).mockReset();
    vi.mocked(webContents.fromId).mockImplementation((id: number) => (id === 7 ? leader : second) as any);
    const ipc = { handle: vi.fn(), on: vi.fn() };
    const manager: any = {
      createSession: vi.fn(), getSession: vi.fn(() => undefined), listSessions: vi.fn(() => []),
      destroySession: vi.fn(() => false), on: vi.fn(), sendInput: vi.fn(), resizeSession: vi.fn(),
    };
    // The exit already dropped who owned it.
    const registry = {
      on: vi.fn(), getWindowIds: vi.fn(() => [7, 8]), getLeaderId: vi.fn(() => 7), endSession: vi.fn(),
      resolveAudience: vi.fn(() => ({ windowIds: new Set<number>() })), getKind: vi.fn(() => 'main'),
    };
    registerWithRuntime(registerIpcHandlers, ipc as any, manager, mainWindow(), skillProvider(),
      undefined as any, undefined, undefined, undefined, registry as any);
    for (const [event, listener] of manager.on.mock.calls) if (event === 'session-exit') listener('desktop-c8', 1);
    second.send.mockClear();
    await findChannel('session:destroy')!.handler({ sessionId: 'desktop-c8' }, { door: 'remote', runtime: null, broadcast: () => {} } as any);
    expect(second.send).toHaveBeenCalledWith('session:destroyed', 'desktop-c8', 0);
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

      // The LAST 'hook-event' listener is the remap one; the FIRST must not run against these fakes.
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

  // A page reload or a window move rebuilds the box from the chat's info: text already sent must not be in it.
  it("a chat's opening text is dropped once it has had a message", async () => {
    const { TranscriptWatcher } = await import('../src/main/transcript-watcher');
    const listeners: Array<(...args: any[]) => void> = [];
    const onSpy = vi.spyOn(TranscriptWatcher.prototype, 'on').mockImplementation(function (this: any, event: string | symbol, cb: any) {
      if (event === 'transcript-event') listeners.push(cb);
      return this;
    } as any);
    try {
      const info: any = { id: 'p1', provider: 'claude', cwd: '/tmp', status: 'active', initialInput: '/page-builder ' };
      const manager: any = {
        createSession: vi.fn(() => info), getSession: vi.fn(() => info), listSessions: vi.fn(() => [info]),
        destroySession: vi.fn(() => true), on: vi.fn(), sendInput: vi.fn(), resizeSession: vi.fn(),
      };
      registerWithRuntime(registerIpcHandlers, { handle: vi.fn(), on: vi.fn() } as any, manager, mainWindow(), skillProvider(),
        undefined as any, { on: vi.fn(), start: vi.fn() } as any, undefined, undefined, undefined, undefined, undefined, makeFakeStore() as any);
      const say = (data: object, type = 'user-message') => listeners[0]({ type, sessionId: 'p1', uuid: 'u', timestamp: 1, data });
      say({ text: 'hello' }, 'assistant-text');
      say({ text: 'a helper finished', injected: 'specialist-report' });
      expect(info.initialInput).toBe('/page-builder ');
      say({ text: '/page-builder a tracker', slashCommand: true });
      expect(info.initialInput).toBeUndefined();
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
    const ended = vi.spyOn(conversationsService, 'noteSessionEnded').mockImplementation(() => {});

    const hookEvent = (hookRelay.on as any).mock.calls.findLast((c: any) => c[0] === 'hook-event')![1] as any;
    // /clear rotation: SessionStart reports a NEW claude id for the same desktop session.
    hookEvent({ sessionId: 'desktop-c3', payload: { session_id: 'conv-new', hook_event_name: 'SessionStart', source: 'clear' } });
    expect(store.remap).toHaveBeenCalledWith('desktop-c3', 'conv-new');
    // The cleared conversation is no longer open here, so other devices' copies of it may land again.
    expect(ended.mock.calls).toEqual([['conv-old']]);
    ended.mockRestore();
  });
});
