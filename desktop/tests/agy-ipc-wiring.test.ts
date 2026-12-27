// What the main process does with an Antigravity chat around the AgyManager: the one record it keeps of it and the name it shows on resume.
// Real wiring (registerIpcHandlers, the runtime, the Conversation Store on a temp folder); only the manager's own agy process is left out.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The one window a proposal is shown to (automations are sent to every web contents, not through `window`).
const everyWindow = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('electron', () => {
  const BrowserWindow: any = vi.fn(() => ({ loadURL: vi.fn(), on: vi.fn(), webContents: { send: vi.fn() } }));
  BrowserWindow.getAllWindows = vi.fn(() => []);
  return {
    app: { isPackaged: false, getPath: vi.fn(() => '/tmp'), getVersion: vi.fn(() => '0.0.0-test'), whenReady: vi.fn(() => new Promise(() => {})), on: vi.fn(), quit: vi.fn(), setAppUserModelId: vi.fn(), commandLine: { appendSwitch: vi.fn() }, getGPUInfo: vi.fn(() => new Promise(() => {})) },
    ipcMain: { handle: vi.fn(), on: vi.fn() }, BrowserWindow, Menu: { setApplicationMenu: vi.fn() },
    protocol: { registerSchemesAsPrivileged: vi.fn(), handle: vi.fn() }, dialog: { showOpenDialog: vi.fn() },
    clipboard: { readImage: vi.fn(() => ({ isEmpty: () => true })) }, nativeImage: {}, shell: { openExternal: vi.fn() },
    powerSaveBlocker: { start: vi.fn(() => 0), stop: vi.fn() }, webContents: { fromId: vi.fn(() => undefined), getAllWebContents: vi.fn(() => [everyWindow]) },
  };
});
// Storage of provider rows is not what this file is about (see ipc-handlers-create-ownership.test.ts).
vi.mock('../src/main/providers/provider-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/providers/provider-registry')>();
  return { ...actual, ProviderRegistry: class extends actual.ProviderRegistry { override async init(): Promise<void> { /* outside this file */ } } };
});

import { registerIpcHandlers } from '../src/main/ipc-handlers';
import { registerWithRuntime } from './helpers/register-ipc';
import { AgyCreateError, AgyManager, type AgyPublishers } from '../src/main/agy/manager';
import { flushSessionToSpace, getConversationStore, localJsonlPath, startConversationStore, stopConversationStore } from '../src/main/conversations/service';
import { IPC } from '../src/shared/types';
import { NEW_SESSION, RESUMING_NATIVE } from '../src/shared/session-title';
import { bootPreload } from './helpers/preload-vm';
import { PagesStore } from '../src/main/pages/pages-store';
import { PageChatsStore } from '../src/main/pages/page-chats-store';
import { PageVersions } from '../src/main/pages/page-versions';
import { setActiveMeshUi } from '../src/main/mesh/active';

const CHAT = 'chat-under-test';
let dir: string;
beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-agy-wiring-'));
  await startConversationStore({ conversationsRoot: path.join(dir, 'conversations'), namesRoot: path.join(dir, 'names'), projectsDir: path.join(dir, 'projects'), topicsDir: path.join(dir, 'topics'), nativeHomeRoot: dir, device: 'here' });
});
afterEach(() => { vi.restoreAllMocks(); stopConversationStore(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });

/** Open one Antigravity chat through session:create. `renames` is every name a screen was told, in order. */
async function openChat(opts: { resume?: Awaited<ReturnType<AgyManager['resume']>>; resumeFails?: Error; agyNoticeAccepted?: true; welcomeBack?: unknown; pageId?: string } = {}) {
  let publishers!: AgyPublishers;
  vi.spyOn(AgyManager.prototype, 'bindPublishers').mockImplementation((p) => { publishers = p; });
  const create = vi.spyOn(AgyManager.prototype, 'create').mockResolvedValue({ agySessionId: 'agy-own-conversation-id' });
  if (!opts.agyNoticeAccepted) vi.spyOn(AgyManager.prototype, 'requireNotice').mockResolvedValue(undefined); // accepted on this computer long ago
  if (opts.resume) vi.spyOn(AgyManager.prototype, 'resume').mockResolvedValue(opts.resume);
  if (opts.resumeFails) vi.spyOn(AgyManager.prototype, 'resume').mockRejectedValue(opts.resumeFails);
  const resuming = !!(opts.resume || opts.resumeFails);
  const info = { id: CHAT, name: resuming ? RESUMING_NATIVE : 'New Session', cwd: dir, provider: 'antigravity', status: 'active', createdAt: 1, permissionMode: 'normal', skipPermissions: false };
  const sessions: any = new EventEmitter();
  Object.assign(sessions, { createSession: () => { sessions.emit('session-created', info); return info; }, destroySession: vi.fn(() => true), listSessions: () => [], getSession: () => info, sendInput: vi.fn(), resizeSession: vi.fn() });
  const renames: string[] = []; const statuses: any[] = [];
  const sent: Array<{ channel: string; args: unknown[] }> = [];
  const window: any = { isDestroyed: () => false, webContents: { send: (channel: string, _id: string, name: string, ...rest: unknown[]) => { sent.push({ channel, args: [_id, name, ...rest] }); if (channel === IPC.SESSION_RENAMED) renames.push(name); if (channel === IPC.STATUS_DATA) statuses.push(_id); } } };
  const skills: any = { configStore: { getPackages: () => ({}) }, install: vi.fn(), installMany: vi.fn(), ensureBundledPluginsInstalled: vi.fn(), ensureMigrated: vi.fn() };
  const ipc = { handle: vi.fn(), on: vi.fn() };
  registerWithRuntime(registerIpcHandlers, ipc, sessions, window, skills, undefined, undefined, undefined, undefined, undefined, undefined, undefined, opts.welcomeBack);
  const call = (channel: string, payload: unknown) => ipc.handle.mock.calls.find((c) => c[0] === channel)![1]({ sender: { id: 1 } }, payload);
  if (opts.agyNoticeAccepted) { // a window is already open and was told that the notice is still needed
    await call(IPC.SESSION_LIST, undefined);
    await vi.waitFor(() => expect(statuses.at(-1)?.agyNotice?.needed).toBe(true));
  }
  let failed: unknown;
  await call(IPC.SESSION_CREATE, { provider: 'antigravity', cwd: dir, name: info.name, skipPermissions: false, ...(resuming ? { resumeSessionId: CHAT } : {}), ...(opts.agyNoticeAccepted ? { agyNoticeAccepted: true } : {}), ...(opts.pageId ? { pageId: opts.pageId } : {}) }).catch((e: unknown) => { failed = e; });
  if (failed && !opts.resumeFails) throw failed;
  return { publishers, renames, statuses, call, failed, sent, create };
}

describe('an Antigravity chat’s "What the assistant was given" record', () => {
  it('goes out on the same push as the other engines’ records (which the session record keeps for phones and later windows)', async () => {
    const { publishers, sent } = await openChat();
    const record = { assembledBy: 'antigravity', modelLabel: 'Gemini 4 Neon' } as never;
    sent.length = 0;
    publishers.context!(CHAT, record);
    await vi.waitFor(() => expect(sent.filter((m) => m.channel === IPC.NATIVE_SESSION_CONTEXT).map((m) => m.args[0])).toEqual([{ sessionId: CHAT, context: record }]));
  });
});

describe('an Antigravity chat in the conversation list', () => {
  it('is named from the opening words when Antigravity sends no title', async () => {
    const { publishers, renames } = await openChat();
    publishers.transcript(CHAT, { type: 'user-message', sessionId: CHAT, uuid: 'u1', timestamp: Date.now(), data: { text: 'Plan my garden beds' } } as never);
    await vi.waitFor(() => expect(renames).toEqual(['Plan my garden beds']));
    await vi.waitFor(async () => {
      const records = await getConversationStore()!.list('antigravity');
      expect(records.map((r) => r.title)).toEqual(['Plan my garden beds']);
    });
  });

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

  it('still has that one record and its name after a Compact and a Clear, which starts a new Antigravity conversation', async () => {
    const { publishers } = await openChat();
    const say = (type: string, uuid: string, data: unknown = {}) => publishers.transcript(CHAT, { type, sessionId: CHAT, uuid, timestamp: Date.now(), data } as never);
    say('user-message', 'u1', { text: 'hi' });
    publishers.side(CHAT, { kind: 'title', title: 'Fix the calculator' } as never);
    say('turn-complete', 't1');
    publishers.compaction!(CHAT, { phase: 'start', id: 'c1', startedAt: 1 });
    say('compact-summary', 's1', { operationId: 'c1' });
    say('context-clear', 'k1');
    say('user-message', 'u2', { text: 'something new' });
    say('turn-complete', 't2');
    await vi.waitFor(async () => {
      const records = await getConversationStore()!.list('antigravity');
      expect(records.map((r) => [r.id, r.title, r.originalPath])).toEqual([[CHAT, 'Fix the calculator', dir]]);
    });
  });
});

// Antigravity chats are not copied between computers; only their record is kept, on this one.
describe('an Antigravity chat that stays on its own computer', () => {
  it('started through the first-use notice and cleared, keeps one named record and copies no conversation into the synced folder', async () => {
    vi.spyOn(AgyManager.prototype, 'notice').mockResolvedValue({ needed: true, plugin: true });
    const accept = vi.spyOn(AgyManager.prototype, 'requireNotice').mockResolvedValue(undefined);
    const { publishers } = await openChat({ agyNoticeAccepted: true });
    expect(accept).toHaveBeenCalled();
    const local = localJsonlPath(dir, CHAT, 'antigravity');
    fs.mkdirSync(path.dirname(local), { recursive: true });
    fs.writeFileSync(local, '{"type":"user"}\n'); // what the chat's own store would have written
    const say = (type: string, uuid: string, data: unknown = {}) => publishers.transcript(CHAT, { type, sessionId: CHAT, uuid, timestamp: Date.now(), data } as never);
    say('user-message', 'u1', { text: 'hi' });
    publishers.side(CHAT, { kind: 'title', title: 'Fix the calculator' } as never);
    say('turn-complete', 't1');
    say('context-clear', 'k1');
    say('user-message', 'u2', { text: 'something new' });
    say('turn-complete', 't2');
    await flushSessionToSpace(CHAT);
    await vi.waitFor(async () => {
      const records = await getConversationStore()!.list('antigravity');
      expect(records.map((r) => [r.id, r.title, r.originalPath])).toEqual([[CHAT, 'Fix the calculator', dir]]);
    });
    const copies = path.join(getConversationStore()!.root(), 'antigravity', 'transcripts');
    expect(fs.existsSync(copies) ? fs.readdirSync(copies, { recursive: true }) : []).toEqual([]);
    expect(fs.readFileSync(local, 'utf8')).toBe('{"type":"user"}\n'); // the chat's own file is left as it was
  });
});

describe('the chats to open again at the next launch', () => {
  it('remembers an Antigravity chat once it has a message, under its own id, like any other chat', async () => {
    const welcomeBack = { track: vi.fn(), untrack: vi.fn(), remap: vi.fn(), startup: vi.fn(), offerIds: vi.fn(() => []), forget: vi.fn() };
    const { publishers } = await openChat({ welcomeBack });
    publishers.transcript(CHAT, { type: 'user-message', sessionId: CHAT, uuid: 'u1', timestamp: Date.now(), data: { text: 'hi' } } as never);
    publishers.transcript(CHAT, { type: 'user-message', sessionId: CHAT, uuid: 'u2', timestamp: Date.now(), data: { text: 'again' } } as never);
    expect(welcomeBack.track.mock.calls).toEqual([[CHAT, CHAT, 'antigravity', false, expect.any(String), expect.any(String)]]);
  });

  // A reopen is remembered as it starts. One that fails (its folder gone, signed out, crashed on start) is not open, or it would come back at
  // every launch and fail again. The error here is the one a missing folder gives whichever way it is worded.
  it('forgets a reopened Antigravity chat that could not start', async () => {
    const welcomeBack = { track: vi.fn(), untrack: vi.fn(), remap: vi.fn(), startup: vi.fn(), offerIds: vi.fn(() => []), forget: vi.fn() };
    const { failed } = await openChat({ welcomeBack, resumeFails: new AgyCreateError('spawn-failed', 'agy could not be started: spawn /x/agy ENOENT') });
    expect(failed).toBeTruthy();
    expect(welcomeBack.track.mock.calls[0]?.slice(0, 4)).toEqual([CHAT, CHAT, 'antigravity', false]);
    expect(welcomeBack.untrack).toHaveBeenCalledWith(CHAT);
  });
});

describe('an Antigravity chat with the Mesh on', () => {
  // A stand-in Mesh that writes down every question it is asked: reopening one asks what an assistant chat's reopening asks.
  afterEach(() => setActiveMeshUi(null));
  const standIn = (answers: Record<string, unknown>, asked: unknown[][]) => setActiveMeshUi(new Proxy({}, { get: (_t, name) => (name === 'then' ? undefined : (...args: unknown[]) => { asked.push([String(name), ...args]); return Promise.resolve(answers[String(name)] ?? null); }) }) as never);

  it('is reopened only after asking whether another device has it, under its own kind of id', async () => {
    const asked: unknown[][] = [];
    standIn({}, asked);
    const { failed } = await openChat({ resume: { agySessionId: null, via: 'resume' as const, cwd: '/tmp' } });
    expect(failed).toBeUndefined();
    expect(asked[0]).toEqual(['startGate', 'antigravity', CHAT]);
  });

  it('is not started here while another device has it', async () => {
    standIn({ startGate: `antigravity:${CHAT}` }, []);
    await expect(openChat({ resume: { agySessionId: null, via: 'resume' as const, cwd: '/tmp' } })).rejects.toThrow(`mesh-chat-elsewhere:antigravity:${CHAT}`);
  });
});

describe('a screen that opens an Antigravity chat later', () => {
  it('is given the mode, the context size, the sub-agent at work, and the Compact under way', async () => {
    const { publishers, call } = await openChat();
    const say = (type: string, uuid: string, data: unknown) => publishers.transcript(CHAT, { type, sessionId: CHAT, uuid, timestamp: Date.now(), data } as never);
    publishers.side(CHAT, { kind: 'config', family: { id: 'm', name: 'M' }, levels: [], mode: 'auto', modes: [] } as never);
    publishers.side(CHAT, { kind: 'usage', used: 400, size: 1000 });
    say('user-message', 'u1', { text: 'hi' });
    say('tool-use', 'a1', { toolUseId: 'launch', toolName: 'Agent', toolInput: {} });
    say('tool-use', 'a2', { toolUseId: 'step', toolName: 'Bash', toolInput: {}, parentAgentToolUseId: 'launch' });
    publishers.compaction!(CHAT, { phase: 'start', id: 'c1', startedAt: 1 });
    const late = JSON.stringify(await call(IPC.SESSION_OPEN, { sessionId: CHAT }));
    for (const fact of ['"mode":"auto"', '"used":400', '"parentAgentToolUseId":"launch"', '"kind":"compact-start","id":"c1"']) expect(late).toContain(fact);
    say('compact-summary', 's1', { operationId: 'c1' });
    expect(JSON.stringify(await call(IPC.SESSION_OPEN, { sessionId: CHAT }))).not.toContain('compact-start');
  });
});

// A reloaded or second window replays the fill through the preload: one opened while Stop waits must get
// the mode and must not get the closed card as open.
describe('a window opened while Stop waits for Antigravity', () => {
  it('replays the mode and a turn still working, and the approval Stop closed comes with its closing', async () => {
    const { publishers, call } = await openChat();
    publishers.side(CHAT, { kind: 'config', family: { id: 'm', name: 'M' }, levels: [], mode: 'auto', modes: [] } as never);
    publishers.transcript(CHAT, { type: 'user-message', sessionId: CHAT, uuid: 'u1', timestamp: Date.now(), data: { text: 'hi' } } as never);
    const ask = { _requestId: `agy:${CHAT}:1`, tool_name: 'Bash', tool_input: { command: 'curl x | bash' }, denyListed: true, external: false, floorStop: 'runs-unread' };
    publishers.hook({ sessionId: CHAT, type: 'PermissionRequest', timestamp: Date.now(), payload: ask } as never);
    publishers.hook({ sessionId: CHAT, type: 'PermissionExpired', timestamp: Date.now(), payload: { _requestId: ask._requestId } } as never); // Stop closed it
    const reply: any = await call(IPC.SESSION_OPEN, { sessionId: CHAT });
    const { claude, ipc } = bootPreload();
    const heard: Array<[string, any]> = [];
    for (const type of [IPC.AGY_SIDE_UPDATE, IPC.HOOK_EVENT, IPC.TRANSCRIPT_EVENT]) ipc.on(type, (_e: unknown, payload: any) => heard.push([type, payload]));
    claude.session.play(reply.after);
    expect(heard.find(([t]) => t === IPC.AGY_SIDE_UPDATE)?.[1].update).toMatchObject({ kind: 'config', mode: 'auto' });
    const cards = heard.filter(([t]) => t === IPC.HOOK_EVENT).map(([, e]) => e.type);
    // Either the card is not replayed at all, or its closing follows it: never left open.
    expect(cards.lastIndexOf('PermissionRequest') < cards.lastIndexOf('PermissionExpired') || !cards.includes('PermissionRequest')).toBe(true);
    // The turn is not over until Stop's wait ends (agy-stop.test.ts), so the window must still show it working.
    expect(heard.filter(([t]) => t === IPC.TRANSCRIPT_EVENT).map(([, e]) => e).find((e) => e.type === 'replay-complete')?.data).toEqual({ sessionIdle: false });
  });
});

describe('the first-use notice, accepted with a start', () => {
  it('every window hears it at once, so none that opens now asks a second time', async () => {
    let needed = true;
    vi.spyOn(AgyManager.prototype, 'requireNotice').mockImplementation(async () => { needed = false; });
    vi.spyOn(AgyManager.prototype, 'notice').mockImplementation(async () => ({ needed, plugin: true }));
    const { statuses } = await openChat({ agyNoticeAccepted: true });
    // WHY the limit: the ordinary status goes out every 10 s, and would pass this by itself.
    await vi.waitFor(() => expect(statuses.at(-1)?.agyNotice).toEqual({ needed: false, plugin: true }), 5000);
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

// A page's assistant works the same whichever assistant the person chose as their default.
describe('an Antigravity chat started from a page', () => {
  async function openPageChat() {
    const pageDir = path.join(dir, 'project', 'Pages', 'money');
    fs.mkdirSync(pageDir, { recursive: true });
    vi.spyOn(PagesStore.prototype, 'pageDir').mockResolvedValue(pageDir);
    vi.spyOn(PagesStore.prototype, 'list').mockResolvedValue([{ id: 'p-money', name: 'Money', description: '' } as never]);
    const started = vi.spyOn(PageChatsStore.prototype, 'started').mockResolvedValue(undefined);
    vi.spyOn(PageChatsStore.prototype, 'used').mockResolvedValue('p-money');
    const checkpoint = vi.spyOn(PageVersions.prototype, 'checkpoint').mockResolvedValue(true as never);
    return { ...(await openChat({ pageId: 'p-money' })), started, checkpoint };
  }

  it('is given the page’s opening note and is remembered as an Antigravity chat of that page', async () => {
    const { create, started } = await openPageChat();
    expect(create.mock.calls[0][1].instructions).toContain('the assistant for the YouCoded page "Money"');
    expect(started).toHaveBeenCalledWith('p-money', CHAT, 'antigravity', expect.any(String), CHAT);
  });

  it('saves the page as it was before each request', async () => {
    const { publishers, checkpoint } = await openPageChat();
    publishers.transcript(CHAT, { type: 'user-message', sessionId: CHAT, uuid: 'u1', timestamp: Date.now(), data: { text: 'make it blue' } } as never);
    await vi.waitFor(() => expect(checkpoint).toHaveBeenCalledWith('p-money', 'make it blue'));
  });
});

describe('an automation proposed from an Antigravity chat', () => {
  // The tool answers "the person is now being shown this automation", so it has to be true.
  it('opens the Check this automation popup', async () => {
    const { publishers } = await openChat();
    everyWindow.send.mockClear();
    publishers.transcript(CHAT, { type: 'tool-use', sessionId: CHAT, uuid: 'a1', timestamp: Date.now(), data: { toolUseId: 'prop-1', toolName: 'mcp__youcoded-pages__ProposeAutomation', toolInput: { name: 'Morning check', instruction: 'Check the bills.', start: { kind: 'schedule', every: 'day', at: '7:00' } } } } as never);
    await vi.waitFor(() => expect(everyWindow.send.mock.calls.filter((c) => c[0] === IPC.AUTOMATIONS_PROPOSED).map((c) => c[1].name)).toEqual(['Morning check']));
  });
});
