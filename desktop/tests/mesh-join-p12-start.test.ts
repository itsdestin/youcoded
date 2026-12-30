// The start path with the Mesh on: what registerIpcHandlers asks the Mesh before a resume, and what it then hands the
// session manager or the assistant's host. Real wiring; the session manager, the Mesh and the host's resume are stand-ins.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const rec = vi.hoisted(() => ({ userData: '' }));
vi.mock('electron', () => {
  const BrowserWindow: any = vi.fn(() => ({ loadURL: vi.fn(), on: vi.fn(), webContents: { send: vi.fn() } }));
  BrowserWindow.getAllWindows = vi.fn(() => []);
  return {
    app: { isPackaged: false, getPath: vi.fn(() => rec.userData || '/tmp'), getVersion: vi.fn(() => '0.0.0-test'), whenReady: vi.fn(() => new Promise(() => {})), on: vi.fn(), quit: vi.fn(), setAppUserModelId: vi.fn(), commandLine: { appendSwitch: vi.fn() }, getGPUInfo: vi.fn(() => new Promise(() => {})) },
    ipcMain: { handle: vi.fn(), on: vi.fn() }, BrowserWindow, Menu: { setApplicationMenu: vi.fn() },
    protocol: { registerSchemesAsPrivileged: vi.fn(), handle: vi.fn() }, dialog: { showOpenDialog: vi.fn() },
    clipboard: { readImage: vi.fn(() => ({ isEmpty: () => true })) }, nativeImage: {}, shell: { openExternal: vi.fn() },
    powerSaveBlocker: { start: vi.fn(() => 0), stop: vi.fn() }, webContents: { fromId: vi.fn(() => undefined), getAllWebContents: vi.fn(() => []) },
  };
});
vi.mock('../src/main/prerequisite-installer', async (orig) => ({ ...(await orig() as object), nodeRefusal: async () => null }));
vi.mock('../src/main/providers/provider-registry', async (orig) => {
  const actual = await orig<typeof import('../src/main/providers/provider-registry')>();
  return { ...actual, ProviderRegistry: class extends actual.ProviderRegistry { override async init(): Promise<void> {} override async list() { return []; } } };
});

import { registerIpcHandlers } from '../src/main/ipc-handlers';
import { registerWithRuntime } from './helpers/register-ipc';
import { NativeSessionHost } from '../src/main/harness/native-session-host';
import { nativeStoreSlug } from '../src/main/slug-encoding';
import { MESH_LOAD_LIMIT_MS, noteMeshStarting, setActiveMeshUi } from '../src/main/mesh/active';
import { bindMeshHost, onAfterExit } from '../src/main/mesh/watch/app-bridge';
import { applyCloseAnswer } from '../src/main/close-request-manager';
import { SessionManager } from '../src/main/session-manager';
import { moveHost } from '../src/main/mesh/move-bridge';
import { SessionRecords } from '../src/main/session-record';
import { lastModeOf } from '../src/main/chat-modes';
import { withMeshChats } from '../src/main/mesh-lists';
import { IPC } from '../src/shared/types';

const GONE = '/definitely/not/a/folder/talk-only-project';
let dir: string;
beforeEach(() => {
  expect(os.homedir()).toBe(process.env.YOUCODED_TEST_HOME); // everything below writes under it
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-p12-'));
  rec.userData = path.join(dir, 'userData');
  fs.mkdirSync(rec.userData);
  // a talk-only start refuses without the app's relay script installed
  const hooks = path.join(os.homedir(), '.claude', 'youcoded-hooks');
  fs.mkdirSync(hooks, { recursive: true }); fs.writeFileSync(path.join(hooks, 'relay.js'), '// test');
});
afterEach(() => {
  setActiveMeshUi(null); bindMeshHost(null); vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

/** A stand-in Mesh: what `over` does not name answers nothing. */
function mesh(over: Record<string, unknown> = {}) {
  const all: Record<string, unknown> = {
    chatKeyFor: (k: string, id: string) => `${k}:${id}`, localFolder: async (d: string) => d,
    settingsOf: async () => ({}), settingTimesOf: async () => ({}), setSetting: async () => true, ...over,
  };
  setActiveMeshUi(new Proxy(all, { get: (t, name) => (name === 'then' ? undefined : t[name as string] ?? (async () => null)) }) as never);
}

function app(opts: { hookRelay?: EventEmitter; welcomeBack?: unknown; manager?: Record<string, unknown> } = {}) {
  const manager: any = new EventEmitter();
  manager.setMaxListeners(50);
  const sessions = new Map<string, any>();
  manager.on('session-exit', (id: string) => sessions.delete(id));
  Object.assign(manager, {
    createSession: vi.fn((o: any) => {
      const info = { id: o.resumeSessionId ?? 'desktop-1', name: o.name, cwd: o.cwd, provider: o.provider ?? 'claude', status: 'active', createdAt: 1, permissionMode: 'normal', skipPermissions: o.skipPermissions };
      sessions.set(info.id, info);
      return info;
    }),
    destroySession: vi.fn(() => true), listSessions: () => [...sessions.values()], getSession: (id: string) => sessions.get(id),
    sendInput: vi.fn(), resizeSession: vi.fn(), isTalkOnly: () => false, isShuttingDown: () => false, markStarted: vi.fn(),
  }, opts.manager);
  const window: any = { isDestroyed: () => false, webContents: { send: vi.fn() } };
  const skills: any = { configStore: { getPackages: () => ({}) }, install: vi.fn(), installMany: vi.fn(), ensureBundledPluginsInstalled: vi.fn(), ensureMigrated: vi.fn() };
  const ipc = { handle: vi.fn(), on: vi.fn() };
  registerWithRuntime(registerIpcHandlers, ipc, manager, window, skills, undefined, opts.hookRelay, undefined, undefined, undefined, undefined, undefined, opts.welcomeBack);
  const create = (o: Record<string, unknown>) => ipc.handle.mock.calls.find((c) => c[0] === IPC.SESSION_CREATE)![1]({ sender: { id: 1 } }, { name: 'x', skipPermissions: false, ...o }) as Promise<any>;
  const launched = () => manager.createSession.mock.calls.at(-1)?.[0] as Record<string, any>;
  return { manager, create, launched };
}

const scratch = () => path.join(rec.userData, 'talk-only', 'shared');
const transcriptOfMode = (name: string, id: string, mode: string) => {
  const file = path.join(os.homedir(), '.claude', 'projects', name, `${id}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `{"type":"permission-mode","permissionMode":"${mode}","sessionId":"${id}"}\n`);
  return file;
};

describe('a chat that ends here, and what a device watching it is told', () => {
  const told = () => { const ids: string[] = []; const stop = onAfterExit((id, push) => { if (push.type === IPC.SESSION_DESTROYED) ids.push(id); }); return { ids, stop }; };
  it('a window closed on it is not the chat being closed: nothing is said, so the watching tab stays', () => {
    const real = new SessionManager();
    const a = app({ manager: { keptOpen: real.keptOpen } });
    // (the real end: the program's exit is heard inside destroySession, before it returns)
    real.destroySession = (id: string) => { a.manager.emit('session-exit', id, 0); return true; };
    const endForWindowClose = (id: string): void => { real.endForWindowClose(id); };
    const t = told();
    applyCloseAnswer({ close: true, reopen: true }, ['desktop-1'], { endKeepingChat: endForWindowClose, releaseSession: () => {}, untrack: () => {} });
    expect(t.ids).toEqual([]);
    a.manager.emit('session-exit', 'desktop-1', 0);   // the same chat reopened under the same id, then really closed
    expect(t.ids).toEqual(['desktop-1']);
    a.manager.emit('session-exit', 'desktop-2', 0);   // the program ending any other way is still said, and closes the tab there
    expect(t.ids).toEqual(['desktop-1', 'desktop-2']);
    t.stop();
  });
});

describe('a resume the window makes, with the Mesh on', () => {
  // there -> here -> there -> back: what a screen saved earlier (a page's chat, a reopen list, an ended tab) names a file the chat has since left
  it('a chat named by an earlier file of it starts on the file it is in now, and the tab says which chat it is', async () => {
    mesh({ chatKeyFor: () => 'claude-code:own', placedSessionOf: () => 'now-file' });
    const a = app();
    const info = await a.create({ resumeSessionId: 'own', cwd: '/tmp' });
    expect(a.launched().resumeSessionId).toBe('now-file');
    expect(info.chatId).toBe('claude-code:own');
  });
  it('an older file the Resume list hides does too; one holding messages of its own opens as itself', async () => {
    mesh({ chatKeyFor: () => 'claude-code:own', placedSessionOf: () => 'now-file', chatFacts: async () => [{ chatId: 'claude-code:own', leftovers: ['was-file'] }] });
    const a = app();
    await a.create({ resumeSessionId: 'was-file', cwd: '/tmp' });
    expect(a.launched().resumeSessionId).toBe('now-file');
    await a.create({ resumeSessionId: 'own-words', cwd: '/tmp' });
    expect(a.launched().resumeSessionId).toBe('own-words');
  });
  it('a chat another device has is not started, and the refusal names it', async () => {
    const startPlanFor = vi.fn(async () => null);
    mesh({ startGate: async () => 'claude-code:ord-9', startPlanFor });
    const a = app();
    await expect(a.create({ resumeSessionId: 'ord-9', cwd: '/tmp' })).rejects.toThrow('mesh-chat-elsewhere:claude-code:ord-9');
    expect(startPlanFor).not.toHaveBeenCalled();
    expect(a.manager.createSession).not.toHaveBeenCalled();
  });
  it('has the chat’s files put back before anything else is asked; a new chat asks neither', async () => {
    const order: string[] = [];
    mesh({ restoreBeforeStart: async (k: string, id: string) => { order.push(`restore ${k} ${id}`); }, startPlanFor: async () => { order.push('plan'); return null; } });
    const a = app();
    await a.create({ resumeSessionId: 'ord-7', cwd: '/tmp' });
    expect(order).toEqual(['restore claude-code ord-7', 'plan']);
    order.length = 0;
    await a.create({ cwd: '/tmp' });
    expect(order).toEqual([]);
  });
  it('project missing: a talk-only start in the scratch folder, keeping the project path for the transcript, with a model', async () => {
    const startPlanFor = vi.fn(async () => ({ chatId: 'claude-code:ord-1', talkOnly: true, note: 'TALK' }));
    mesh({ startPlanFor });
    const a = app();
    await a.create({ provider: 'claude', resumeSessionId: 'ord-1', cwd: GONE });
    expect(startPlanFor).toHaveBeenCalledWith('claude-code', 'ord-1', false);
    expect(a.launched()).toMatchObject({ cwd: scratch(), meshStart: true, talkOnly: { transcriptCwd: GONE }, contextNote: 'TALK', model: 'sonnet' });
    await a.create({ provider: 'claude', resumeSessionId: 'ord-10', cwd: GONE, model: 'opus[1m]' });
    expect(a.launched().model).toBe('opus[1m]');
  });
  it('project missing and not talk-only is refused, never started somewhere else', async () => {
    mesh({ startPlanFor: async () => ({ refuse: true }) });
    const a = app();
    await expect(a.create({ resumeSessionId: 'ord-6', cwd: GONE })).rejects.toThrow('project-missing');
    expect(a.manager.createSession).not.toHaveBeenCalled();
  });
  it('a project copied elsewhere on this device: asked about and opened at that place', async () => {
    const startPlanFor = vi.fn(async () => ({ talkOnly: false, note: 'BACK' }));
    const copied = os.tmpdir(); // a folder that exists on every system
    mesh({ startPlanFor, localFolder: async (d: string) => (d === GONE ? copied : d) });
    const a = app();
    await a.create({ resumeSessionId: 'ord-7', cwd: GONE });
    expect(startPlanFor).toHaveBeenCalledWith('claude-code', 'ord-7', true);
    expect(a.launched()).toMatchObject({ cwd: copied, contextNote: 'BACK' });
  });
  it('the "files are back" entry waits for the program’s first start', async () => {
    const after = vi.fn(async () => {});
    mesh({ startPlanFor: async () => ({ talkOnly: false, note: 'BACK', after }) });
    const a = app();
    await a.create({ resumeSessionId: 'ord-5', cwd: '/tmp' });
    expect(a.launched().talkOnly).toBeUndefined();
    expect(after).not.toHaveBeenCalled();
  });
  it('files attached on another device are named to the assistant, after the move’s own note; a screen cannot name folders', async () => {
    mesh({ startPlanFor: async () => ({ note: 'BACK' }), attachedNote: async () => ({ note: 'FILES', dir: '/mesh/att' }) });
    const a = app();
    await a.create({ resumeSessionId: 'att-1', cwd: '/tmp', readDirs: ['/from/a/screen'] });
    expect(a.launched()).toMatchObject({ contextNote: 'BACK\n\nFILES', readDirs: ['/mesh/att'] });
  });
  it('a broken check fails that one start only', async () => {
    mesh({ startPlanFor: async () => { throw new Error('boom'); } });
    const a = app();
    await expect(a.create({ resumeSessionId: 'ord-7', cwd: GONE })).rejects.toThrow('mesh-start-check-failed');
    mesh();
    await a.create({ resumeSessionId: 'ord-8', cwd: GONE });
    expect(a.launched()).toMatchObject({ cwd: GONE });
  });
  it('a chat with no plan, and a Mesh that is off, start as asked with no note', async () => {
    mesh();
    const a = app();
    for (const on of [true, false]) {
      if (!on) setActiveMeshUi(null);
      await a.create({ resumeSessionId: on ? 'ord-2' : 'ord-4', cwd: GONE });
      expect(a.launched()).toMatchObject({ cwd: GONE });
      expect(a.launched().contextNote).toBeUndefined();
    }
  });
  it.each(['resumed', 'moved here'])('a "No folder" chat (%s) starts in this device’s own, without the trust question', async (how) => {
    const own = path.join(rec.userData, 'No folder');
    const theirs = '/home/other/.config/youcoded/No folder';
    fs.mkdirSync(own, { recursive: true });
    mesh({ localFolder: async (d: string) => (d === theirs ? own : d) });
    const a = app();
    await a.create({ resumeSessionId: 'none-1', ...(how === 'resumed' ? { cwd: theirs } : { cwd: own, meshStart: true }) });
    expect(a.launched()).toMatchObject({ cwd: own });
    const trust = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude.json'), 'utf8'));
    expect(trust.projects[own].hasTrustDialogAccepted).toBe(true);
  });
});

describe('the permission mode through the start path', () => {
  it('a resumed Claude Code chat is launched in the mode its transcript last had; a new chat is left as asked', async () => {
    const file = transcriptOfMode('p12-mode', 'mode-1', 'bypassPermissions');
    fs.writeFileSync(path.join(os.homedir(), '.claude', 'youcoded-defaults.json'), JSON.stringify({ skipPermissions: true }));
    try {
      const a = app();
      await a.create({ resumeSessionId: 'mode-1', cwd: '/tmp' });
      expect(a.launched().skipPermissions).toBe(true);
      await a.create({ cwd: '/tmp' });
      expect(a.launched().skipPermissions).toBe(false);
    } finally { fs.rmSync(file, { force: true }); fs.rmSync(path.join(os.homedir(), '.claude', 'youcoded-defaults.json'), { force: true }); }
  });
  it('a chat-only start is not given the mode, and keeps it in the control log for later', async () => {
    const file = transcriptOfMode('p12-chat-only', 'ord-11', 'bypassPermissions');
    const setSetting = vi.fn(async () => true);
    mesh({ startPlanFor: async () => ({ chatId: 'claude-code:ord-11', talkOnly: true, note: 'TALK' }), settingsOf: async () => ({ permissionMode: 'bypass' }), settingTimesOf: async () => ({ permissionMode: 1 }), setSetting });
    try {
      const a = app();
      await a.create({ resumeSessionId: 'ord-11', cwd: GONE });
      expect(a.launched().skipPermissions).toBe(false);
      expect(setSetting).toHaveBeenCalledWith('claude-code:ord-11', 'permissionMode', 'bypass');
    } finally { fs.rmSync(file, { force: true }); }
  });
  it('is recorded at the start, on a mode change and from a Claude Code hook, under the chat’s id', async () => {
    const hookRelay = Object.assign(new EventEmitter(), { respond: vi.fn() });
    const listening = vi.spyOn(SessionRecords.prototype, 'onModeChange');
    const seen = (mode: string) => vi.waitFor(async () => expect((await lastModeOf('wire-start'))?.mode).toBe(mode));
    const a = app({ hookRelay });
    await a.create({ resumeSessionId: 'wire-start', cwd: '/tmp' });
    await seen('normal');
    (listening.mock.calls.at(-1)![0] as (s: string, m: string) => void)('wire-start', 'plan');
    await seen('plan');
    hookRelay.emit('hook-event', { type: 'PreToolUse', sessionId: 'wire-start', payload: { permission_mode: 'acceptEdits' } });
    await seen('auto-accept');
  });
  it('is not saved by a start that could not read the control log', async () => {
    mesh({ settingsOf: async () => { throw new Error('unreadable'); } });
    const a = app();
    await a.create({ resumeSessionId: 'wire-unread', cwd: '/tmp' });
    await new Promise((done) => setTimeout(done, 100));
    expect(await lastModeOf('wire-unread')).toBeNull();
  });
  it('a screen reading of Skip permissions is not kept for a session started without it', async () => {
    const setSetting = vi.fn(async () => true);
    mesh({ setSetting });
    const listening = vi.spyOn(SessionRecords.prototype, 'onModeChange');
    const a = app();
    await a.create({ cwd: '/tmp' });
    bindMeshHost({ chatIdForSession: () => 'claude-code:footer' } as never);
    const changed = listening.mock.calls.at(-1)![0] as (s: string, m: string) => void;
    changed('desktop-1', 'bypass');
    expect(setSetting).not.toHaveBeenCalled();
    changed('desktop-1', 'plan');
    expect(setSetting).toHaveBeenCalledWith('claude-code:footer', 'permissionMode', 'plan');
  });
});

describe('a native chat started by the Mesh', () => {
  const place = (cwd: string, id: string) => {
    const file = path.join(os.homedir(), '.youcoded', 'sessions', nativeStoreSlug(cwd), `${id}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, '{"v":1}\n');
    return file;
  };
  const host = () => ({
    resume: vi.spyOn(NativeSessionHost.prototype, 'resume').mockResolvedValue(true),
    create: vi.spyOn(NativeSessionHost.prototype, 'create').mockResolvedValue(undefined as never),
  });
  const chat = (id: string, more: Record<string, unknown>) => ({ provider: 'native', resumeSessionId: id, meshStart: true, ...more });

  it('refuses when the transcript was not placed, and never starts an empty chat under the same id', async () => {
    const h = host();
    const a = app();
    const binding = { providerId: 'openrouter', modelId: 'm' };
    await expect(a.create(chat('mesh-none', { cwd: dir, binding }))).rejects.toThrow();
    await expect(a.create(chat('mesh-none', { cwd: dir, binding, meshStart: undefined, talkOnly: { transcriptCwd: null } }))).rejects.toThrow();
    expect(h.resume).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
    expect(a.manager.destroySession).toHaveBeenCalledWith('mesh-none');
  });
  it('talk-only: the host resumes under the project path, told so with the note; the session keeps the scratch folder', async () => {
    const h = host();
    const file = place(GONE, 'mesh-talk');
    try {
      const info = await app().create(chat('mesh-talk', { cwd: '/tmp', talkOnly: { transcriptCwd: GONE }, contextNote: 'NOTE' }));
      expect(h.resume).toHaveBeenCalledWith('mesh-talk', GONE, undefined, { talkOnly: true, note: 'NOTE' });
      expect(info.cwd).toBe('/tmp');
    } finally { fs.rmSync(file, { force: true }); }
  });
  it('files back: the host resumes in the real folder with the note only', async () => {
    const h = host();
    const file = place(dir, 'mesh-back');
    try {
      await app().create(chat('mesh-back', { cwd: dir, contextNote: 'BACK' }));
      expect(h.resume).toHaveBeenCalledWith('mesh-back', dir, undefined, { talkOnly: false, note: 'BACK' });
    } finally { fs.rmSync(file, { force: true }); }
  });
  // An assistant chat keeps its id across reopens, so "chat-only" must be forgotten when it ends or starts again in full.
  it('mode changes are recorded again once a chat-only run ended or the chat was reopened in full', async () => {
    host();
    const id = 'mesh-mode';
    const files = [place(GONE, id), place(dir, id)];
    const setSetting = vi.fn(async () => true);
    mesh({ setSetting });
    const listening = vi.spyOn(SessionRecords.prototype, 'onModeChange');
    try {
      const a = app();
      const talk = chat(id, { cwd: '/tmp', talkOnly: { transcriptCwd: GONE }, contextNote: 'N' });
      await a.create(talk);
      const changed = listening.mock.calls.at(-1)![0] as (s: string, m: string) => void;
      bindMeshHost({ chatIdForSession: (s: string) => `native:${s}` } as never);
      changed(id, 'ask');
      expect(setSetting).not.toHaveBeenCalled();
      a.manager.emit('session-exit', id, 0);
      changed(id, 'ask');
      expect(setSetting).toHaveBeenCalledTimes(1);
      await a.create(talk);
      a.manager.emit('session-exit', id, 0);
      await a.create(chat(id, { cwd: dir, meshStart: undefined }));
      changed(id, 'ask');
      expect(setSetting).toHaveBeenCalledTimes(2);
    } finally { files.forEach((f) => fs.rmSync(f, { force: true })); }
  });
});

describe('a chat that moved to another device', () => {
  it('is not offered again by Welcome back here', async () => {
    const store = { track: vi.fn(), untrack: vi.fn(), atLaunch: vi.fn(async () => []), list: vi.fn(() => []) };
    const session = { id: 'desktop-m1', provider: 'claude', cwd: '/tmp', status: 'active', resumeSessionId: 'conv-m' };
    let live = true;
    const stop = vi.fn(async () => { live = false; return { status: 'stopped' }; });
    app({ welcomeBack: store, manager: { getSession: () => (live ? session : undefined), listSessions: () => (live ? [session] : []), stopSessionForHandoff: stop, destroySession: vi.fn(() => false) } });
    await moveHost()!.endSession('claude-code:conv-m');
    expect(stop).toHaveBeenCalledWith('desktop-m1');
    expect(store.untrack).toHaveBeenCalledWith('desktop-m1');
  });
});

describe('the Resume list when the Mesh has nothing to add', () => {
  const rows = [{ sessionId: 'mine', name: 'x', provider: 'claude' }] as never;
  it('with the Mesh off it is the very same list', () => {
    const list = Promise.resolve(rows);
    expect(withMeshChats(list)).toBe(list);
  });
  it('with no second device, and when reading the other devices fails, it is the plain list', async () => {
    mesh();
    expect(await withMeshChats(Promise.resolve(rows))).toBe(rows);
    mesh({ chatFacts: async () => { throw new Error('the mesh is busy'); } });
    expect(await withMeshChats(Promise.resolve(rows))).toBe(rows);
  });
});

describe('a start while the Mesh is still loading', () => {
  const ID = '3b0d5a11-9d0e-4f6c-8a43-5a2f0c9d1e77';
  async function startWhileLoading(run: (a: ReturnType<typeof app>) => Promise<any>) {
    let loaded!: () => void;
    noteMeshStarting(new Promise<void>((r) => { loaded = r; }));
    const a = app();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const out = run(a).then(() => 'started', (e: Error) => e.message);
      await vi.advanceTimersByTimeAsync(MESH_LOAD_LIMIT_MS);
      vi.useRealTimers();
      return { out: await out, a };
    } finally { vi.useRealTimers(); loaded(); }
  }

  it('a chat whose file is not on this computer says it cannot start, and no program runs without its history', async () => {
    const { out, a } = await startWhileLoading((x) => x.create({ cwd: dir, resumeSessionId: ID }));
    expect(out).toBe('mesh-start-check-failed');
    expect(a.manager.createSession).not.toHaveBeenCalled();
  });

  it('a chat whose file is here starts as usual', async () => {
    transcriptOfMode('-somewhere', ID, 'default');
    const { out, a } = await startWhileLoading((x) => x.create({ cwd: dir, resumeSessionId: ID }));
    expect(out).toBe('started');
    expect(a.manager.createSession).toHaveBeenCalled();
    fs.rmSync(path.join(os.homedir(), '.claude', 'projects', '-somewhere'), { recursive: true, force: true });
  });
});
