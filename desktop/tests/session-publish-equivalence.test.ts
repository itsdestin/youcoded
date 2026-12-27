// Every session-scoped push reaches the same audiences with the same payload through `publish`: owner and
// subscribers get `(channel, ...args)`, the primary window only when there is no audience, a phone exactly
// one `{type, payload}`. Behavioural: real registerIpcHandlers, real WindowRegistry, recording phone
// server.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'events';

const h = vi.hoisted(() => ({ sent: new Map<number, Array<{ channel: string; args: any[] }>>(), watcher: null as any }));

vi.mock('electron', () => {
  const BrowserWindowMock: any = vi.fn(() => ({ loadURL: vi.fn(), on: vi.fn(), webContents: { send: vi.fn() } }));
  BrowserWindowMock.getAllWindows = vi.fn(() => []);
  BrowserWindowMock.fromWebContents = vi.fn(() => ({ focus: vi.fn(), isDestroyed: () => false }));
  return {
    app: { isPackaged: false, getPath: vi.fn(() => '/tmp'), getVersion: vi.fn(() => '0.0.0-test'), whenReady: vi.fn(() => new Promise(() => {})), on: vi.fn(), quit: vi.fn(), setAppUserModelId: vi.fn(), commandLine: { appendSwitch: vi.fn() }, getGPUInfo: vi.fn(() => new Promise(() => {})) },
    ipcMain: { handle: vi.fn(), on: vi.fn() },
    BrowserWindow: BrowserWindowMock,
    // A window's webContents is a recorder keyed by its id: what each window was sent is the observable.
    webContents: { fromId: (id: number) => ({ isDestroyed: () => false, send: (channel: string, ...args: any[]) => { (h.sent.get(id) ?? h.sent.set(id, []).get(id)!).push({ channel, args }); } }) },
    Menu: { setApplicationMenu: vi.fn() },
    protocol: { registerSchemesAsPrivileged: vi.fn(), handle: vi.fn() },
    dialog: { showOpenDialog: vi.fn() },
    clipboard: { readImage: vi.fn(() => ({ isEmpty: () => true })) },
    nativeImage: {},
    shell: { openExternal: vi.fn() },
    powerSaveBlocker: { start: vi.fn(() => 0), stop: vi.fn() },
  };
});

// The transcript watcher is the one source object registerIpcHandlers builds itself; capture it to fire its events.
vi.mock('../src/main/transcript-watcher', async () => {
  const { EventEmitter } = await import('node:events');
  class FakeWatcher extends EventEmitter {
    constructor() {
      super();
      h.watcher = this;
      // Every other method the handlers call at wiring time is inert.
      return new Proxy(this, { get: (t: any, k) => (k in t ? t[k] : () => undefined) });
    }
  }
  return { TranscriptWatcher: FakeWatcher };
});

import { registerIpcHandlers } from '../src/main/ipc-handlers';
import { WindowRegistry } from '../src/main/window-registry';
import { createRuntime } from '../src/main/create-runtime';
import { createElectronPlatform } from '../src/main/electron-platform';
import { IPC } from '../src/shared/types';
import { createPublish } from '../src/main/publish';
import { bindMeshHost } from '../src/main/mesh/watch/app-bridge';
import { moveHost } from '../src/main/mesh/move-bridge';

it('a failed window delivery cannot stop phones or following session bookkeeping', () => {
  const toSockets = vi.fn();
  const afterWindows = vi.fn();
  const publish = createPublish({
    records: { note: () => 1, epochOf: () => 'epoch' },
    toWindows: () => { throw new Error('disposed frame'); },
    toSockets,
  });
  expect(() => publish('s', 'event', {}, { afterWindows })).not.toThrow();
  expect(afterWindows).toHaveBeenCalledOnce();
  expect(toSockets).toHaveBeenCalledOnce();
});

const PRIMARY = 1, OWNER = 2, BUDDY = 3, OTHER = 4;
const SID = 'sess-1';

interface World { registry: WindowRegistry; phoneMessages: any[]; runtime: any; remote: any; sessionManager: any; outbox: any; sentTo: (id: number) => Array<{ channel: string; args: any[] }> }

function boot(): World {
  h.sent.clear();
  const registry = new WindowRegistry();
  registry.registerWindow(PRIMARY, 1);
  registry.registerWindow(OWNER, 2);
  registry.registerWindow(BUDDY, 3, 'buddy');
  registry.registerWindow(OTHER, 4);
  registry.assignSession(SID, OWNER);
  registry.subscribe(SID, BUDDY);

  const phoneMessages: any[] = [];
  const remote = {
    isRunning: vi.fn(() => false), getClientCount: vi.fn(() => 0), broadcastStatusData: vi.fn(), onStatusChange: vi.fn(() => () => {}),
    broadcast: vi.fn((m: any) => { phoneMessages.push(m); }),
    setSessionMetaWiring: vi.fn(), setLastTopic: vi.fn(), setHandoffRoute: vi.fn(),
  };
  const sessionManager: any = new EventEmitter();
  Object.assign(sessionManager, {
    createSession: vi.fn(), destroySession: vi.fn(() => true), listSessions: vi.fn(() => []), getSession: vi.fn(() => undefined),
    sendInput: vi.fn(), resizeSession: vi.fn(), hasSession: vi.fn(() => true),
    setChunkNoter: vi.fn(), getPtySize: vi.fn(() => null),
  });
  const mainWindow: any = {
    isDestroyed: () => false,
    webContents: { id: PRIMARY, send: (channel: string, ...args: any[]) => { (h.sent.get(PRIMARY) ?? h.sent.set(PRIMARY, []).get(PRIMARY)!).push({ channel, args }); } },
  };
  const skillProvider: any = { configStore: { getPackages: vi.fn(() => ({})) }, install: vi.fn(), installMany: vi.fn(), ensureBundledPluginsInstalled: vi.fn(), ensureMigrated: vi.fn(), getInstalled: vi.fn(() => []) };
  const runtime = createRuntime({
    userDataDir: '/tmp', appVersion: '0.0.0-test', platform: createElectronPlatform(), chatgptAuth: null, sessionManager,
  });
  const wiring = registerIpcHandlers(
    { handle: vi.fn(), on: vi.fn() } as any, sessionManager, mainWindow, skillProvider,
    undefined as any, undefined, undefined, remote as any, registry as any, undefined as any, runtime, undefined,
  );
  return { registry, phoneMessages, runtime, remote, sessionManager, outbox: wiring.outboxBroadcast, sentTo: (id) => h.sent.get(id) ?? [] };
}

const only = (w: World, channel: string) => (id: number) => w.sentTo(id).filter((s) => s.channel === channel);
const phoneOf = (w: World, type: string) => w.phoneMessages.filter((m) => m.type === type);

/** One family: how to fire its real source event, what the windows get after the channel, what a phone gets. */
interface Family {
  name: string;
  channel: string;
  fire(w: World, payload: any): void;
  payload: any;
  windowArgs?: (payload: any) => any[];
  phonePayload?: (payload: any) => any;
  /** Not a session's event stream: every phone gets it un-numbered and the record never holds it. */
  conversationLevel?: boolean;
}

const ev = { sessionId: SID, type: 'assistant-text', uuid: 'u1', timestamp: 1, data: { text: 'hi', model: 'm1' } };
const FAMILIES: Family[] = [
  { name: 'transcript event (native)', channel: IPC.TRANSCRIPT_EVENT, payload: ev, fire: (w, p) => w.runtime.nativeHost.emit('transcript-event', p) },
  { name: 'transcript event (Claude Code watcher)', channel: IPC.TRANSCRIPT_EVENT, payload: ev, fire: (_w, p) => h.watcher.emit('transcript-event', p) },
  {
    name: 'hook event (native ask)', channel: IPC.HOOK_EVENT,
    payload: { type: 'PermissionRequest', sessionId: SID, payload: { _requestId: 'native-r1', tool_name: 'Bash' }, timestamp: 1 },
    fire: (w, p) => w.runtime.nativeHost.emit('hook-event', p),
  },
  {
    name: 'specialists event', channel: IPC.SPECIALISTS_EVENT, payload: { kind: 'run', sessionId: SID, run: { childId: 'c1' } },
    fire: (w, p) => w.runtime.nativeHost.emit('specialists-event', p),
  },
  { name: 'session context', channel: IPC.NATIVE_SESSION_CONTEXT, payload: { sessionId: SID, context: { a: 1 } }, fire: (w, p) => w.runtime.nativeHost.emit('session-context', p) },
  {
    name: 'shell event', channel: IPC.NATIVE_SHELL_EVENT, payload: { sessionId: SID, run: { shellId: 's1' } },
    fire: (w, p) => w.runtime.nativeHost.emit('shell-event', p),
  },
  { name: 'permission mode', channel: IPC.NATIVE_PERMISSION_MODE, payload: { sessionId: SID, mode: 'auto-edit' }, fire: (w, p) => w.runtime.nativeHost.emit('permission-mode', p) },
  {
    name: 'model state', channel: IPC.NATIVE_MODEL_STATE, payload: { sessionId: SID, modelId: 'm1', state: 'loaded', sizeBytes: 5, loadedBytes: null },
    fire: (w) => {
      w.runtime.nativeHost.sessionsForModel = vi.fn(() => [SID]);
      w.runtime.engineManager.emit('models-changed', [{ id: 'm1', state: 'loaded', sizeBytes: 5, loadedBytes: undefined }]);
    },
  },
  {
    // Windows get (sessionId, change); phones get {sessionId, ...change}: the one family whose two shapes differ.
    name: 'session meta changed', channel: IPC.SESSION_META_CHANGED, payload: { flag: 'tag:t1', value: true },
    fire: (w, p) => w.outbox.sessionMeta(SID, p),
    windowArgs: (p) => [SID, p], phonePayload: (p) => ({ sessionId: SID, ...p }),
    // Keyed by the Claude id no phone watches, so it goes to every phone, un-numbered and unrecorded. Pinned by the per-session delivery test below.
    conversationLevel: true,
  },
];

describe('publish delivers what each sendForSession + broadcast pair delivered', () => {
  let w: World;
  beforeEach(() => { w = boot(); });

  for (const f of FAMILIES) {
    describe(f.name, () => {
      it('reaches the session\'s owner and subscriber with the same arguments, and nobody else', () => {
        f.fire(w, f.payload);
        const at = only(w, f.channel);
        const expected = [{ channel: f.channel, args: f.windowArgs ? f.windowArgs(f.payload) : [f.payload] }];
        expect(at(OWNER)).toEqual(expected);
        expect(at(BUDDY)).toEqual(expected);
        expect(at(OTHER)).toEqual([]);
        expect(at(PRIMARY)).toEqual([]); // the primary window is the ownerless fallback only
      });

      it('reaches every phone once, as {type, payload} numbered with the record\'s {epoch, seq}', () => {
        f.fire(w, f.payload);
        // publish numbers the event, so a phone can say where it got to and get what it missed.
        const message = { type: f.channel, payload: f.phonePayload ? f.phonePayload(f.payload) : f.payload };
        expect(phoneOf(w, f.channel)).toEqual([f.conversationLevel ? message : { ...message, epoch: expect.any(String), seq: 1 }]);
      });

      it('falls back to the primary window when nobody owns the session (and phones still hear it)', () => {
        w.registry.releaseSession(SID);
        f.fire(w, f.payload);
        const at = only(w, f.channel);
        expect(at(PRIMARY)).toEqual([{ channel: f.channel, args: f.windowArgs ? f.windowArgs(f.payload) : [f.payload] }]);
        expect(at(OWNER)).toEqual([]);
        expect(phoneOf(w, f.channel)).toHaveLength(1);
      });
    });
  }
});

describe('the record sees what publish delivered', () => {
  it('every family lands in the session\'s ring as one numbered event with the phone\'s payload', () => {
    const w = boot();
    w.runtime.records.begin(SID);
    for (const f of FAMILIES) f.fire(w, f.payload);
    const events = w.runtime.records.events(SID);
    const noted = FAMILIES.filter((f) => !f.conversationLevel);
    expect(events.map((e: any) => e.type)).toEqual(noted.map((f) => f.channel));
    expect(events.map((e: any) => e.seq)).toEqual(noted.map((_f, i) => i + 1));
    expect(events.at(-1).payload).toEqual(noted.at(-1)!.payload);
  });
});

describe('the record keeps a session\'s terminal bytes only while phone access is on (as the phone server\'s own buffer did)', () => {
  it('a chunk is noted for the phone\'s terminal view while the phone server runs, and not at all when it does not', () => {
    const w = boot();
    w.runtime.records.begin('s1');
    const noter = w.sessionManager.setChunkNoter.mock.calls.at(-1)[0];
    expect(noter('s1', 'hello')).toBeNull();
    expect(w.runtime.records.stats().ptyUnits).toBe(0);
    w.remote.isRunning.mockReturnValue(true);
    expect(noter('s1', 'hello')).toMatchObject({ offset: 0 });
    expect(w.runtime.records.stats().ptyUnits).toBe(5);
  });
});

it('helpers that arrive under an open chat are drawn in the window that has it, for Claude Code and built-in chats', async () => {
  const w = boot();
  const step = (from: string) => ({ type: 'assistant-text', sessionId: SID, uuid: from, timestamp: 1, data: { text: from, parentAgentToolUseId: 'toolu_1' } });
  h.watcher.helperEvents = vi.fn(async () => [step('claude')]);
  w.runtime.nativeHost.helperEventsAsync = vi.fn(async () => [step('built-in')]);
  bindMeshHost({ sessionIdForChat: () => SID, chatIdForSession: () => null } as never);
  moveHost()!.helpersLanded!('claude-code:c1', ['side/subagents/agent-a1.jsonl', 'side/subagents/agent-a1.meta.json', 'side/tool-results/x.txt']);
  moveHost()!.helpersLanded!('native:p1', ['helper/child-1.jsonl']);
  await vi.waitFor(() => expect(w.sentTo(OWNER).filter((m) => m.channel === IPC.TRANSCRIPT_EVENT).map((m) => m.args[0].uuid)).toEqual(['claude', 'built-in']));
  expect(h.watcher.helperEvents).toHaveBeenCalledWith(SID, new Set(['a1']));
  expect(w.runtime.nativeHost.helperEventsAsync).toHaveBeenCalledWith(SID, new Set(['child-1']));
});
