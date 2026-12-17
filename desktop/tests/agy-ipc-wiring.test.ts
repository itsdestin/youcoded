// What the main process does with an Antigravity chat around the AgyManager: the one record it keeps of it and the name it shows on resume.
// Real wiring (registerIpcHandlers, the runtime, the Conversation Store on a temp folder); only the manager's own agy process is left out.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.mock('electron', () => {
  const BrowserWindow: any = vi.fn(() => ({ loadURL: vi.fn(), on: vi.fn(), webContents: { send: vi.fn() } }));
  BrowserWindow.getAllWindows = vi.fn(() => []);
  return {
    app: { isPackaged: false, getPath: vi.fn(() => '/tmp'), getVersion: vi.fn(() => '0.0.0-test'), whenReady: vi.fn(() => new Promise(() => {})), on: vi.fn(), quit: vi.fn(), setAppUserModelId: vi.fn(), commandLine: { appendSwitch: vi.fn() }, getGPUInfo: vi.fn(() => new Promise(() => {})) },
    ipcMain: { handle: vi.fn(), on: vi.fn() }, BrowserWindow, Menu: { setApplicationMenu: vi.fn() },
    protocol: { registerSchemesAsPrivileged: vi.fn(), handle: vi.fn() }, dialog: { showOpenDialog: vi.fn() },
    clipboard: { readImage: vi.fn(() => ({ isEmpty: () => true })) }, nativeImage: {}, shell: { openExternal: vi.fn() },
    powerSaveBlocker: { start: vi.fn(() => 0), stop: vi.fn() }, webContents: { fromId: vi.fn(() => undefined) },
  };
});
// Storage of provider rows is not what this file is about (see ipc-handlers-create-ownership.test.ts).
vi.mock('../src/main/providers/provider-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/providers/provider-registry')>();
  return { ...actual, ProviderRegistry: class extends actual.ProviderRegistry { override async init(): Promise<void> { /* outside this file */ } } };
});

import { registerIpcHandlers } from '../src/main/ipc-handlers';
import { registerWithRuntime } from './helpers/register-ipc';
import { AgyManager, type AgyPublishers } from '../src/main/agy/manager';
import { getConversationStore, startConversationStore, stopConversationStore } from '../src/main/conversations/service';
import { IPC } from '../src/shared/types';
import { NEW_SESSION, RESUMING_NATIVE } from '../src/shared/session-title';

const CHAT = 'chat-under-test';
let dir: string;
beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-agy-wiring-'));
  await startConversationStore({ conversationsRoot: path.join(dir, 'conversations'), namesRoot: path.join(dir, 'names'), projectsDir: path.join(dir, 'projects'), topicsDir: path.join(dir, 'topics'), nativeHomeRoot: dir, device: 'here' });
});
afterEach(() => { vi.restoreAllMocks(); stopConversationStore(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });

/** Open one Antigravity chat through session:create. `renames` is every name a screen was told, in order. */
async function openChat(opts: { resume?: Awaited<ReturnType<AgyManager['resume']>> } = {}) {
  let publishers!: AgyPublishers;
  vi.spyOn(AgyManager.prototype, 'bindPublishers').mockImplementation((p) => { publishers = p; });
  vi.spyOn(AgyManager.prototype, 'create').mockResolvedValue({ agySessionId: 'agy-own-conversation-id' });
  if (opts.resume) vi.spyOn(AgyManager.prototype, 'resume').mockResolvedValue(opts.resume);
  const info = { id: CHAT, name: opts.resume ? RESUMING_NATIVE : 'New Session', cwd: dir, provider: 'antigravity', status: 'active', createdAt: 1, permissionMode: 'normal', skipPermissions: false };
  const sessions: any = new EventEmitter();
  Object.assign(sessions, { createSession: () => { sessions.emit('session-created', info); return info; }, destroySession: vi.fn(() => true), listSessions: () => [], getSession: () => info, sendInput: vi.fn(), resizeSession: vi.fn() });
  const renames: string[] = [];
  const window: any = { isDestroyed: () => false, webContents: { send: (channel: string, _id: string, name: string) => { if (channel === IPC.SESSION_RENAMED) renames.push(name); } } };
  const skills: any = { configStore: { getPackages: () => ({}) }, install: vi.fn(), installMany: vi.fn(), ensureBundledPluginsInstalled: vi.fn(), ensureMigrated: vi.fn() };
  const ipc = { handle: vi.fn(), on: vi.fn() };
  registerWithRuntime(registerIpcHandlers, ipc, sessions, window, skills);
  const create = ipc.handle.mock.calls.find((c) => c[0] === IPC.SESSION_CREATE)![1];
  await create({ sender: { id: 1 } }, { provider: 'antigravity', cwd: dir, name: info.name, skipPermissions: false, ...(opts.resume ? { resumeSessionId: CHAT } : {}) });
  return { publishers, renames };
}

describe('an Antigravity chat in the conversation list', () => {
  it('has one record, under the chat\'s own id, and the name Antigravity gives it lands there', async () => {
    const { publishers, renames } = await openChat();
    publishers.transcript(CHAT, { type: 'user-message', sessionId: CHAT, uuid: 'u1', timestamp: Date.now(), data: { text: 'hi' } } as never);
    publishers.side(CHAT, { kind: 'title', title: 'Fix the calculator' } as never);
    await vi.waitFor(() => expect(renames).toEqual(['Fix the calculator']));
    publishers.transcript(CHAT, { type: 'turn-complete', sessionId: CHAT, uuid: 't1', timestamp: Date.now(), data: {} } as never);
    await vi.waitFor(async () => {
      const records = await getConversationStore()!.list('antigravity');
      expect(records.map((r) => [r.id, r.title, r.originalPath])).toEqual([[CHAT, 'Fix the calculator', dir]]);
    });
  });
});

describe('the name of a resumed Antigravity chat', () => {
  const resumed = { agySessionId: null, via: 'resume' as const, cwd: '/tmp' };

  it('is the name the conversation list shows, also one the person typed', async () => {
    await getConversationStore()!.upsert({ id: CHAT, provider: 'antigravity', lastActive: new Date().toISOString() });
    await getConversationStore()!.setTitle('antigravity', CHAT, 'My tax questions');
    vi.spyOn(AgyManager.prototype, 'savedName').mockResolvedValue({ title: 'A name from Antigravity' });
    const { renames } = await openChat({ resume: resumed });
    await vi.waitFor(() => expect(renames).toEqual(['My tax questions']));
  });

  it('comes from the chat\'s own saved copy when the list has none', async () => {
    vi.spyOn(AgyManager.prototype, 'savedName').mockResolvedValue({ title: 'Fix the calculator', opening: 'the test fails' });
    const { renames } = await openChat({ resume: resumed });
    await vi.waitFor(() => expect(renames).toEqual(['Fix the calculator']));
  });

  it('is its opening words when nothing has named it', async () => {
    vi.spyOn(AgyManager.prototype, 'savedName').mockResolvedValue({ opening: 'the test fails' });
    const { renames } = await openChat({ resume: resumed });
    await vi.waitFor(() => expect(renames).toEqual(['the test fails']));
  });

  it('is never left on the Resuming placeholder, even for a chat nobody has named or written in', async () => {
    vi.spyOn(AgyManager.prototype, 'savedName').mockResolvedValue({});
    const { renames } = await openChat({ resume: resumed });
    await vi.waitFor(() => expect(renames).toEqual([NEW_SESSION]));
  });
});
