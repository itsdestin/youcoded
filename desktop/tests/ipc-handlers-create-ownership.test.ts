import {
  describe, it, expect, vi, afterEach,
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
  // What the native host was asked to resume (talk-only engine tests)
  resumes: [] as Array<{ id: string; cwd: string; talk: unknown }>,
}));

// Mock electron before importing ipc-handlers, which transitively imports
// main.ts (for setPermissionOverrides). main.ts uses protocol.registerSchemesAsPrivileged
// and Menu.setApplicationMenu at module scope, both of which crash without this mock.
vi.mock('electron', () => {
  const BrowserWindowMock: any = vi.fn(() => ({ loadURL: vi.fn(), on: vi.fn(), webContents: { send: vi.fn() } }));
  BrowserWindowMock.getAllWindows = vi.fn(() => []);
  // A reused writer's focus request focuses its window (ipc-handlers createSession).
  BrowserWindowMock.fromWebContents = vi.fn(() => ({ focus: vi.fn(), isDestroyed: () => false }));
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

    async resume(_id: string, _cwd: string, _binding?: any, _talk?: unknown) { rec.resumes.push({ id: _id, cwd: _cwd, talk: _talk }); return true; }

    async create(_opts: any) { /* no-op */ }

    getHarnessId(_id: string) { return undefined; }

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
import { nativeStoreSlug } from '../src/main/slug-encoding';
import { setActiveMeshUi } from '../src/main/mesh/active';
import { bindMeshHost } from '../src/main/mesh/watch/app-bridge';
import { SessionRecords } from '../src/main/session-record';
import { lastModeOf } from '../src/main/chat-modes';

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
    endSession: vi.fn(),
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
    managerExtras.hookRelay, // hookRelay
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
  return { order: [...rec.order], sends: [...rec.sends], assignSession, result, createSession: mockSessionManager.createSession, manager: mockSessionManager, create: (o: any) => handler({ sender: { id: senderWindowId } }, o) };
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

  // WHY (Destin, 2026-12-21, "always reopen with same permissions settings"): the decision is wired into the one start function, before the launch. Mesh off here.
  it('a resumed Claude Code chat is launched in the mode its transcript last had; a new chat is left as asked', async () => {
    expect(os.homedir()).toBe(process.env.YOUCODED_TEST_HOME);
    const dir = path.join(os.homedir(), '.claude', 'projects', 'resume-mode-wiring'); const file = path.join(dir, 'mode-1.jsonl');
    fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file, '{"type":"permission-mode","permissionMode":"bypassPermissions","sessionId":"mode-1"}\n');
    try {
      const resumed = await runSessionCreate({ provider: 'claude', resumeSessionId: 'mode-1', cwd: '/tmp', name: 'x', skipPermissions: false });
      expect(resumed.createSession.mock.calls.at(-1)![0]).toMatchObject({ skipPermissions: true });
      const fresh = await runSessionCreate({ provider: 'claude', cwd: '/tmp', name: 'x', skipPermissions: false });
      expect(fresh.createSession.mock.calls.at(-1)![0]).toMatchObject({ skipPermissions: false });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  // Talk-only engine: what the Mesh's own native start hands the host. The transcript is looked up under the chat's PROJECT path (not the scratch folder the session runs in), the host is told talk-only and the note,
  // and the window-facing session keeps the scratch folder. A start whose transcript is not there refuses and asks the host for nothing.
  describe('a native chat started by the Mesh', () => {
    const GONE = '/definitely/not/a/folder/talk-only-project-x';
    const place = (cwd: string, id: string) => {
      const file = path.join(os.homedir(), '.youcoded', 'sessions', nativeStoreSlug(cwd), `${id}.jsonl`);
      fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, '{"v":1}\n');
      return file;
    };
    // WHY (review F1): an assistant chat keeps its id across reopens, so "this session is chat-only" must be forgotten when it ends or starts again in full, or its later mode changes are never recorded.
    it('a chat reopened in full, or ended, has its mode changes recorded again after a chat-only run', async () => {
      const id = 'native-session-under-test';
      const file = place(GONE, id); const back = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-mode-')); const second = place(back, id);
      const setSetting = vi.fn(async () => true);
      setActiveMeshUi({ restoreBeforeStart: async () => {}, startGate: async () => null, chatElsewhere: async () => null, sessionAppeared: async () => {}, startPlanFor: async () => null, localFolder: async (d: string) => d, chatKeyFor: (k: string, c: string) => `${k}:${c}`, carriedMode: async () => null, settingsOf: async () => ({}), settingTimesOf: async () => ({}), setSetting } as never);
      const listening = vi.spyOn(SessionRecords.prototype, 'onModeChange');
      try {
        const talk = { provider: 'native', resumeSessionId: id, cwd: '/tmp', name: 'x', skipPermissions: false, meshStart: true, talkOnly: { transcriptCwd: GONE }, contextNote: 'N' };
        const world = await runSessionCreate(talk);
        const changed = listening.mock.calls.at(-1)![0] as (s: string, m: string) => void;
        bindMeshHost({ chatIdForSession: (s: string) => `native:${s}` } as never);
        changed(id, 'ask');
        expect(setSetting).not.toHaveBeenCalled();
        world.manager.emit('session-exit', id, 0);
        changed(id, 'ask');
        expect(setSetting).toHaveBeenCalledTimes(1);
        await world.create(talk);
        world.manager.emit('session-exit', id, 0);
        await world.create({ provider: 'native', resumeSessionId: id, cwd: back, name: 'x', skipPermissions: false });
        changed(id, 'ask');
        expect(setSetting).toHaveBeenCalledTimes(2);
      } finally { listening.mockRestore(); bindMeshHost(null); setActiveMeshUi(null); fs.rmSync(file, { force: true }); fs.rmSync(second, { force: true }); fs.rmSync(back, { recursive: true, force: true }); }
    });
    // WHY (review F3): a mode footer on screen can be a file that merely quotes one.
    it('does not keep a screen reading of Skip permissions for a session started without it', async () => {
      const setSetting = vi.fn(async () => true);
      setActiveMeshUi({ restoreBeforeStart: async () => {}, startGate: async () => null, chatElsewhere: async () => null, sessionAppeared: async () => {}, startPlanFor: async () => null, chatKeyFor: (k: string, c: string) => `${k}:${c}`, carriedMode: async () => null, settingsOf: async () => ({}), settingTimesOf: async () => ({}), setSetting } as never);
      const listening = vi.spyOn(SessionRecords.prototype, 'onModeChange');
      try {
        await runSessionCreate({ provider: 'claude', name: 'x', cwd: '/tmp', skipPermissions: false });
        bindMeshHost({ chatIdForSession: () => 'claude-code:footer' } as never);
        const changed = listening.mock.calls.at(-1)![0] as (s: string, m: string) => void;
        changed('desktop-1', 'bypass');
        expect(setSetting).not.toHaveBeenCalled();
        changed('desktop-1', 'plan');
        expect(setSetting).toHaveBeenCalledWith('claude-code:footer', 'permissionMode', 'plan');
      } finally { listening.mockRestore(); bindMeshHost(null); setActiveMeshUi(null); }
    });
    // WHY (re-review N3): three places write this device's record of a chat's mode; each is checked, so none can be dropped unnoticed.
    it('records the mode at the start, on a mode change and from a Claude Code hook', async () => {
      const hookRelay = new EventEmitter();
      const listening = vi.spyOn(SessionRecords.prototype, 'onModeChange');
      const seen = (chat: string, mode: string) => vi.waitFor(async () => expect((await lastModeOf(chat))?.mode).toBe(mode));
      try {
        await runSessionCreate({ provider: 'claude', resumeSessionId: 'wire-start', name: 'x', cwd: '/tmp', skipPermissions: false }, 2, [], { hookRelay, markStarted: vi.fn() });
        await seen('wire-start', 'normal');
        (listening.mock.calls.at(-1)![0] as (s: string, m: string) => void)('native-session-under-test', 'plan');
        await seen('wire-start', 'plan');   // the resumed chat's id, not the tab's
        hookRelay.emit('hook-event', { sessionId: 'native-session-under-test', payload: { permission_mode: 'acceptEdits' } });
        await seen('wire-start', 'auto-accept');
      } finally { listening.mockRestore(); }
    });
    // WHY (re-review N2): the device's default must not be saved as the chat's own mode when the chat's could not be read.
    it('saves no mode at a start that could not read the control log', async () => {
      setActiveMeshUi({ restoreBeforeStart: async () => {}, startGate: async () => null, chatElsewhere: async () => null, sessionAppeared: async () => {}, startPlanFor: async () => null, localFolder: async (d: string) => d, chatKeyFor: (k: string, c: string) => `${k}:${c}`, carriedMode: async () => null, settingsOf: async () => { throw new Error('unreadable'); }, settingTimesOf: async () => ({}), setSetting: async () => true } as never);
      try {
        await runSessionCreate({ provider: 'claude', resumeSessionId: 'wire-unread', name: 'x', cwd: '/tmp', skipPermissions: false });
        await new Promise((done) => setTimeout(done, 100));
        expect(await lastModeOf('wire-unread')).toBeNull();
      } finally { setActiveMeshUi(null); }
    });
    it('talk-only: the host resumes under the project path with talkOnly + the note; the session keeps the scratch folder', async () => {
      rec.resumes.length = 0;
      const file = place(GONE, 'mesh-talk-1');
      try {
        const { result } = await runSessionCreate({ provider: 'native', resumeSessionId: 'mesh-talk-1', cwd: '/tmp', name: 'x', skipPermissions: false, meshStart: true, talkOnly: { transcriptCwd: GONE }, contextNote: 'NOTE' });
        expect(rec.resumes).toEqual([{ id: 'mesh-talk-1', cwd: GONE, talk: { talkOnly: true, note: 'NOTE' } }]);
        expect(result.cwd).toBe('/tmp');
      } finally { fs.rmSync(file, { force: true }); }
    });
    it('"files are back": the host resumes in the real folder with the note only (tools kept)', async () => {
      rec.resumes.length = 0;
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-back-'));
      const file = place(dir, 'mesh-back-1');
      try {
        await runSessionCreate({ provider: 'native', resumeSessionId: 'mesh-back-1', cwd: dir, name: 'x', skipPermissions: false, meshStart: true, contextNote: 'BACK' });
        expect(rec.resumes).toEqual([{ id: 'mesh-back-1', cwd: dir, talk: { talkOnly: false, note: 'BACK' } }]);
      } finally { fs.rmSync(file, { force: true }); fs.rmSync(dir, { recursive: true, force: true }); }
    });
  });

  // Reviewer item 1 + round 4: every start the WINDOW makes itself (Resume list, "Continue here") is decided from the control log in one place.
  // WHY here: the folder arrives already real (a resume or a move), so the trust question must be judged by the folder itself
  describe('a "No folder" chat from another device', () => {
    afterEach(() => setActiveMeshUi(null));
    const OWN = path.join('/tmp', 'No folder');   // '/tmp' is the fixture's userData
    const THEIRS = '/home/other/.config/youcoded/No folder';
    const trusted = () => { try { return JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude.json'), 'utf8')).projects?.[OWN]?.hasTrustDialogAccepted; } catch { return undefined; } };
    it.each([['resumed', { cwd: THEIRS }], ['moved here', { cwd: OWN, meshStart: true }]])('%s: starts in this device\'s No folder, and Claude Code is not asked to trust it', async (_how, from) => {
      fs.mkdirSync(OWN, { recursive: true }); fs.rmSync(path.join(os.homedir(), '.claude.json'), { force: true });
      setActiveMeshUi({ restoreBeforeStart: async () => {}, startGate: async () => null, chatElsewhere: async () => null, sessionAppeared: async () => {}, startPlanFor: async () => null, localFolder: async (d: string) => (d === THEIRS ? OWN : d), chatKeyFor: (k: string, c: string) => `${k}:${c}`, carriedMode: async () => null, settingsOf: async () => ({}), settingTimesOf: async () => ({}), setSetting: async () => true } as never);
      const { createSession } = await runSessionCreate({ provider: 'claude', resumeSessionId: 'none-1', name: 'x', skipPermissions: false, ...from });
      const o = createSession.mock.calls.at(-1)![0] as Record<string, unknown>;
      expect(o).toMatchObject({ cwd: OWN, resumeSessionId: 'none-1' }); expect(o).not.toHaveProperty('talkOnly');
      expect(trusted()).toBe(true);
    });
  });

  describe('a start the window makes of a talk-only chat', () => {
    const GONE = '/definitely/not/a/folder/talk-only-project-y';
    afterEach(() => setActiveMeshUi(null));
    // the talk-only start needs the app's relay script installed (else it refuses); stage a fake one, but only ever inside a temp home
    const stageRelay = () => { expect(os.homedir()).toBe(process.env.YOUCODED_TEST_HOME); const d = path.join(os.homedir(), '.claude', 'youcoded-hooks'); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'relay.js'), '// test'); };
    const plan = (p: unknown) => { const f = vi.fn(async () => p); setActiveMeshUi({ restoreBeforeStart: async () => {}, startGate: async () => null, chatElsewhere: async () => null, sessionAppeared: async () => {}, startPlanFor: f, localFolder: async (d: string) => d } as never); return f; };
    it('project missing: becomes the talk-only start (scratch folder, project path kept for the transcript, the note)', async () => {
      stageRelay();
      const f = plan({ chatId: 'claude-code:ord-1', talkOnly: true, note: 'TALK' });
      const { createSession } = await runSessionCreate({ provider: 'claude', resumeSessionId: 'ord-1', cwd: GONE, name: 'x', skipPermissions: false });
      expect(f).toHaveBeenCalledWith('claude-code', 'ord-1', false);
      const o = createSession.mock.calls.at(-1)![0] as Record<string, unknown>;
      expect(o).toMatchObject({ meshStart: true, talkOnly: { transcriptCwd: GONE }, resumeSessionId: 'ord-1', contextNote: 'TALK' });
      expect(String(o.cwd)).toContain(path.join('talk-only', 'shared')); expect(o.cwd).not.toBe(os.homedir());
    });
    // WHY (2026-12-21): chat-only never skips, and the chat still gets its mode back once the project is here: it is noted in the control log, not launched.
    it('chat-only: the chat\'s mode is kept in the control log and the start is not given it; the first full start reads the log, not the transcript', async () => {
      stageRelay();
      const setSetting = vi.fn(async () => true);
      const ui = (p: unknown, mode?: string) => setActiveMeshUi({ restoreBeforeStart: async () => {}, startGate: async () => null, chatElsewhere: async () => null, sessionAppeared: async () => {}, startPlanFor: async () => p, localFolder: async (d: string) => d, chatKeyFor: (k: string, id: string) => `${k}:${id}`, carriedMode: async () => null, settingsOf: async () => (mode ? { permissionMode: mode } : {}), settingTimesOf: async () => ({ permissionMode: 1 }), setSetting } as never);
      const dir = path.join(os.homedir(), '.claude', 'projects', 'resume-mode-chat-only'); const file = path.join(dir, 'ord-11.jsonl');
      fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file, '{"type":"permission-mode","permissionMode":"bypassPermissions"}\n');
      try {
        ui({ chatId: 'claude-code:ord-11', talkOnly: true, note: 'TALK' }, 'bypass');
        const only = await runSessionCreate({ provider: 'claude', resumeSessionId: 'ord-11', cwd: GONE, name: 'x', skipPermissions: false });
        expect(only.createSession.mock.calls.at(-1)![0]).toMatchObject({ skipPermissions: false });
        expect(setSetting).toHaveBeenCalledWith('claude-code:ord-11', 'permissionMode', 'bypass');
        fs.writeFileSync(file, '{"type":"user","timestamp":"2030-01-01T00:00:00Z","permissionMode":"default"}\n');   // what the chat-only stretch wrote
        ui({ chatId: 'claude-code:ord-11', talkOnly: false, note: 'BACK' }, 'bypass');
        const back = await runSessionCreate({ provider: 'claude', resumeSessionId: 'ord-11', cwd: '/tmp', name: 'x', skipPermissions: false });
        expect(back.createSession.mock.calls.at(-1)![0]).toMatchObject({ skipPermissions: true });
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });
    it('a chat started here with files attached on another device tells the assistant where they are, keeping the move\'s own note', async () => {
      setActiveMeshUi({ restoreBeforeStart: async () => {}, startGate: async () => null, chatElsewhere: async () => null, sessionAppeared: async () => {}, startPlanFor: async () => ({ note: 'BACK' }), localFolder: async (d: string) => d, attachedNote: async (k: string, id: string) => ({ note: `${k} ${id} files`, dir: '/mesh/att' }) } as never);
      const { createSession } = await runSessionCreate({ provider: 'native', resumeSessionId: 'att-1', cwd: '/tmp', name: 'x', skipPermissions: false, readDirs: ['/from/a/screen'] });
      expect(createSession.mock.calls.at(-1)![0]).toMatchObject({ contextNote: 'BACK\n\nnative att-1 files', readDirs: ['/mesh/att'] });
    });

    it('a project copied to a different place on this device: the start asks about THAT place (here), and the session opens there, not in the other device\'s path', async () => {
      stageRelay();
      const f = vi.fn(async () => ({ chatId: 'claude-code:ord-7', talkOnly: false, note: 'BACK' }));
      setActiveMeshUi({ restoreBeforeStart: async () => {}, startGate: async () => null, chatElsewhere: async () => null, sessionAppeared: async () => {}, startPlanFor: f, localFolder: async (d: string) => (d === GONE ? '/tmp' : d) } as never);   // the chat records GONE (the other device's path); the copy is at /tmp here
      const { createSession } = await runSessionCreate({ provider: 'claude', resumeSessionId: 'ord-7', cwd: GONE, name: 'x', skipPermissions: false });
      expect(f).toHaveBeenCalledWith('claude-code', 'ord-7', true);
      expect(createSession.mock.calls.at(-1)![0]).toMatchObject({ cwd: '/tmp', contextNote: 'BACK' });
    });
    it('a talk-only start of a chat with no recorded model passes the model an ordinary new chat gets here (--restricted ignores the settings file); a model the person picked stays', async () => {
      stageRelay();
      plan({ chatId: 'claude-code:ord-9', talkOnly: true, note: 'TALK' });
      const a = await runSessionCreate({ provider: 'claude', resumeSessionId: 'ord-9', cwd: GONE, name: 'x', skipPermissions: false });
      expect((a.createSession.mock.calls.at(-1)![0] as { model?: string }).model).toBe('sonnet');   // the app's saved default (no defaults file in this temp home = the built-in one)
      plan({ chatId: 'claude-code:ord-10', talkOnly: true, note: 'TALK' });
      const b = await runSessionCreate({ provider: 'claude', resumeSessionId: 'ord-10', cwd: GONE, name: 'x', skipPermissions: false, model: 'opus[1m]' });
      expect((b.createSession.mock.calls.at(-1)![0] as { model?: string }).model).toBe('opus[1m]');
    });
    it('project here: the "files are back" note rides the start, in the real folder, and the entry is written once, after it', async () => {
      const after = vi.fn(async () => {});
      const f = plan({ chatId: 'claude-code:ord-5', talkOnly: false, note: 'BACK', after });
      const { createSession } = await runSessionCreate({ provider: 'claude', resumeSessionId: 'ord-5', cwd: '/tmp', name: 'x', skipPermissions: false });
      expect(f).toHaveBeenCalledWith('claude-code', 'ord-5', true);
      const o = createSession.mock.calls.at(-1)![0] as Record<string, unknown>;
      expect(o).toMatchObject({ cwd: '/tmp', contextNote: 'BACK' }); expect(o).not.toHaveProperty('talkOnly');
      expect(after).not.toHaveBeenCalled();   // WHY not yet: written only once Claude Code's first SessionStart arrives (a start that dies first must not consume the note)
    });
    it('a Mesh chat whose project is missing but is not talk-only is refused as project-missing (never the home folder with tools)', async () => {
      plan({ refuse: true });
      await expect(runSessionCreate({ provider: 'claude', resumeSessionId: 'ord-6', cwd: GONE, name: 'x', skipPermissions: false })).rejects.toThrow('project-missing');
    });
    it('every resume has the chat\'s files put back before the program is started; a new chat does not ask', async () => {
      const order: string[] = [];
      setActiveMeshUi({ restoreBeforeStart: async (k: string, id: string) => { order.push(`restore ${k} ${id}`); }, startGate: async () => null, chatElsewhere: async () => null, sessionAppeared: async () => {}, startPlanFor: async () => { order.push('plan'); return null; }, localFolder: async (d: string) => d } as never);
      const { createSession } = await runSessionCreate({ provider: 'claude', resumeSessionId: 'ord-7', cwd: '/tmp', name: 'x', skipPermissions: false });
      expect(order).toEqual(['restore claude-code ord-7', 'plan']);
      expect(createSession).toHaveBeenCalled();
      order.length = 0;
      await runSessionCreate({ provider: 'claude', cwd: '/tmp', name: 'x', skipPermissions: false });
      expect(order).toEqual([]);
    });
    it('the start gate: a chat another device has is not started, and the refusal names it so the window can open it there', async () => {
      const f = vi.fn(async () => null);
      setActiveMeshUi({ restoreBeforeStart: async () => {}, startGate: async () => 'claude-code:ord-9', sessionAppeared: async () => {}, startPlanFor: f, localFolder: async (d: string) => d } as never);
      await expect(runSessionCreate({ provider: 'claude', resumeSessionId: 'ord-9', cwd: '/tmp', name: 'x', skipPermissions: false })).rejects.toThrow('mesh-chat-elsewhere:claude-code:ord-9');
      expect(f).not.toHaveBeenCalled();
    });
    it('a broken check fails that one start loudly and the next start is not affected', async () => {
      setActiveMeshUi({ restoreBeforeStart: async () => {}, startGate: async () => null, chatElsewhere: async () => null, sessionAppeared: async () => {}, startPlanFor: vi.fn(async () => { throw new Error('boom'); }), localFolder: async (d: string) => d } as never);
      await expect(runSessionCreate({ provider: 'claude', resumeSessionId: 'ord-7', cwd: GONE, name: 'x', skipPermissions: false })).rejects.toThrow('mesh-start-check-failed');
      plan(null);
      const r = await runSessionCreate({ provider: 'claude', resumeSessionId: 'ord-8', cwd: GONE, name: 'x', skipPermissions: false });
      expect(r.createSession.mock.calls.at(-1)![0]).toMatchObject({ cwd: GONE });
    });
    it('a chat that is not talk-only, and a Mesh that is off, are unchanged (no note)', async () => {
      plan(null);
      let r = await runSessionCreate({ provider: 'claude', resumeSessionId: 'ord-2', cwd: GONE, name: 'x', skipPermissions: false });
      expect(r.createSession.mock.calls.at(-1)![0]).toMatchObject({ cwd: GONE }); expect(r.createSession.mock.calls.at(-1)![0]).not.toHaveProperty('contextNote');
      setActiveMeshUi(null);
      r = await runSessionCreate({ provider: 'claude', resumeSessionId: 'ord-4', cwd: GONE, name: 'x', skipPermissions: false });
      expect(r.createSession.mock.calls.at(-1)![0]).toMatchObject({ cwd: GONE });
    });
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
