// The channel table, behaviour side: an entry placed in it is served by BOTH doors (the computer's ipcMain and the
// phone's RemoteServer) from one handler and one policy. Run through the real wiring (registerIpcHandlers + RemoteServer).
// The rules read from the code and the table as text (who may call what, nothing hand-written left) are in
// channel-table-rules.test.ts.
//
// Order matters a little: the family scenarios use the real bindings from registerIpcHandlers; the later "computer's
// own" scenarios re-bind a few families (window, ui, buddy, ...) to fakes.
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

type TestWindow = { id: number; sends: Array<[string, unknown]>; isDestroyed: () => boolean; webContents?: unknown };
const windows: TestWindow[] = [];
const windowSends: Array<[string, unknown]> = [];
vi.mock('electron', () => {
  const BrowserWindow: any = vi.fn(() => ({ loadURL: vi.fn(), on: vi.fn(), webContents: { send: vi.fn() } }));
  BrowserWindow.getAllWindows = () => windows.map((w) => ({ isDestroyed: w.isDestroyed, webContents: w.webContents ?? { id: w.id, send: (c: string, p: unknown) => w.sends.push([c, p]) } }));
  BrowserWindow.fromWebContents = () => null;
  return {
    app: { isPackaged: false, getPath: vi.fn(() => '/tmp'), getVersion: vi.fn(() => '0.0.0-test'), whenReady: vi.fn(() => new Promise(() => {})), on: vi.fn(), quit: vi.fn(), setAppUserModelId: vi.fn(), commandLine: { appendSwitch: vi.fn() }, getGPUInfo: vi.fn(() => new Promise(() => {})), relaunch: vi.fn(), exit: vi.fn(), dock: undefined },
    ipcMain: { handle: vi.fn(), on: vi.fn() },
    BrowserWindow,
    Menu: { setApplicationMenu: vi.fn() },
    protocol: { registerSchemesAsPrivileged: vi.fn(), handle: vi.fn() },
    dialog: { showOpenDialog: vi.fn() },
    clipboard: { readImage: vi.fn(() => ({ isEmpty: () => true })) },
    nativeImage: {},
    shell: { openExternal: vi.fn(), openPath: vi.fn(), showItemInFolder: vi.fn() },
    screen: { getCursorScreenPoint: () => ({ x: 0, y: 0 }) },
    systemPreferences: {},
    powerSaveBlocker: { start: vi.fn(() => 0), stop: vi.fn() },
    webContents: { getAllWebContents: () => [], fromId: () => null },
    utilityProcess: { fork: vi.fn() },
  };
});

// A tag registry we control, so the tag entries can be driven without the sync-space plumbing.
const fakeRegistry = {
  create: vi.fn(async (label: string, color: string) => ({ id: 'tag_1', label, color, archived: false, createdAt: 'now' })),
  update: vi.fn(async (id: string, patch: any) => ({ id, label: patch.label ?? 'x', color: patch.color ?? 'tag-gray', archived: !!patch.archived, createdAt: 'now' })),
  delete: vi.fn(async () => {}),
  list: vi.fn(async () => []),
};
let registryOn = true;
vi.mock('../src/main/conversations/tag-registry-service', () => ({
  getTagRegistry: () => (registryOn ? fakeRegistry : null),
  listTagsForHost: async () => (registryOn ? [] : { ok: false, error: "tag storage isn't available" }),
}));
const metaChanged = vi.fn();
vi.mock('../src/main/conversations/service', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  emitConversationMetaChanged: () => metaChanged(),
}));

import { registerIpcHandlers } from '../src/main/ipc-handlers';
import { registerWithRuntime } from './helpers/register-ipc';
import { RemoteServer } from '../src/main/remote-server';
import { CHANNEL_TABLE, findChannel, serveRemoteChannel, type MainChannelDef } from '../src/main/ipc/channel-table';
import { foldersChannels } from '../src/main/ipc/folders';
import { TABLE_ERROR_FLAG } from '../src/shared/backend-contract';
import { bindFirstRunManager } from '../src/main/ipc/first-run';
import { HOST_ADMIN_REFUSAL, bindRemoteAdmin } from '../src/main/ipc/remote-admin';
import { bindWindow } from '../src/main/ipc/window';
import { bindUi } from '../src/main/ipc/ui';
import { bindAppearance } from '../src/main/ipc/appearance';
import { bindBuddy } from '../src/main/ipc/buddy';
import { bindApp } from '../src/main/ipc/app';
import { officeIpc } from '../src/main/ipc/office';
import { shell } from 'electron';

// ---- set-up: the real wiring, plus a few test-only entries that exercise the mechanism ------------------------------------------

const calls: Array<{ name: string; payload: any; door: string }> = [];
const testEntries: MainChannelDef[] = [
  { name: 'test:echo', kind: 'handle', handler: (payload, ctx) => { calls.push({ name: 'test:echo', payload, door: ctx.door }); return { echoed: payload.value, doubled: payload.value * 2 }; } },
  { name: 'test:desktop-only', kind: 'handle', desktopOnly: true, handler: (payload, ctx) => { calls.push({ name: 'test:desktop-only', payload, door: ctx.door }); return { ran: true }; } },
  { name: 'test:refused-with-answer', kind: 'handle', remoteAllowed: false, refusal: { kind: 'reply', payload: { ok: false, error: 'host-admin' } }, handler: (payload, ctx) => { calls.push({ name: 'test:refused-with-answer', payload, door: ctx.door }); return { ran: true }; } },
  { name: 'test:fire', kind: 'on', handler: (payload, ctx) => { calls.push({ name: 'test:fire', payload, door: ctx.door }); } },
  { name: 'test:throws', kind: 'handle', handler: () => { throw new Error('boom from the handler'); } },
  { name: 'test:throws-string', kind: 'handle', handler: () => { throw 'a library threw a bare string'; } },
  { name: 'test:throws-soft', kind: 'handle', handler: () => { throw new Error('boom from the handler'); }, remoteOnError: () => 'soft answer' },
];
const isTestEntry = (name: string) => name.startsWith('test:');

const broadcastReloadPlugins = vi.fn();
const install = vi.fn(async () => ({ status: 'installed', type: 'plugin' }));
const uninstall = vi.fn(async () => ({ type: 'plugin' }));
// Stands in for the provider's own id resolution: a skill id names its parent plugin (skill-catalogue.test.ts has the real one).
const resolveUninstallTarget = vi.fn(async (id: string) => (id === 'youcoded-chatsearch:chatsearch' ? 'youcoded-chatsearch' : id === 'some-plugin' ? 'some-plugin' : null));

let server: RemoteServer;
let handlers: Map<string, (...args: any[]) => any>;
let onHandlers: Map<string, (...args: any[]) => any>;
let cleanup: () => Promise<void>;
const realEntries = CHANNEL_TABLE.length;
const windowBroadcasts: Array<[string, unknown]> = [];

function fakeClient() {
  const frames: any[] = [];
  const ws: any = Object.assign(new EventEmitter(), { readyState: 1, send: (raw: string) => frames.push(JSON.parse(raw)), close: vi.fn(), ping: vi.fn() });
  return { frames, client: { id: 'sock', ws, deviceId: 'phone-1', ip: '127.0.0.1', connectedAt: Date.now() } };
}
let nextRequest = 0;
/** A request as a paired phone sends it over the socket: the answer frame, plus everything the phone was sent. */
async function overRemote(type: string, payload?: any) {
  const who = fakeClient();
  const id = `phone-1:1:${++nextRequest}`;
  await (server as any).handleMessage(who.client, JSON.stringify({ type, id, payload }));
  return { answer: who.frames.find((f) => f.type === `${type}:response` && f.id === id)?.payload, frames: who.frames };
}
/** A request as the computer's window sends it (through the handler registered with Electron). */
const overIpc = (channel: string, payload?: any) => handlers.get(channel)!({ sender: { id: 7 } }, payload);

const desktopCtx = (extra: any = {}): any => ({ door: 'desktop', runtime: null, broadcast: vi.fn(), ...extra });
const phoneCtx = (extra: any = {}): any => ({ door: 'remote', runtime: null, broadcast: vi.fn(), ...extra });
const unsupported = (name: string) => ({ ok: false, error: `This feature isn't available over remote access yet (${name}).`, unsupported: true });
/** The phone door asked straight through the table, with a context we shape. */
const viaTable = (name: string, payload: unknown, ctx: any = phoneCtx()) => serveRemoteChannel(findChannel(name)!, payload, ctx);
const run = (name: string, payload?: unknown, ctx: any = desktopCtx()) => findChannel(name)!.handler(payload, ctx);

/** Swap one entry's handler for the length of `body`; always puts it back. */
async function withHandler(def: MainChannelDef, handler: MainChannelDef['handler'], body: () => Promise<void>) {
  const original = def.handler;
  def.handler = handler;
  try { await body(); } finally { def.handler = original; }
}
const failingWith = (message: string) => () => { throw new Error(message); };

beforeAll(() => {
  CHANNEL_TABLE.push(...testEntries);
  const sessionManager: any = Object.assign(new EventEmitter(), {
    createSession: vi.fn(), destroySession: vi.fn(), listSessions: vi.fn(() => []), sendInput: vi.fn(), resizeSession: vi.fn(), broadcastReloadPlugins,
  });
  const hookRelay: any = Object.assign(new EventEmitter(), { respond: vi.fn(() => true) });
  const config: any = { enabled: false, port: 9900, passwordHash: null, toSafeObject: () => ({}) };
  server = new RemoteServer(sessionManager, hookRelay, config, undefined, {
    broadcastToWindows: (channel, payload) => windowBroadcasts.push([channel, payload]),
  });
  const mockIpcMain: any = { handle: vi.fn(), on: vi.fn() };
  const mockWindow: any = { webContents: { send: vi.fn() }, isDestroyed: () => false };
  const mockSkillProvider: any = { configStore: { getPackages: vi.fn(() => ({})) }, install, uninstall, resolveUninstallTarget, getInstalled: vi.fn(async () => [{ id: 'a-skill' }]), installMany: vi.fn(), ensureBundledPluginsInstalled: vi.fn(), ensureMigrated: vi.fn() };
  const wiring = registerWithRuntime(registerIpcHandlers, mockIpcMain, sessionManager, mockWindow, mockSkillProvider, undefined as any, hookRelay, config, server);
  cleanup = wiring.cleanup;
  handlers = new Map(mockIpcMain.handle.mock.calls.map((c: any) => [c[0], c[1]]));
  onHandlers = new Map(mockIpcMain.on.mock.calls.map((c: any) => [c[0], c[1]]));
});
afterAll(async () => {
  CHANNEL_TABLE.length = realEntries; // leave the real families in place, drop the test ones
  await cleanup?.();
});
beforeEach(() => {
  windows.length = 0;
  windows.push({ id: 0, sends: windowSends, isDestroyed: () => false });
  windowSends.length = 0; windowBroadcasts.length = 0; calls.length = 0; registryOn = true; metaChanged.mockClear();
  broadcastReloadPlugins.mockClear(); install.mockClear(); uninstall.mockClear();
});

// ---- the mechanism ----------------------------------------------------------------------------------------------------------------

describe('a table entry is served by both doors', () => {
  it('a handle entry answers the same over Electron and the phone socket; computer-only and refused entries never run for a phone', async () => {
    const ipc = await overIpc('test:echo', { value: 21 });
    const remote = (await overRemote('test:echo', { value: 21 })).answer;
    expect(remote).toEqual(ipc);
    expect(remote).toEqual({ echoed: 21, doubled: 42 });
    // One handler, told which door called it.
    expect(calls.map((c) => c.door)).toEqual(['desktop', 'remote']);
    expect(calls.every((c) => c.payload.value === 21)).toBe(true);

    calls.length = 0;
    expect(await overIpc('test:desktop-only', { x: 1 })).toEqual({ ran: true });
    const refused = (await overRemote('test:desktop-only', { x: 1 })).answer;
    expect(refused).toMatchObject({ ok: false, unsupported: true });
    expect(refused.error).toContain('test:desktop-only');
    expect((await overRemote('test:refused-with-answer', {})).answer).toEqual({ ok: false, error: 'host-admin' });
    expect(calls.map((c) => c.name)).toEqual(['test:desktop-only']); // the handler ran only for the computer
    // A name that is not in the table still falls to the old switch (the phone default answer).
    expect((await overRemote('test:not-in-table', {})).answer).toMatchObject({ ok: false, unsupported: true });
  });

  it('a fire-and-forget entry is registered with ipcMain.on and the phone gets no reply', async () => {
    onHandlers.get('test:fire')!({ sender: { id: 7 } }, { n: 1 });
    const { frames } = await overRemote('test:fire', { n: 2 });
    expect(frames).toEqual([]);
    expect(calls.map((c) => [c.door, c.payload.n])).toEqual([['desktop', 1], ['remote', 2]]);
    expect(handlers.has('test:fire')).toBe(false);
  });

  it('a throwing handler rejects on Electron and answers a flagged {ok:false,error} on the phone; a soft answer is sent unflagged and logged', async () => {
    await expect(Promise.resolve().then(() => overIpc('test:throws'))).rejects.toThrow('boom from the handler');
    // WHY the flag: it lets the phone's page reject this reply for ANY channel; without it the caller would get a failure object as if it were data.
    expect((await overRemote('test:throws')).answer).toEqual({ ok: false, error: 'boom from the handler', [TABLE_ERROR_FLAG]: true });
    // A thrown non-Error still tells the phone what was thrown (not a generic sentence).
    expect((await overRemote('test:throws-string')).answer).toEqual({ ok: false, error: 'a library threw a bare string', [TABLE_ERROR_FLAG]: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect((await overRemote('test:throws-soft')).answer).toBe('soft answer');
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('test:throws-soft'), 'boom from the handler');
    } finally { warn.mockRestore(); }
  });
});

describe('every real table entry is served by both doors through its one handler', () => {
  it('desktop and phone run the same handler; a refused entry never runs it for a phone and gets its declared refusal', async () => {
    const problems: string[] = [];
    for (const def of CHANNEL_TABLE.filter((d) => !isTestEntry(d.name))) {
      const { handler, remoteGuard, remotePayload, remoteReply } = def;
      const seen: string[] = [];
      def.handler = (_payload: any, ctx: any) => { seen.push(ctx.door); return { sentinel: def.name }; };
      // WHY the phone-only policy is lifted HERE: a file read's folder gate refuses this test's empty payload before any
      // handler runs, and remote:devices:list reshapes a phone's answer. This test proves the two doors run ONE handler;
      // each gate has its own test.
      def.remoteGuard = undefined; def.remotePayload = undefined; def.remoteReply = undefined;
      try {
        // A phone-only entry (file:upload) is not registered on the computer at all.
        if (def.remoteOnly && handlers.has(def.name)) problems.push(`${def.name}: remote-only but registered with Electron`);
        // A fire-and-forget entry has no answer on either door: it is called, and only that is visible.
        const desktop = def.remoteOnly ? undefined : def.kind === 'on' ? (onHandlers.get(def.name)!({ sender: { id: 7 } }, {}), undefined) : await overIpc(def.name, {});
        const phone = await overRemote(def.name, {});
        const sentinel = { sentinel: def.name };
        const check = (ok: boolean, what: string) => { if (!ok) problems.push(`${def.name}: ${what}`); };
        const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
        if (def.remoteOnly) { check(same(seen, ['remote']), 'remote-only ran on the wrong door'); if (def.kind !== 'on') check(same(phone.answer, sentinel), 'remote-only answer'); continue; }
        if (def.kind !== 'on') check(same(desktop, sentinel), 'computer answer');
        if (def.desktopOnly || def.remoteAllowed === false) {
          check(same(seen, ['desktop']), `handler ran for a phone (${seen})`);
          const refusal = def.refusal ?? { kind: 'unsupported' };
          if (refusal.kind === 'silent') check(phone.frames.length === 0, 'silent refusal still replied');
          else if (refusal.kind === 'reply') check(same(phone.answer, refusal.payload), 'declared refusal not sent');
          else check(phone.answer?.ok === false && phone.answer?.unsupported === true, 'standard refusal not sent');
        } else {
          check(same(seen, ['desktop', 'remote']), `doors ran ${seen}`);
          check(def.kind === 'on' ? phone.frames.length === 0 : same(phone.answer, sentinel), 'phone answer');
        }
      } finally { Object.assign(def, { handler, remoteGuard, remotePayload, remoteReply }); }
    }
    expect(problems).toEqual([]);
  });
});

// ---- the families -----------------------------------------------------------------------------------------------------------------

describe('families: a phone keeps the soft answers it always got', () => {
  it('folders: when a call fails a phone gets Home / null / false while the computer still rejects', async () => {
    const def = (name: string) => foldersChannels.find((d) => d.name === name)!;
    await withHandler(def('folders:list'), failingWith('disk trouble'), async () => {
      const list = (await overRemote('folders:list')).answer;
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({ nickname: 'Home', path: os.homedir(), exists: true });
      await expect(Promise.resolve().then(() => overIpc('folders:list'))).rejects.toThrow('disk trouble');
    });
    await withHandler(def('folders:add'), failingWith('x'), async () => { expect((await overRemote('folders:add', { folderPath: '/x' })).answer).toBeNull(); });
    for (const n of ['folders:remove', 'folders:rename', 'folders:set-description']) {
      await withHandler(def(n), failingWith('x'), async () => { expect((await overRemote(n, { folderPath: '/x' })).answer, n).toBe(false); });
    }
  });

  it('folders: a folder added from the phone shows in the computer\'s list, and the reverse', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r31-folder-'));
    try {
      await overRemote('folders:add', { folderPath: dir, nickname: 'from phone' });
      expect((await overIpc('folders:list') as any[]).some((f) => f.path === path.resolve(dir) && f.nickname === 'from phone')).toBe(true);
      expect(await overIpc('folders:remove', { folderPath: dir })).toBe(true);
      expect((await overRemote('folders:list')).answer.some((f: any) => f.path === path.resolve(dir))).toBe(false);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('a failing skills or beta-channel call reaches the phone as a failure marker, and the computer still rejects', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await withHandler(findChannel('skills:list')!, failingWith('disk trouble'), async () => {
        expect((await overRemote('skills:list')).answer).toMatchObject({ ok: false, error: 'disk trouble', [TABLE_ERROR_FLAG]: true });
      });
      await withHandler(findChannel('update:set-beta-channel')!, failingWith('config locked'), async () => {
        expect((await overRemote('update:set-beta-channel', { enabled: true })).answer).toEqual({ ok: false, error: 'config locked' });
        await expect(Promise.resolve().then(() => overIpc('update:set-beta-channel', { enabled: true }))).rejects.toThrow('config locked');
      });
    } finally { warn.mockRestore(); }
  });
});

describe('tags: one body, and a change reaches every screen', () => {
  it('a tag created on a phone tells the phones AND the windows; one created on the computer tells the windows', async () => {
    const { answer } = await overRemote('tags:create', { label: 'Work', color: 'tag-red' });
    expect(answer).toMatchObject({ ok: true, tag: { label: 'Work', color: 'tag-red' } });
    expect(windowBroadcasts).toEqual([['tags:changed', {}]]);
    await overIpc('tags:create', { label: 'Home', color: 'tag-blue' });
    expect(windowSends).toEqual([['tags:changed', {}]]);
  });

  it('on the phone too: an invalid colour becomes grey, a non-text label is made text, and rename/delete refresh the search index', async () => {
    await overRemote('tags:create', { label: 'X', color: 'not-a-colour' });
    expect(fakeRegistry.create).toHaveBeenLastCalledWith('X', 'tag-gray');
    await overRemote('tags:update', { id: 'tag_1', patch: { label: 5, color: 'nope', archived: 1 } });
    expect(fakeRegistry.update).toHaveBeenLastCalledWith('tag_1', { label: '5', color: 'tag-gray', archived: true });
    metaChanged.mockClear();
    await overRemote('tags:update', { id: 'tag_1', patch: { label: 'New' } });
    await overRemote('tags:delete', { id: 'tag_1' });
    expect(metaChanged).toHaveBeenCalledTimes(2);
  });

  it('with no registry, both doors answer the same failure and never an empty list', async () => {
    registryOn = false;
    for (const [name, payload] of [['tags:create', { label: 'a', color: 'tag-red' }], ['tags:update', { id: 'x', patch: {} }], ['tags:delete', { id: 'x' }]] as const) {
      expect((await overRemote(name, payload)).answer).toEqual({ ok: false, error: 'tag registry unavailable' });
      expect(await overIpc(name, payload)).toEqual({ ok: false, error: 'tag registry unavailable' });
    }
    expect((await overRemote('tags:list')).answer).toEqual({ ok: false, error: "tag storage isn't available" });
  });
});

describe('modes, defaults and settings: same answer, same file, through either door', () => {
  // WHY a private home (CI, 2026-10-15): settings.json in the shared test home is written by test files in other workers at the same time.
  let home = '';
  let homeSpy: ReturnType<typeof vi.spyOn> | null = null;
  beforeAll(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-settings-doors-')); homeSpy = vi.spyOn(os, 'homedir').mockReturnValue(home); });
  afterAll(() => { homeSpy?.mockRestore(); fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }); });

  it('modes set on a phone is read back by the computer; a non-object defaults save writes nothing', async () => {
    expect(await overIpc('modes:get')).toEqual({ fast: false, effort: 'auto' });
    expect((await overRemote('modes:set', { fast: true })).answer).toEqual({ fast: true, effort: 'auto' });
    expect(await overIpc('modes:get')).toEqual({ fast: true, effort: 'auto' });
    expect((await overRemote('modes:get')).answer).toEqual({ fast: true, effort: 'auto' });
    const before = await overIpc('defaults:get');
    expect((await overRemote('defaults:set', 'junk')).answer).toEqual(before);
    expect((await overRemote('defaults:get')).answer).toEqual(before);
  });

  it('a modes save that cannot be written fails at both doors, so the switch can be put back', async () => {
    const file = path.join(os.homedir(), '.claude', 'youcoded-model-modes.json');
    fs.rmSync(file, { force: true });
    fs.mkdirSync(file, { recursive: true }); // a folder where the file goes: nothing can be written there
    try {
      await expect(Promise.resolve().then(() => overIpc('modes:set', { fast: true }))).rejects.toThrow();
      expect((await overRemote('modes:set', { fast: true })).answer).toMatchObject({ ok: false });
    } finally { fs.rmSync(file, { recursive: true, force: true }); }
  });

  it('settings: nobody can write onto Object.prototype, and a real field written by a phone is read by the computer', async () => {
    expect((await overRemote('settings:set', { field: '__proto__.polluted', value: 1 })).answer).toBe(false);
    expect(await overIpc('settings:set', { field: 'constructor.prototype.polluted', value: 1 })).toBe(false);
    expect(({} as any).polluted).toBeUndefined();
    expect((await overRemote('settings:get', { field: '__proto__' })).answer).toBeUndefined();
    expect(await overIpc('settings:get', { field: '__proto__' })).toBeUndefined();
    expect((await overRemote('settings:set', { field: 'r31Probe.nested', value: 'yes' })).answer).toBe(true);
    expect(await overIpc('settings:get', { field: 'r31Probe.nested' })).toBe('yes');
    expect(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8')).toContain('r31Probe');
  });
});

describe('what a phone is refused, as before', () => {
  it('analytics, update, dev, theme-marketplace and first-run channels it may not call answer the standard refusal', async () => {
    const types = ['analytics:get-opt-in', 'update:launch', 'update:download', 'update:changelog', 'dev:setup-workspace', 'dev:open-session-in',
      'theme-marketplace:refresh-registry', 'theme-marketplace:generate-preview', 'first-run:skip', 'first-run:state', 'first-run:local-download',
      'remote:install-tailscale', 'remote:auth-tailscale']; // the last two were never bridged
    for (const type of types) expect((await overRemote(type, {})).answer, type).toEqual(unsupported(type));
  });

  it('the beta channel reads the same over both doors; the dev session opener needs the computer\'s session manager', async () => {
    const desktop = await overIpc('update:get-beta-channel');
    expect((await overRemote('update:get-beta-channel')).answer).toEqual(desktop);
    expect(desktop).toEqual({ betaChannel: expect.toSatisfy((v: unknown) => v === null || typeof v === 'boolean'), effective: expect.any(Boolean) });
    await expect(run('dev:open-session-in', { cwd: '/x' }, { door: 'remote', runtime: null, broadcast: () => {} })).rejects.toThrow('session manager');
  });
});

describe('skills: install and uninstall keep working from a phone, and a bundled plugin cannot be removed from it', () => {
  it('a phone installing or removing an ordinary plugin gets the real result, like the computer, and running chats reload their plugins', async () => {
    expect((await overRemote('skills:install', { id: 'some-plugin' })).answer).toEqual({ status: 'installed', type: 'plugin' });
    expect(install).toHaveBeenCalledWith('some-plugin');
    expect(broadcastReloadPlugins).toHaveBeenCalledTimes(1);
    const phone = (await overRemote('skills:uninstall', { id: 'some-plugin' })).answer;
    expect(phone).toEqual({ type: 'plugin' });
    expect(await overIpc('skills:uninstall', { id: 'some-plugin' })).toEqual(phone);
    expect(broadcastReloadPlugins).toHaveBeenCalledTimes(3);
  });

  it('a bundled plugin is refused the same on both doors, also through the id of one of its skills, and nothing is removed', async () => {
    const refusal = { ok: false, error: 'bundled', type: 'plugin' };
    for (const id of ['youcoded-chatsearch', 'youcoded-chatsearch:chatsearch']) {
      expect((await overRemote('skills:uninstall', { id })).answer, id).toEqual(refusal);
      expect(await overIpc('skills:uninstall', { id }), id).toEqual(refusal);
    }
    expect(uninstall).not.toHaveBeenCalled();
    expect(broadcastReloadPlugins).not.toHaveBeenCalled();
  });
});

describe('first-run: the wizard channels reach whichever manager main.ts bound', () => {
  const manager = () => ({ retry: vi.fn(async () => {}), handleOAuthLogin: vi.fn(async () => {}), handleChatGptLogin: vi.fn(async () => {}), cancelAuth: vi.fn(async () => {}), getState: vi.fn(() => ({ currentStep: 'AUTHENTICATE' })) });

  it('with no manager bound, state says COMPLETE and connect-local-app says setup is not running', async () => {
    bindFirstRunManager({ getManager: () => null, getState: () => ({ currentStep: 'COMPLETE' }), chatgptAuth: null });
    expect(await run('first-run:state')).toEqual({ currentStep: 'COMPLETE' });
    expect(await run('first-run:connect-local-app', { baseUrl: 'http://x', name: 'x' })).toMatchObject({ ok: false });
    await expect(run('first-run:retry')).resolves.toBeUndefined();
  });

  it('the ChatGPT arm runs only when an account was bound, and a failing step is swallowed, never thrown into the window', async () => {
    const m = manager();
    bindFirstRunManager({ getManager: () => m as any, getState: () => m.getState(), chatgptAuth: null });
    await run('first-run:start-auth', { mode: 'chatgpt' });
    expect(m.handleChatGptLogin).not.toHaveBeenCalled();
    await run('first-run:start-auth', { mode: 'oauth' });
    expect(m.handleOAuthLogin).toHaveBeenCalledTimes(1);
    const account: any = {};
    bindFirstRunManager({ getManager: () => m as any, getState: () => m.getState(), chatgptAuth: account });
    await run('first-run:start-auth', { mode: 'chatgpt' });
    expect(m.handleChatGptLogin).toHaveBeenCalledWith(account);
    expect(await run('first-run:state')).toEqual({ currentStep: 'AUTHENTICATE' });
    m.cancelAuth.mockRejectedValue(new Error('nope'));
    await expect(run('first-run:cancel-auth')).resolves.toBeUndefined();
  });
});

// ---- remote administration, themes, and the computer's own small channels --------------------------------------------------------

describe('remote administration', () => {
  it('set-password, set-config, rename and unpair answer the one shared refusal', async () => {
    for (const name of ['remote:set-password', 'remote:set-config', 'remote:devices:rename', 'remote:devices:unpair']) {
      expect(await viaTable(name, {}), name).toEqual({ reply: true, payload: { ok: false, error: HOST_ADMIN_REFUSAL } });
    }
  });

  it('reading the configuration stays answered from the host this phone is on; the device list is bare for a window and { devices } for a phone', async () => {
    const host = {
      config: { toSafeObject: () => ({ port: 9900 }), port: 9900 }, getClientCount: () => 2, getClientList: () => [{ id: 'a' }],
      getStatus: () => ({ state: 'running' }), getDeviceList: () => [{ id: 'd1' }],
    };
    const ctx = phoneCtx({ remote: { host } });
    expect(await viaTable('remote:get-config', undefined, ctx)).toEqual({ reply: true, payload: { port: 9900, clientCount: 2 } });
    expect(await viaTable('remote:get-client-count', undefined, ctx)).toEqual({ reply: true, payload: 2 });
    expect(await viaTable('remote:status', undefined, ctx)).toEqual({ reply: true, payload: { state: 'running' } });
    expect(await viaTable('remote:devices:list', undefined, ctx)).toEqual({ reply: true, payload: { devices: [{ id: 'd1' }] } });
    // The computer's door reads the server main handed over; with none, an empty list.
    bindRemoteAdmin({ config: { port: 1, toSafeObject: () => ({}) } as any, server: undefined, applyKeepAwake: () => {} });
    expect(await run('remote:devices:list')).toEqual([]);
  });
});

describe('themes and appearance', () => {
  it('a phone reading a theme that is not installed or badly named gets two different soft answers; the computer rejects on a bad slug', async () => {
    const read = async (payload: unknown) => (await viaTable('theme:read-file', payload) as any).payload;
    const bad = await read({ slug: '../../etc/hostname' });
    const missing = await read({ slug: 'definitely-not-installed' });
    expect(bad).toMatchObject({ ok: false });
    expect(missing).toMatchObject({ ok: false });
    expect(bad.error).not.toEqual(missing.error);
    expect(await read({})).toEqual(bad);
    await expect(Promise.resolve().then(() => run('theme:read-file', { slug: '../x' }))).rejects.toThrow(bad.error);
  });

  it('a theme change from a window reaches the other windows and every phone; one from a phone reaches the windows and the OTHER phones', async () => {
    windows.length = 0;
    windows.push({ id: 1, sends: [], isDestroyed: () => false }, { id: 2, sends: [], isDestroyed: () => false }, { id: 3, sends: [], isDestroyed: () => true });
    const sendToPhones = vi.fn();
    run('appearance:broadcast', { theme: 'meadow-mist' }, desktopCtx({ sender: { id: 1 }, desktop: { sendToPhones } }));
    expect(windows[0].sends).toEqual([]); // not back to the window that sent it
    expect(windows[1].sends).toEqual([['appearance:sync', { theme: 'meadow-mist' }]]);
    expect(windows[2].sends).toEqual([]);
    expect(sendToPhones).toHaveBeenCalledWith({ type: 'appearance:sync', payload: { theme: 'meadow-mist' } });

    const sendToWindows = vi.fn(); const relayToOthers = vi.fn();
    await viaTable('appearance:broadcast', { theme: 'golden' }, phoneCtx({ remote: { sendToWindows, relayToOthers } }));
    expect(sendToWindows).toHaveBeenCalledWith('appearance:sync', { theme: 'golden' });
    expect(relayToOthers).toHaveBeenCalledWith({ type: 'appearance:sync', payload: { theme: 'golden' } }, { queueWhileRestoring: true });
    sendToWindows.mockClear(); relayToOthers.mockClear();
    await viaTable('appearance:broadcast', 'midnight', phoneCtx({ remote: { sendToWindows, relayToOthers } })); // not an object: ignored
    expect(sendToWindows).not.toHaveBeenCalled();
    expect(relayToOthers).not.toHaveBeenCalled();
  });

  it('favourite themes: a phone reads them, only the computer sets one; appearance:set merges into the one file both doors read', async () => {
    const set = vi.fn();
    bindAppearance({ getThemeFavorites: () => ['a'], setThemeFavorite: set, offeredThemes: () => new Set<string>(), starThemesOnce: () => false });
    expect(await viaTable('appearance:get-favorite-themes', undefined)).toEqual({ reply: true, payload: ['a'] });
    expect(await viaTable('appearance:favorite-theme', { slug: 'a', favorited: true })).toEqual({ reply: true, payload: unsupported('appearance:favorite-theme') });
    expect(set).not.toHaveBeenCalled();

    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-appearance-'));
    const spy = vi.spyOn(os, 'homedir').mockReturnValue(home);
    try {
      expect(await run('appearance:get')).toBeNull();
      expect(await run('appearance:set', { theme: 'a' })).toBe(true);
      expect(await viaTable('appearance:set', { font: 'x' })).toMatchObject({ reply: true });
      expect(await run('appearance:get')).toEqual({ theme: 'a', font: 'x' });
    } finally { spy.mockRestore(); fs.rmSync(home, { recursive: true, force: true }); }
  });
});

describe('the small singles', () => {
  it('attention:presence names the screen itself, never what the message claims, and drops anything malformed', async () => {
    const presence = vi.fn();
    bindApp({ presence });
    await viaTable('attention:presence', { sessionId: 's', front: true, input: true, id: 99 }, phoneCtx({ audienceId: -4 }));
    expect(presence).toHaveBeenLastCalledWith('remote', -4, { sessionId: 's', front: true, input: true, hello: false });
    await viaTable('attention:presence', { sessionId: 'x'.repeat(300), front: 'yes' }, phoneCtx({ audienceId: -4 }));
    expect(presence).toHaveBeenLastCalledWith('remote', -4, { sessionId: null, front: false, input: false, hello: false });
    await viaTable('attention:presence', { sessionId: 's', front: true }); // no screen behind it
    expect(presence).toHaveBeenCalledTimes(2);
  });

  it('a phone\'s screen action reaches the other phones and the computer\'s windows; a window\'s reaches every phone', async () => {
    const relayToOthers = vi.fn(); const emitUiAction = vi.fn(); const sendToPhones = vi.fn();
    bindUi({ getCommands: async () => [], emitUiAction });
    await viaTable('ui:action', { type: 'go' }, phoneCtx({ remote: { relayToOthers } }));
    expect(relayToOthers).toHaveBeenCalledWith({ type: 'ui:action', payload: { type: 'go' } });
    expect(emitUiAction).toHaveBeenCalledWith({ type: 'go' });
    run('ui:action:broadcast', { type: 'back' }, desktopCtx({ desktop: { sendToPhones } }));
    expect(sendToPhones).toHaveBeenCalledWith({ type: 'ui:action', payload: { type: 'back' } });
  });

  it('favourites are read in both shapes (a window\'s bare list, a phone\'s { favorites }); platform and a missing scores service answer instead of throwing', async () => {
    const file = path.join(os.homedir(), '.claude', 'youcoded-favorites.json');
    fs.rmSync(file, { force: true });
    try {
      expect(await viaTable('favorites:set', { favorites: ['chess'] })).toEqual({ reply: true, payload: true });
      expect(await run('favorites:get')).toEqual(['chess']);
      expect(await run('favorites:set', ['flappy'])).toBe(true);
      expect(await viaTable('favorites:get', undefined)).toMatchObject({ reply: true });
      expect(await run('favorites:get')).toEqual(['flappy']);
    } finally { fs.rmSync(file, { force: true }); }
    expect(await viaTable('platform:get', undefined)).toEqual({ reply: true, payload: process.platform });
    expect(await viaTable('arcade:status', undefined)).toMatchObject({ reply: true, payload: { ok: false, status: 0 } });
  });

  it('zoom keeps each door\'s own window: the computer zooms its main window (or any open one once it closes), a phone the first open window', async () => {
    const mk = (start: number) => { let level = start; return { level: () => level, win: { isDestroyed: () => false, webContents: { getZoomLevel: () => level, setZoomLevel: (l: number) => { level = l; } } } as any }; };
    windows.length = 0; // no window anywhere: both answer 100
    bindWindow({ getMainWindow: () => null });
    expect(await viaTable('zoom:get', undefined)).toEqual({ reply: true, payload: 100 });
    expect(await run('zoom:get')).toBe(100);
    // The main window is gone but another is open: the phone still zooms, and so does the computer's door — it falls
    // back to the open window instead of answering a dead window's 100.
    const survivor = mk(0);
    windows.push({ id: 5, sends: [], isDestroyed: () => false, webContents: survivor.win.webContents });
    bindWindow({ getMainWindow: () => ({ isDestroyed: () => true }) as any });
    expect(await viaTable('zoom:in', undefined)).toEqual({ reply: true, payload: Math.round(Math.pow(1.2, 0.5) * 100) });
    expect(survivor.level()).toBe(0.5);
    expect(await run('zoom:in')).toBe(Math.round(Math.pow(1.2, 1) * 100));
    expect(survivor.level()).toBe(1);
    // The main window is alive: the computer's door zooms it (clamped at the top), reset answers 100.
    const main = mk(4.9);
    bindWindow({ getMainWindow: () => main.win });
    expect(await run('zoom:in')).toBe(Math.round(Math.pow(1.2, 5) * 100));
    expect(await run('zoom:reset')).toBe(100);
    expect(main.level()).toBe(0);
  });
});

describe('document comments: one body, both doors', () => {
  const missingPath = { ok: false, error: 'missing-field', field: 'path' };
  const withDir = async (prefix: string, body: (dir: string) => Promise<void>) => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    try { await body(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  };

  it('a missing path is refused the same way for a phone as for a window', async () => {
    for (const name of ['docComments:list', 'docComments:add', 'docComments:watch', 'docComments:unwatch']) {
      expect(await viaTable(name, {}), name).toEqual({ reply: true, payload: missingPath });
      expect(await run(name, {}), name).toEqual(missingPath);
    }
  });

  it('a folder the app does not show is refused for a phone; a folder of an open session is known', () => withDir('yc-doc-root-', async (dir) => {
    const ask = (roots: string[]) => viaTable('docComments:list', { path: 'a.md', projectRoot: dir }, phoneCtx({ remote: { sessionRoots: () => roots } }));
    const refused = (await ask([]) as any).payload;
    expect(refused).toMatchObject({ ok: false });
    expect(await ask([dir])).toEqual({ reply: true, payload: { ok: true, comments: [] } });
    expect(refused.error).not.toBe(missingPath.error);
  }));

  it('a phone that never watched can unwatch quietly; one that did drops only its own id', () => withDir('yc-doc-watch-', async (dir) => {
    const remote = (id: number | undefined) => ({ sessionRoots: () => [dir], docCommentsSubscriberId: () => id ?? -1, currentDocCommentsId: () => id });
    const ask = (name: string, id: number | undefined) => viaTable(name, { path: 'a.md', projectRoot: dir }, phoneCtx({ remote: remote(id) })) as Promise<any>;
    expect(await ask('docComments:unwatch', undefined)).toEqual({ reply: true, payload: { ok: true } });
    expect((await ask('docComments:watch', -7)).payload.ok).toBe(true);
    expect(await ask('docComments:unwatch', -7)).toEqual({ reply: true, payload: { ok: true } });
  }));
});

describe('the buddy keeps its consent gate', () => {
  const status = { needed: true, supported: true, installed: false };
  const helper = (refusal: string | null) => ({ refresh: vi.fn(async () => status), showRefusal: vi.fn(() => refusal), install: vi.fn(), remove: vi.fn() });
  const manager = () => ({ show: vi.fn(), hide: vi.fn(), toggleChat: vi.fn(), dismiss: vi.fn(), dragEnded: vi.fn(), setViewedSession: vi.fn(),
    getViewedSession: vi.fn(() => 's1'), moveMascotFromPointer: vi.fn(), setMascotHit: vi.fn(), getStatus: vi.fn(() => ({ dismissed: false, visible: true })), captureWindows: vi.fn(() => []), chatWebContents: vi.fn() });

  it('buddy:show re-reads the helper status and refuses with the gate\'s words, never showing the buddy', async () => {
    const m = manager(); const h = helper('gate-says-no');
    bindBuddy({ buddyManager: m as any, helper: h as any });
    expect(await run('buddy:show')).toEqual({ ok: false, reason: 'gate-says-no' });
    expect(h.refresh).toHaveBeenCalledTimes(1);
    expect(h.showRefusal).toHaveBeenCalledWith(status);
    expect(m.show).not.toHaveBeenCalled();
  });

  it('buddy:show passes only the two known styles on, and buddy:mascot-hit tells the window manager whether the pointer is on him', async () => {
    const m = manager();
    bindBuddy({ buddyManager: m as any, helper: helper(null) as any });
    for (const style of ['tray', 'floating', 'sideways', undefined]) await run('buddy:show', style === undefined ? undefined : { style });
    expect(m.show.mock.calls.map((c: unknown[]) => c[0])).toEqual(['tray', 'floating', undefined, undefined]);
    expect(findChannel('buddy:mascot-hit')!.kind).toBe('on');
    run('buddy:mascot-hit', { over: true });
    run('buddy:mascot-hit', { over: 'yes' });
    expect(m.setMascotHit.mock.calls).toEqual([[true], [false]]);
  });

  it('buddy:show shows the buddy when the gate lets it through, and install/remove re-read the status only after a change', async () => {
    const m = manager(); const h = helper(null);
    bindBuddy({ buddyManager: m as any, helper: h as any });
    expect(await run('buddy:show')).toEqual({ ok: true });
    expect(m.show).toHaveBeenCalledTimes(1);
    h.install.mockResolvedValueOnce({ ok: true }); h.refresh.mockClear();
    expect(await run('buddy:install-helper')).toEqual({ ok: true });
    expect(h.refresh).toHaveBeenCalledTimes(1);
    h.remove.mockResolvedValueOnce({ ok: false, error: 'nope' }); h.refresh.mockClear();
    expect(await run('buddy:remove-helper')).toEqual({ ok: false, error: 'nope' });
    expect(h.refresh).not.toHaveBeenCalled();
  });
});

describe('shell:open-external only ever opens web links', () => {
  const open = (url: unknown) => run('shell:open-external', { url });
  beforeEach(() => { vi.mocked(shell.openExternal).mockClear(); });

  it('refuses file, script, app, mail, ftp, scheme-less and empty addresses and anything that is not text: nothing reaches the operating system', async () => {
    for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'intent://scan/#Intent;scheme=zxing;end', 'mailto:someone@example.com',
      'ftp://example.com/x', '//example.com/x', 'example.com', '', undefined, null, 42, { href: 'https://example.com' }]) await open(url);
    expect(shell.openExternal).not.toHaveBeenCalled();
  });

  it('opens http and https addresses, and only that address', async () => {
    for (const url of ['http://localhost:5173/', 'https://example.com/a?b=1']) await open(url);
    expect(vi.mocked(shell.openExternal).mock.calls).toEqual([['http://localhost:5173/'], ['https://example.com/a?b=1']]);
  });
});

// ---- Office -----------------------------------------------------------------------------------------------------------------------

describe('Office channels reach the module that registered them', () => {
  it('a phone is refused before any handler runs', async () => {
    const handler = vi.fn(); officeIpc.removeHandler('office:rename'); officeIpc.handle('office:rename', handler);
    expect(await serveRemoteChannel(findChannel('office:rename')!, { path: '/x.docx', newName: 'y.docx' }, phoneCtx()))
      .toEqual({ reply: true, payload: unsupported('office:rename') });
    expect(handler).not.toHaveBeenCalled();
  });

  describe('from a phone', () => {
    const phone = { id: -1 };
    const doors = { ready: vi.fn(async () => ({ port: 9920, base: '/e1' })), open: vi.fn(async (): Promise<{ port: number; base: string; key: string } | null> => ({ port: 9920, base: '/e1', key: 'k' })) };
    const remote = { door: 'remote', runtime: null, broadcast: vi.fn(), remote: { office: () => ({ sender: phone, doors, device: 'd', peer: '100.64.0.9' }) } } as any;
    const serve = (name: string, payload: unknown) => serveRemoteChannel(findChannel(name)!, payload as any, remote);
    const hear = (name: string, answer: unknown) => { const h = vi.fn(async () => answer); officeIpc.removeHandler(name); officeIpc.handle(name, h); return h; };

    it('opens a file as a window of its own, with the address its editor is served at', async () => {
      const h = hear('office:open', { ok: true, token: 't', origin: 'office://t' });
      expect(await serve('office:open', { path: '/work/Plan.docx' })).toMatchObject({ payload: { ok: true, phone: { port: 9920, key: 'k' } } });
      expect(h).toHaveBeenCalledWith({ sender: phone }, '/work/Plan.docx');
      expect(doors.open).toHaveBeenCalledWith({ token: 't', file: '/work/Plan.docx', device: 'd', peer: '100.64.0.9' });
    });

    it('gives the document back when no port is free, rather than leave it open unseen', async () => {
      hear('office:open', { ok: true, token: 't', origin: 'office://t' });
      const close = hear('office:close', undefined);
      doors.open.mockResolvedValueOnce(null);
      expect(await serve('office:open', { path: '/work/Plan.docx' })).toMatchObject({ payload: { ok: false } });
      expect(close).toHaveBeenCalledWith({ sender: phone }, 't');
    });

    it('learns whether Office is here, not which files were last opened on the computer', async () => {
      hear('office:status', { available: true, recent: [{ path: '/work/Pay.xlsx' }], project: { name: 'work', files: [] } });
      expect(await serve('office:status', { projectRoot: null })).toMatchObject({ payload: { available: true, recent: [], project: null, phone: { port: 9920, base: '/e1' } } });
    });

    it('never opens a password or key file', async () => {
      const h = hear('office:open', { ok: true });
      expect(await serve('office:open', { path: `${process.env.HOME}/.ssh/id_rsa` })).toMatchObject({ payload: { ok: false } });
      expect(h).not.toHaveBeenCalled();
    });

    it('is refused anything that opens a dialog on the computer', async () => {
      const h = hear('office:invoke', 'ok');
      for (const cmd of ['open_dialog', 'save_dialog', 'save_file_as', 'print_document']) await serve('office:invoke', { token: 't', cmd, args: {} }).catch(() => {});
      expect(h).not.toHaveBeenCalled();
      await serve('office:invoke', { token: 't', cmd: 'save_file', args: {} });
      expect(h).toHaveBeenCalledTimes(1);
    });
  });

  it('a request reaches the module with the calling window and the old positional arguments; before Office registered it answers with an error', async () => {
    const seen: unknown[][] = [];
    const record = (name: string, answer: unknown) => { officeIpc.removeHandler(name); officeIpc.handle(name, (e, ...args) => { seen.push([e.sender.id, ...args]); return answer as any; }); };
    record('office:restore', { ok: true }); record('office:save-copy', { ok: true, possible: true }); record('office:rename', { ok: true });
    const send = (name: string, payload: unknown) => run(name, payload, desktopCtx({ sender: { id: 7 } }));
    expect(await send('office:restore', { path: '/a.docx', versionId: 'v1' })).toEqual({ ok: true });
    await send('office:save-copy', { token: 't', mode: 'check', data: undefined });
    await send('office:rename', { path: '/a.docx', newName: 'b.docx' });
    expect(seen).toEqual([[7, '/a.docx', 'v1'], [7, 't', 'check', undefined], [7, '/a.docx', 'b.docx']]);
    officeIpc.removeHandler('office:status');
    await expect(Promise.resolve(send('office:status', { projectRoot: null }))).rejects.toThrow(/not ready/);
  });

  it('a window\'s message reaches every listener, and a listener that was removed hears nothing', () => {
    const a = vi.fn(); const b = vi.fn();
    officeIpc.on('office:comments-answer', a); officeIpc.on('office:comments-answer', b);
    run('office:comments-answer', { id: 'i', result: { ok: true }, token: 't' }, desktopCtx({ sender: { id: 7 } }));
    officeIpc.off('office:comments-answer', b);
    run('office:comments-answer', { id: 'j', result: 1, token: 't' }, desktopCtx({ sender: { id: 7 } }));
    expect(a.mock.calls.map((c) => [c[0].sender.id, ...c.slice(1)])).toEqual([[7, 'i', { ok: true }, 't'], [7, 'j', 1, 't']]);
    expect(b).toHaveBeenCalledTimes(1);
    officeIpc.off('office:comments-answer', a);
  });

  it('refuses a channel the table does not declare, one declared as the other kind, and a second handler for the same channel', () => {
    expect(() => officeIpc.handle('office:nope', vi.fn())).toThrow(/not an Office 'handle' channel/);
    expect(() => officeIpc.on('office:nope', vi.fn())).toThrow(/not an Office 'on' channel/);
    expect(() => officeIpc.on('office:open', vi.fn())).toThrow(/not an Office 'on' channel/);
    expect(() => officeIpc.handle('office:proceed', vi.fn())).toThrow(/not an Office 'handle' channel/);
    officeIpc.removeHandler('office:close'); officeIpc.handle('office:close', vi.fn());
    expect(() => officeIpc.handle('office:close', vi.fn())).toThrow(/second handler/);
    officeIpc.removeHandler('office:close');
  });
});
