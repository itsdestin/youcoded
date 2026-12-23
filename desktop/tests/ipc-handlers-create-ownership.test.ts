import {
  describe, it, expect, vi,
} from 'vitest';

// `session:create` must call windowRegistry.assignSession() BEFORE SESSION_CREATED is forwarded: an ownerless event
// falls back to window 1, so a chat started in window 2 opens in window 1. The forward is deferred by nextTick, which
// outranks the promise queue, so any `await` before assignSession (the native path) lets the forward win.

// Shared recording buffers. Declared through vi.hoisted so the hoisted
// vi.mock('electron') factory below can close over them.
const rec = vi.hoisted(() => ({
  // Ordered log of the two events we care about, in the order they really ran.
  order: [] as string[],
  // Every send that reached a renderer: which window, which channel, and what
  // rode with it (the payload matters for the session-context block below).
  sends: [] as Array<{ window: string; channel: string; payload?: any }>,
}));

// Mock electron before importing ipc-handlers, which transitively imports
// main.ts (for setPermissionOverrides). main.ts uses protocol.registerSchemesAsPrivileged
// and Menu.setApplicationMenu at module scope, both of which crash without this mock.
vi.mock('electron', () => {
  const BrowserWindowMock: any = vi.fn(() => ({ loadURL: vi.fn(), on: vi.fn(), webContents: { send: vi.fn() } }));
  BrowserWindowMock.getAllWindows = vi.fn(() => []);
  // A reused writer's focus request focuses its window (ipc-handlers createSession).
  BrowserWindowMock.fromWebContents = vi.fn(() => ({ isMinimized: () => false, restore: vi.fn(), show: vi.fn(), focus: vi.fn(), isDestroyed: () => false }));
  return {
    // whenReady must never resolve — otherwise main.ts runs its entire init chain
    // (createWindow, RemoteServer, SyncService, etc.) which hits unmocked APIs.
    app: { isPackaged: false, getPath: vi.fn(() => '/tmp'), getVersion: vi.fn(() => '0.0.0-test'), whenReady: vi.fn(() => new Promise(() => {})), on: vi.fn(), quit: vi.fn(), setAppUserModelId: vi.fn(), commandLine: { appendSwitch: vi.fn() }, getGPUInfo: vi.fn(() => new Promise(() => {})) },
    ipcMain: { handle: vi.fn(), on: vi.fn() },
    BrowserWindow: BrowserWindowMock,
    Menu: { setApplicationMenu: vi.fn() },
    protocol: { registerSchemesAsPrivileged: vi.fn(), handle: vi.fn() },
    dialog: { showOpenDialog: vi.fn() },
    clipboard: { readImage: vi.fn(() => ({ isEmpty: () => true })) },
    nativeImage: {},
    shell: { openExternal: vi.fn() },
    powerSaveBlocker: { start: vi.fn(() => 0), stop: vi.fn() },
    // sendForSession resolves an owner's webContents.id through webContents.fromId.
    // Hand back a stub that records what it was sent, tagged with the window id.
    webContents: {
      fromId: vi.fn((id: number) => ({
        isDestroyed: () => false,
        send: (channel: string, ...args: any[]) => {
          rec.sends.push({ window: `wc:${id}`, channel, payload: args[0] });
          if (channel === 'session:created') rec.order.push('SESSION_CREATED send');
        },
      })),
    },
  };
});

// Stubbed: createRuntime starts an unawaited provider init on every registration, whose writes to the shared HOME can
// outlive the test (seen as an unhandled ENOENT in Linux CI).
vi.mock('../src/main/providers/provider-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/providers/provider-registry')>();
  return {
    ...actual,
    ProviderRegistry: class extends actual.ProviderRegistry {
      override async init(): Promise<void> { /* storage is outside this fixture */ }
    },
  };
});

// Worker lifecycle is covered by session-discovery.test.ts and the built-worker
// smoke. This ownership fixture exercises the real context builder behind an
// async boundary, without asking Node to load an uncompiled TS worker entry.
vi.mock('../src/main/session-discovery', async () => {
  const { buildClaudeCodeContext } = await import('../src/main/claude-code-context');
  return { sessionDiscovery: { claudeContext: vi.fn(async (cwd: string, model: string | null) => buildClaudeCodeContext(cwd, model)) } };
});

// resume() must be a REAL async suspension point, or the nextTick queue never drains mid-handler and the bug cannot
// reproduce.
vi.mock('../src/main/harness/native-session-host', () => {
  class NativeSessionHostStub {
    constructor(..._args: any[]) { void _args; /* ctor deps unused by this test */ }

    async resume(_id: string, _cwd: string, _binding?: any) { return true; }

    async create(_opts: any) { /* no-op */ }

    getHarnessId(_id: string) { return undefined; }
    getHarnessName(_id: string) { return undefined; }

    getBinding(_id: string) { return undefined; }

    captureHandoffWriter(_id: string) { return null; }

    modelForSession(_id: string) { return undefined; }
    async localModelForSession(_id: string) { return null; }

    async destroy(_id: string) { /* no-op */ }

    // Remaining surface registerIpcHandlers touches at registration time (or
    // could touch from a sibling handler) — inert stubs, none of them run on
    // the code path this test exercises.
    setModelReleasedHandler(_fn: any) { /* no-op */ }

    async destroyAll() { /* no-op */ }

    async clear(_id: string) { /* no-op */ }

    async compact(_id: string) { /* no-op */ }

    async quiesce(_id: string) { /* no-op */ }

    async interrupt(_id: string) { /* no-op */ }

    async send(_id: string, _text: string) { /* no-op */ }

    async invokeSkill() { /* no-op */ }

    getHistory(_id: string) { return []; }

    getPermissionMode(_id: string) { return 'normal'; }

    setPermissionMode() { /* no-op */ }

    respondPermission() { /* no-op */ }

    removeQueued() { /* no-op */ }

    setBinding() { /* no-op */ }

    sessionsForModel(_modelId: string) { return [] as string[]; }

    isNativeSessionId(_id: string) { return true; }

    list() { return [] as any[]; }

    on() { return this; }

    off() { return this; }

    removeAllListeners() { return this; }
  }
  return { NativeSessionHost: NativeSessionHostStub };
});

import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { REPORTER_STATE_FILE } from '../src/main/agy/reporter-plugin';
import { registerIpcHandlers } from '../src/main/ipc-handlers';
import { registerWithRuntime } from './helpers/register-ipc';
import { IPC } from '../src/shared/types';
import { NativeHome } from '../src/main/native-home';

/** Builds the mock world and runs one `session:create`. `senderWindowId` is deliberately not 1 (window 1 = the primary,
 * where misrouted sends land). */
async function runSessionCreate(opts: any, senderWindowId = 2, liveSessions: any[] = [], managerExtras: Record<string, unknown> = {}) {
  rec.order.length = 0;
  rec.sends.length = 0;

  const mockIpcMain = { handle: vi.fn(), on: vi.fn() };

  // Real ownership map so `getOwner` only answers once assignSession has run —
  // faking a permanently-known owner would hide the very race under test.
  const owners = new Map<string, number>();

  const sessionInfo = {
    id: 'native-session-under-test',
    name: 'Resuming…',
    cwd: '/tmp',
    // 'claude', not 'claude-code', is the real SessionProvider member.
    provider: (opts?.provider ?? 'native') as 'native' | 'claude',
    status: 'active' as const,
    createdAt: Date.now(),
    permissionMode: 'normal' as const,
    skipPermissions: false,
  };

  // A real EventEmitter whose createSession emits 'session-created'
  // SYNCHRONOUSLY, exactly as session-manager.ts does (native: line ~106).
  // That synchronous emit is the crux of the bug — never fake it with a timer.
  const mockSessionManager: any = new EventEmitter();
  mockSessionManager.createSession = vi.fn(() => {
    mockSessionManager.emit('session-created', sessionInfo);
    return sessionInfo;
  });
  mockSessionManager.destroySession = vi.fn(() => true);
  mockSessionManager.listSessions = vi.fn(() => liveSessions);
  mockSessionManager.getSession = vi.fn(() => sessionInfo);
  mockSessionManager.sendInput = vi.fn();
  mockSessionManager.resizeSession = vi.fn();
  Object.assign(mockSessionManager, managerExtras);

  const mainWindow: any = {
    isDestroyed: () => false,
    webContents: {
      send: (channel: string, ...args: any[]) => {
        rec.sends.push({ window: 'mainWindow(window 1 fallback)', channel, payload: args[0] });
        if (channel === IPC.SESSION_CREATED) rec.order.push('SESSION_CREATED send');
      },
    },
  };

  const mockSkillProvider: any = {
    configStore: { getPackages: vi.fn(() => ({})) },
    install: vi.fn(),
    installMany: vi.fn(),
    ensureBundledPluginsInstalled: vi.fn(),
    ensureMigrated: vi.fn(),
  };

  const assignSession = vi.fn((sessionId: string, windowId: number) => {
    owners.set(sessionId, windowId);
    rec.order.push('assignSession');
  });

  const windowRegistry: any = {
    assignSession,
    releaseSession: vi.fn(),
    getOwner: vi.fn((sessionId: string) => owners.get(sessionId)),
    getSubscribers: vi.fn(() => [] as number[]),
    // The real registry's answer: the owner, else the primary-window fallback.
    resolveAudience: vi.fn((sessionId: string) => {
      const owner = owners.get(sessionId);
      const windowIds = owner != null ? [owner] : [];
      return { windowIds, socketIds: [] as number[], fallbackToPrimary: windowIds.length === 0 };
    }),
    getKind: vi.fn(() => 'main'),
    getLeaderId: vi.fn(() => 1),
    getWindowIds: vi.fn(() => [1, senderWindowId]),
    getDirectory: vi.fn(() => ({ windows: [], sessions: [] })),
    subscribe: vi.fn(),
    unsubscribe: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
    emit: vi.fn(),
    removeAllListeners: vi.fn(),
  };

  registerWithRuntime(registerIpcHandlers, 
    mockIpcMain as any,
    mockSessionManager as any,
    mainWindow as any,
    mockSkillProvider as any,
    undefined as any, // commandProvider (required by the signature; this test passes none)
    undefined, // hookRelay
    undefined, // remoteConfig
    undefined, // remoteServer
    windowRegistry as any,
  );

  const handler = (mockIpcMain.handle as any).mock.calls.find(
    (c: any) => c[0] === IPC.SESSION_CREATE,
  )[1];

  // Dispatch from a MACROTASK, as Electron does. A bare `await handler()` runs on the microtask queue, which drains
  // before nextTick: the bug is invisible and this passes for the wrong reason.
  let result: any;
  await new Promise<void>((resolve, reject) => {
    setImmediate(() => {
      Promise.resolve(handler({ sender: { id: senderWindowId } }, opts)).then((r) => { result = r; resolve(); }, reject);
    });
  });

  // Drain the nextTick queue and any trailing microtasks/macrotasks so a send
  // that merely ran LATE isn't mistaken for a send that never happened.
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));

  if (opts?.provider === 'claude' && mockSessionManager.createSession.mock.calls.length) {
    await vi.waitFor(() => expect(rec.sends.some((s) => s.channel === IPC.NATIVE_SESSION_CONTEXT)).toBe(true));
  }
  return { order: [...rec.order], sends: [...rec.sends], assignSession, result, createSession: mockSessionManager.createSession };
}

function assertAssignBeforeCreated(order: string[], sends: Array<{ window: string; channel: string }>, label: string) {
  const assignAt = order.indexOf('assignSession');
  const createdAt = order.indexOf('SESSION_CREATED send');

  // Sanity: both effects must actually have happened, or the ordering claim
  // below would pass vacuously.
  expect(assignAt, `${label}: assignSession was never called — observed order: ${JSON.stringify(order)}`).toBeGreaterThanOrEqual(0);
  expect(createdAt, `${label}: SESSION_CREATED was never sent — observed order: ${JSON.stringify(order)}`).toBeGreaterThanOrEqual(0);

  const createdSend = sends.find((s) => s.channel === IPC.SESSION_CREATED);
  const detail = [
    `${label}:`,
    `SESSION_CREATED was sent BEFORE assignSession — ownership was not set yet, so`,
    `sendForSession took its ownerless fallback and delivered the session to`,
    `${createdSend?.window ?? '<unknown window>'} instead of the window that created it.`,
    `observed order: ${JSON.stringify(order)}`,
    `(expected: assignSession, then SESSION_CREATED send)`,
  ].join('\n  ');

  expect(assignAt < createdAt, detail).toBe(true);
}

// Both doors (a window, a phone) run this one handler, so this is where "before the first Antigravity chat" is kept.
describe('session:create — an Antigravity chat and the first-use notice', () => {
  it.each([['a new chat', {}], ['a reopened one', { resumeSessionId: 'native-session-under-test' }], ['a yes that is not a yes', { agyNoticeAccepted: 'true' }]])('%s is refused before any session exists', async (_name, extra) => {
    const agyOpts = { provider: 'antigravity', cwd: '/tmp', name: 'New chat', skipPermissions: false, ...extra };
    await expect(runSessionCreate(agyOpts)).rejects.toThrow(/agy-error:notice-required: .*\nplugin$/s);
    expect(rec.sends.filter((s) => s.channel === IPC.SESSION_CREATED)).toEqual([]);
    expect(rec.order).toEqual([]);
  });

  it('Continue gets past the refusal, and the computer remembers it', async () => {
    const stateFile = path.join(os.homedir(), '.youcoded', REPORTER_STATE_FILE);
    fs.rmSync(stateFile, { force: true });
    // Stops where the session would be made: past the notice, before any `agy` could run.
    const managerExtras = { createSession: vi.fn(() => { throw new Error('past the notice'); }) };
    const agyOpts = { provider: 'antigravity', cwd: '/tmp', name: 'New chat', skipPermissions: false };
    try {
      await expect(runSessionCreate({ ...agyOpts, agyNoticeAccepted: true }, 2, [], managerExtras)).rejects.toThrow('past the notice');
      expect(JSON.parse(fs.readFileSync(stateFile, 'utf8'))).toEqual({ accepted: true }); // the plugin is added on every desktop
      await expect(runSessionCreate(agyOpts, 2, [], managerExtras)).rejects.toThrow('past the notice'); // the next chat, without the yes
    } finally { fs.rmSync(stateFile, { force: true }); }
  });
});

describe('session:create — a terminal from a window', () => {
  it('is rebuilt on the computer: the window names a folder and a program id, never a command', async () => {
    const { createSession, assignSession } = await runSessionCreate({
      provider: 'shell', cwd: '/tmp', name: 'New Session', skipPermissions: false, startWith: 'hermes', initialCommand: 'rm -rf ~',
    });
    const made = createSession.mock.calls[0][0];
    expect(made).toMatchObject({ provider: 'shell', cwd: '/tmp', name: 'Hermes', skipPermissions: false });
    expect(typeof made.shellToken).toBe('symbol');
    expect(made.startCommand).toMatch(/hermes/);
    expect(made).not.toHaveProperty('initialCommand');
    expect(assignSession).toHaveBeenCalledWith('native-session-under-test', 2);
  });
});

describe('session:create — assignSession must precede the SESSION_CREATED forward', () => {
  it('the ownership fixture starts no background provider persistence', async () => {
    const writes = vi.spyOn(NativeHome.prototype, 'mutateJson');
    try {
      await runSessionCreate({ provider: 'claude', cwd: '/tmp' });
      expect(writes.mock.calls.filter(([file]) => file === 'providers.json')).toEqual([]);
    } finally { writes.mockRestore(); }
  });

  it('native create: assigns ownership before forwarding SESSION_CREATED', async () => {
    const { order, sends, assignSession } = await runSessionCreate({
      provider: 'native',
      cwd: '/tmp',
      name: 'New chat',
      skipPermissions: false,
      binding: { providerId: 'test-provider', modelId: 'test-model' },
    });

    // Guard: the bug only manifests if the handler actually suspended on the
    // native path. If assignSession never ran the sanity check below catches it.
    expect(assignSession).toHaveBeenCalled();
    assertAssignBeforeCreated(order, sends, 'native create');
  });

  it('native resume: assigns ownership before forwarding SESSION_CREATED', async () => {
    const { order, sends } = await runSessionCreate({
      provider: 'native',
      resumeSessionId: 'native-session-under-test',
      cwd: '/tmp',
      name: 'Resuming…',
      skipPermissions: false,
    });

    assertAssignBeforeCreated(order, sends, 'native resume');
  });

  it('claude create: assigns ownership before forwarding SESSION_CREATED (control — this path has no intervening await)', async () => {
    const { order, sends } = await runSessionCreate({
      provider: 'claude',
      cwd: '/tmp',
      name: 'New chat',
      skipPermissions: false,
    });

    assertAssignBeforeCreated(order, sends, 'claude create');
  });
});

// Every chat carries the "what the assistant was given" record. For Claude Code only this branch of session:create
// sends it, and its absence is silent.
describe('session:create — a Claude Code chat is described too', () => {
  it('announces ownership before a delayed context discovery finishes', async () => {
    const { sessionDiscovery } = await import('../src/main/session-discovery');
    const { buildClaudeCodeContext } = await import('../src/main/claude-code-context');
    let release!: (context: ReturnType<typeof buildClaudeCodeContext>) => void;
    vi.mocked(sessionDiscovery.claudeContext).mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const creating = runSessionCreate({ provider: 'claude', cwd: '/tmp' });
    await vi.waitFor(() => expect(rec.order).toContain('SESSION_CREATED send'));
    expect(rec.sends.some((s) => s.channel === IPC.NATIVE_SESSION_CONTEXT)).toBe(false);
    release(buildClaudeCodeContext('/tmp', null));
    const result = await creating;
    assertAssignBeforeCreated(result.order, result.sends, 'delayed context');
    expect(result.sends.find((s) => s.channel === IPC.NATIVE_SESSION_CONTEXT)?.window).toBe('wc:2');
  });
  it('sends the context record, and it says Claude Code assembled it', async () => {
    const { sends } = await runSessionCreate({ provider: 'claude', cwd: '/tmp' });
    const pushed = sends.find((s) => s.channel === 'native:session-context');
    expect(pushed, `no native:session-context was sent — channels seen: ${JSON.stringify(sends.map((s) => s.channel))}`).toBeTruthy();
    expect(pushed!.payload.context.assembledBy).toBe('claude-code');
  });

  it('claims no tool list, rather than an empty one', async () => {
    // null reads as "Claude Code chooses its own"; [] reads as "this assistant
    // has no tools", which is false in the more alarming direction.
    const { sends } = await runSessionCreate({ provider: 'claude', cwd: '/tmp' });
    const ctx = sends.find((s) => s.channel === 'native:session-context')!.payload.context;
    expect(ctx.tools).toBeNull();
    expect(ctx.systemPrompt).toBeNull();
    expect(ctx.contextWindowTokens).toBeNull();
  });

  it('does NOT send one for a native chat — the harness host owns that', async () => {
    // Two records for one chat would race, and the host's is the one that knows
    // the budget things were sized against.
    const { sends } = await runSessionCreate({ provider: 'native', cwd: '/tmp', binding: { providerId: 'p', modelId: 'm' } });
    expect(sends.find((s) => s.channel === 'native:session-context')).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Resuming a conversation that is already open does not open it twice (answers `reused: true`).
// ---------------------------------------------------------------------------
describe('session:create — a conversation already open is not resumed a second time', () => {
  it('answers with the open session instead of creating a second one', async () => {
    const open = {
      id: 'native-open', name: 'My chat', cwd: '/tmp', provider: 'native', status: 'active',
      createdAt: 1, permissionMode: 'normal', skipPermissions: false,
    };
    const { result, createSession, sends } = await runSessionCreate({
      provider: 'native', resumeSessionId: 'native-open', cwd: '/tmp', name: 'Resuming…', skipPermissions: false,
    }, 2, [open]);
    expect(createSession).not.toHaveBeenCalled();
    expect(result).toMatchObject({ id: 'native-open', reused: true });
    // An already-open session nobody owns (as here) is still brought forward:
    // the focus request goes to the leader window (combined-branch fix).
    expect(sends.some((x) => x.channel === 'session:focus-request' && x.payload === 'native-open')).toBe(true);
    expect(sends.find((s) => s.channel === IPC.SESSION_CREATED)).toBeUndefined();
  });

  it('catches a second resume before Claude Code has reported the first one in', async () => {
    // The desktop→Claude id map fills in only at the first hook; until then the
    // session manager is the only one who knows which conversation it holds.
    const pending = {
      id: 'desk-9', name: 'Resuming…', cwd: '/tmp', provider: 'claude', status: 'active',
      createdAt: 1, permissionMode: 'normal', skipPermissions: false,
    };
    const { result, createSession } = await runSessionCreate({
      provider: 'claude', resumeSessionId: 'claude-X', cwd: '/tmp', name: 'Resuming…', skipPermissions: false,
    }, 2, [pending], { resumedConversationOf: (id: string) => (id === 'desk-9' ? 'claude-X' : undefined) });
    expect(createSession).not.toHaveBeenCalled();
    expect(result).toMatchObject({ id: 'desk-9', reused: true });
  });

  it('still resumes when no open session holds the conversation', async () => {
    const other = {
      id: 'some-other', name: 'x', cwd: '/tmp', provider: 'native', status: 'active',
      createdAt: 1, permissionMode: 'normal', skipPermissions: false,
    };
    const { result, createSession } = await runSessionCreate({
      provider: 'native', resumeSessionId: 'native-session-under-test', cwd: '/tmp', name: 'Resuming…', skipPermissions: false,
    }, 2, [other]);
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(result?.reused).toBeUndefined();
  });
});
