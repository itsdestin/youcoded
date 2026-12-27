import { describe, it, expect, vi } from 'vitest';

// INVARIANT: session:create must call windowRegistry.assignSession(...) BEFORE SESSION_CREATED is forwarded to a window.
// sendForSession routes to the window that OWNS the session; with no owner yet it falls back to the primary window, so a chat
// started or resumed in a SECOND window would pop open in window 1. The forward is deferred by process.nextTick, which only
// helps when the handler never suspends: the native path awaits (nativeHost.resume) before assignSession, and the tick queue
// outranks promise microtasks, so the forward could win. Claude Code chats run straight through (the control case).
const rec = vi.hoisted(() => ({ order: [] as string[], sends: [] as Array<{ window: string; channel: string; payload?: any }> }));

vi.mock('electron', () => {
  const BrowserWindowMock: any = vi.fn(() => ({ loadURL: vi.fn(), on: vi.fn(), webContents: { send: vi.fn() } }));
  BrowserWindowMock.getAllWindows = vi.fn(() => []);
  BrowserWindowMock.fromWebContents = vi.fn(() => ({ focus: vi.fn(), show: vi.fn(), restore: vi.fn(), isMinimized: () => false, isDestroyed: () => false }));
  return {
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
    // sendForSession resolves an owner's webContents through webContents.fromId: hand back a stub that records the send.
    webContents: { fromId: vi.fn((id: number) => ({ isDestroyed: () => false, send: (channel: string, ...args: any[]) => {
      rec.sends.push({ window: `wc:${id}`, channel, payload: args[0] });
      if (channel === 'session:created') rec.order.push('SESSION_CREATED send');
    } })) },
  };
});

// WHY: this fixture tests event ownership, not provider storage; the real initializer would write providers.json in the shared HOME
// after the test ends (an unhandled rename error on Linux CI). ai-providers.test.ts covers the real initializer.
vi.mock('../src/main/providers/provider-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/providers/provider-registry')>();
  return { ...actual, ProviderRegistry: class extends actual.ProviderRegistry { override async init(): Promise<void> { /* outside this fixture */ } } };
});

// The real context builder behind an async boundary, without loading the uncompiled worker entry.
vi.mock('../src/main/session-discovery', async () => {
  const { buildClaudeCodeContext } = await import('../src/main/claude-code-context');
  return { sessionDiscovery: { claudeContext: vi.fn(async (cwd: string, model: string | null) => buildClaudeCodeContext(cwd, model)) } };
});

// WHY: resume() must be a REAL async suspension point (what lets the nextTick queue drain mid-handler); a stub that never
// suspends would not reproduce the race. Everything else is inert.
vi.mock('../src/main/harness/native-session-host', () => {
  class NativeSessionHostStub {
    constructor(..._args: any[]) { void _args; }
    async resume() { return true; }
    getHistory() { return []; }
    getPermissionMode() { return 'normal'; }
    sessionsForModel() { return [] as string[]; }
    isNativeSessionId() { return true; }
    list() { return [] as any[]; }
    async localModelForSession() { return null; }
    getHarnessId() { return undefined; }
    getHarnessName() { return undefined; }
    captureHandoffWriter() { return null; }
    getBinding() { return undefined; }
    modelForSession() { return undefined; }
    on() { return this; }
    off() { return this; }
    removeAllListeners() { return this; }
  }
  // Everything else registerIpcHandlers could touch (create, destroy, send, compact, ...) is an inert async no-op.
  for (const m of ['create', 'destroy', 'destroyAll', 'clear', 'compact', 'quiesce', 'interrupt', 'send', 'invokeSkill', 'setModelReleasedHandler',
    'setPermissionMode', 'respondPermission', 'removeQueued', 'setBinding', 'sweepLinkedOrphans', 'listAsync']) (NativeSessionHostStub.prototype as any)[m] = async () => {};
  return { NativeSessionHost: NativeSessionHostStub };
});

import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { REPORTER_STATE_FILE } from '../src/main/agy/reporter-plugin';
import { registerIpcHandlers } from '../src/main/ipc-handlers';
import { registerWithRuntime } from './helpers/register-ipc';
import { noteMeshStarting } from '../src/main/mesh/active';
import { WindowRegistry } from '../src/main/window-registry';
import { createWelcomeBackStore } from '../src/main/welcome-back-store';
import { IPC } from '../src/shared/types';
import { NativeHome } from '../src/main/native-home';

/** Runs one session:create from window `senderWindowId` (deliberately NOT 1: a send landing on the primary window is the misrouting). */
async function runSessionCreate(opts: any, liveSessions: any[] = [], managerExtras: Record<string, unknown> = {}, senderWindowId = 2) {
  rec.order.length = 0;
  rec.sends.length = 0;
  const ipc = { handle: vi.fn(), on: vi.fn() };
  const owners = new Map<string, number>(); // a real map: faking a known owner would hide the race
  const sessionInfo = { id: 'native-session-under-test', name: 'Resuming…', cwd: '/tmp', provider: (opts?.provider ?? 'native') as 'native' | 'claude',
    status: 'active' as const, createdAt: Date.now(), permissionMode: 'normal' as const, skipPermissions: false };
  // Emits 'session-created' SYNCHRONOUSLY like session-manager.ts: that synchronous emit is the crux; never fake it with a timer.
  const manager: any = Object.assign(new EventEmitter(), {
    createSession: vi.fn(() => { manager.emit('session-created', sessionInfo); return sessionInfo; }),
    destroySession: vi.fn(() => true), listSessions: vi.fn(() => liveSessions), getSession: vi.fn(() => sessionInfo),
    sendInput: vi.fn(), resizeSession: vi.fn(), ...managerExtras,
  });
  const mainWindow: any = { isDestroyed: () => false, webContents: { send: (channel: string, ...args: any[]) => {
    rec.sends.push({ window: 'mainWindow(window 1 fallback)', channel, payload: args[0] });
    if (channel === IPC.SESSION_CREATED) rec.order.push('SESSION_CREATED send');
  } } };
  const skills: any = { configStore: { getPackages: vi.fn(() => ({})) }, install: vi.fn(), installMany: vi.fn(), ensureBundledPluginsInstalled: vi.fn(), ensureMigrated: vi.fn() };
  const assignSession = vi.fn((sessionId: string, windowId: number) => { owners.set(sessionId, windowId); rec.order.push('assignSession'); });
  const registry: any = {
    assignSession, releaseSession: vi.fn(), getOwner: vi.fn((id: string) => owners.get(id)), getSubscribers: vi.fn(() => [] as number[]),
    resolveAudience: vi.fn((id: string) => { const o = owners.get(id); const windowIds = o != null ? [o] : []; return { windowIds, socketIds: [] as number[], fallbackToPrimary: windowIds.length === 0 }; }),
    getKind: vi.fn(() => 'main'), getLeaderId: vi.fn(() => 1), getWindowIds: vi.fn(() => [1, senderWindowId]),
    getDirectory: vi.fn(() => ({ windows: [], sessions: [] })), subscribe: vi.fn(), unsubscribe: vi.fn(), on: vi.fn(), off: vi.fn(), emit: vi.fn(), removeAllListeners: vi.fn(),
  };
  registerWithRuntime(registerIpcHandlers, ipc as any, manager, mainWindow, skills, undefined as any, undefined, undefined, undefined, registry);
  const handler = (ipc.handle as any).mock.calls.find((c: any) => c[0] === IPC.SESSION_CREATE)[1];
  // Dispatch from a MACROTASK, like Electron's native loop: called from inside a test's microtask, the queue keeps draining
  // (resuming the handler) before nextTick gets a turn, and the bug is invisible. Verified: [assign, tick] direct, [tick, assign] here.
  let result: any;
  await new Promise<void>((resolve, reject) => {
    setImmediate(() => { Promise.resolve(handler({ sender: { id: senderWindowId } }, opts)).then((r) => { result = r; resolve(); }, reject); });
  });
  // Drain the nextTick queue and trailing tasks so a send that merely ran LATE is not mistaken for one that never happened.
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  if (opts?.provider === 'claude' && manager.createSession.mock.calls.length) {
    await vi.waitFor(() => expect(rec.sends.some((s) => s.channel === IPC.NATIVE_SESSION_CONTEXT)).toBe(true));
  }
  return { order: [...rec.order], sends: [...rec.sends], assignSession, result, createSession: manager.createSession };
}

// Both effects must have happened (or the ordering claim passes vacuously), and the owner must be set first.
function expectAssignedBeforeAnnounced(order: string[]) {
  const assignAt = order.indexOf('assignSession');
  const createdAt = order.indexOf('SESSION_CREATED send');
  expect(assignAt, JSON.stringify(order)).toBeGreaterThanOrEqual(0);
  expect(createdAt, JSON.stringify(order)).toBeGreaterThanOrEqual(0);
  expect(assignAt, `announced before an owner was set: ${JSON.stringify(order)}`).toBeLessThan(createdAt);
}
const contextSend = (sends: Array<{ channel: string; payload?: any; window: string }>) => sends.find((s) => s.channel === IPC.NATIVE_SESSION_CONTEXT);
const openChat = (id: string, provider: string) => ({ id, name: 'x', cwd: '/tmp', provider, status: 'active', createdAt: 1, permissionMode: 'normal', skipPermissions: false });
const resume = (provider: string, id: string) => ({ provider, resumeSessionId: id, cwd: '/tmp', name: 'Resuming…', skipPermissions: false });

describe('a new or resumed chat belongs to the window that opened it', () => {
  it.each([
    ['a new native chat', { provider: 'native', cwd: '/tmp', name: 'New chat', skipPermissions: false, binding: { providerId: 'test-provider', modelId: 'test-model' } }],
    ['a resumed native chat', resume('native', 'native-session-under-test')],
    ['a new Claude Code chat (control: no suspension on this path)', { provider: 'claude', cwd: '/tmp', name: 'New chat', skipPermissions: false }],
  ])('%s is assigned before it is announced', async (_n, opts) => {
    const { order, assignSession } = await runSessionCreate(opts);
    expect(assignSession).toHaveBeenCalled();
    expectAssignedBeforeAnnounced(order);
  });

  it('the fixture starts no background provider persistence', async () => {
    const writes = vi.spyOn(NativeHome.prototype, 'mutateJson');
    try {
      await runSessionCreate({ provider: 'claude', cwd: '/tmp' });
      expect(writes.mock.calls.filter(([file]) => file === 'providers.json')).toEqual([]);
    } finally { writes.mockRestore(); }
  });
});

// A chat brought back at launch is asked for by no window. Unowned, it is left out of the close warning and the window quits without asking.
describe('a chat that comes back at launch gets its window like any other', () => {
  it('after a restart, closing the window counts it', { timeout: 20000 }, async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'yc-back-')), 'welcome-back.json');
    const before = createWelcomeBackStore(file, fs.promises);
    await before.startup();
    before.track('open-before', '11111111-1111-4111-8111-111111111111', 'claude', false, undefined, '/tmp');
    await before.flush();

    const store = createWelcomeBackStore(file, fs.promises); // the next launch
    void store.startup();
    const info = { id: 'back-at-launch', name: 'x', cwd: '/tmp', provider: 'claude' as const, status: 'active' as const, createdAt: 1, permissionMode: 'normal' as const, skipPermissions: false };
    const manager: any = Object.assign(new EventEmitter(), {
      createSession: vi.fn(() => { manager.emit('session-created', info); return info; }),
      destroySession: vi.fn(() => true), listSessions: vi.fn(() => []), getSession: vi.fn(() => info), sendInput: vi.fn(), resizeSession: vi.fn(),
    });
    const mainWindow: any = { isDestroyed: () => false, webContents: { send: vi.fn() } };
    const registry = new WindowRegistry();
    registry.registerWindow(1, 1, 'main');
    const skills: any = { configStore: { getPackages: vi.fn(() => ({})) }, install: vi.fn(), installMany: vi.fn(), ensureBundledPluginsInstalled: vi.fn(), ensureMigrated: vi.fn() };
    noteMeshStarting(Promise.resolve());
    registerWithRuntime(registerIpcHandlers, { handle: vi.fn(), on: vi.fn() } as any, manager, mainWindow, skills, undefined, undefined, undefined, undefined, registry, undefined, undefined, store);
    // what the close warning counts
    await vi.waitFor(() => expect(registry.sessionsForWindow(1)).toEqual(['back-at-launch']), { timeout: 8000 });
  });
});

// Both doors (a window, a phone) run this one handler, so this is where "before the first Antigravity chat" is kept.
describe('an Antigravity chat and the first-use notice', () => {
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
      await expect(runSessionCreate({ ...agyOpts, agyNoticeAccepted: true }, [], managerExtras)).rejects.toThrow('past the notice');
      expect(JSON.parse(fs.readFileSync(stateFile, 'utf8'))).toEqual({ accepted: true }); // the plugin is added on every desktop
      await expect(runSessionCreate(agyOpts, [], managerExtras)).rejects.toThrow('past the notice'); // the next chat, without the yes
    } finally { fs.rmSync(stateFile, { force: true }); }
  });
});

describe('a terminal opened from a window', () => {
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

// Every chat carries the "what the assistant was given" line above the conversation. The native host pushes its own record; a
// Claude Code chat has no host, so this branch of session:create is the only sender, and its absence is SILENT.
describe('a Claude Code chat is described too', () => {
  it('announces ownership before a slow context lookup finishes, then sends a record that claims no tool list', async () => {
    const { sessionDiscovery } = await import('../src/main/session-discovery');
    const { buildClaudeCodeContext } = await import('../src/main/claude-code-context');
    let release!: (context: ReturnType<typeof buildClaudeCodeContext>) => void;
    vi.mocked(sessionDiscovery.claudeContext).mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const creating = runSessionCreate({ provider: 'claude', cwd: '/tmp' });
    await vi.waitFor(() => expect(rec.order).toContain('SESSION_CREATED send'));
    expect(contextSend(rec.sends)).toBeUndefined();
    release(buildClaudeCodeContext('/tmp', null));
    const { order, sends } = await creating;
    expectAssignedBeforeAnnounced(order);
    const pushed = contextSend(sends)!;
    expect(pushed.window).toBe('wc:2'); // to the owning window
    const ctx = pushed.payload.context;
    expect(ctx.assembledBy).toBe('claude-code');
    // null reads as "Claude Code chooses its own"; [] would read as "this assistant has no tools", false in the alarming direction.
    expect([ctx.tools, ctx.systemPrompt, ctx.contextWindowTokens]).toEqual([null, null, null]);
  });

  it('a native chat gets none from here: two records would race, and the host knows the budget', async () => {
    const { sends } = await runSessionCreate({ provider: 'native', cwd: '/tmp', binding: { providerId: 'p', modelId: 'm' } });
    expect(contextSend(sends)).toBeUndefined();
  });
});

describe('a conversation that is already open is not resumed a second time', () => {
  it('answers with the open session and brings it forward instead of creating another', async () => {
    const { result, createSession, sends } = await runSessionCreate(resume('native', 'native-open'), [openChat('native-open', 'native')]);
    expect(createSession).not.toHaveBeenCalled();
    expect(result).toMatchObject({ id: 'native-open', reused: true });
    // Nobody owns it (as here), so the focus request goes to the leader window.
    expect(sends.some((x) => x.channel === 'session:focus-request' && x.payload === 'native-open')).toBe(true);
    expect(sends.find((s) => s.channel === IPC.SESSION_CREATED)).toBeUndefined();
  });

  it('catches a second resume before Claude Code has reported the first one in', async () => {
    // The desktop-to-Claude id map fills in only at the first hook; until then the session manager alone knows which conversation it holds.
    const { result, createSession } = await runSessionCreate(resume('claude', 'claude-X'), [openChat('desk-9', 'claude')],
      { resumedConversationOf: (id: string) => (id === 'desk-9' ? 'claude-X' : undefined) });
    expect(createSession).not.toHaveBeenCalled();
    expect(result).toMatchObject({ id: 'desk-9', reused: true });
  });

  it('still resumes when no open session holds the conversation', async () => {
    const { result, createSession } = await runSessionCreate(resume('native', 'native-session-under-test'), [openChat('some-other', 'native')]);
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(result?.reused).toBeUndefined();
  });
});
