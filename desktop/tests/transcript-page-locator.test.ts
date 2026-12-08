import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Electron mock: identical to ipc-handlers.test.ts (registerIpcHandlers
// transitively imports main.ts, which touches Electron at module scope).
vi.mock('electron', () => {
  const BrowserWindowMock: any = vi.fn(() => ({ loadURL: vi.fn(), on: vi.fn(), webContents: { send: vi.fn() } }));
  BrowserWindowMock.getAllWindows = vi.fn(() => []);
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
  };
});

import { registerIpcHandlers } from '../src/main/ipc-handlers';
import { registerWithRuntime } from './helpers/register-ipc';
import { WindowRegistry } from '../src/main/window-registry';
import { TranscriptWatcher } from '../src/main/transcript-watcher';
import { NativeSessionHost } from '../src/main/harness/native-session-host';
import { shouldReconcileNativePage, snapshotResumeBoundary } from '../src/main/transcript-page-source';

/**
 * Scroll-back on a just-resumed conversation.
 *
 * The FIRST page request carries a fallback locator (claudeSessionId +
 * projectSlug) because a just-resumed CC session is not watched yet — the
 * watcher starts when CC's SessionStart hook reports the transcript path, a
 * second or two later. Every SUBSEQUENT request (the scroll-up sentinel in
 * ChatView, the buddy floater) carries only a cursor. Until this suite, main
 * answered those with `{events: [], cursor: null, hasMore: false}` — byte-for-byte
 * the answer for "you have reached the beginning of the conversation" — and the
 * reducer permanently dropped the cursor and the sentinel. Destin, 2026-09-07:
 * "the first handful of messages load fine, but then nothing before those loads."
 */

function turnLines(i: number): string {
  const user = JSON.stringify({
    type: 'user', uuid: `u-${i}`, promptId: `p-${i}`, isMeta: false,
    timestamp: new Date(1_700_000_000_000 + i).toISOString(),
    message: { role: 'user', content: `prompt ${i}` },
  });
  const asst = JSON.stringify({
    type: 'assistant', uuid: `a-${i}`,
    timestamp: new Date(1_700_000_000_001 + i).toISOString(),
    message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: `reply ${i}` }] },
  });
  return user + '\n' + asst + '\n';
}

const CC_ID = 'ccsession-1';
const SLUG = '-home-destin-project';

describe('history page interruption boundary', () => {
  it('reconciles native history only when the host confirms the session is idle', () => {
    expect(shouldReconcileNativePage({ nativeIdle: true, olderPage: false })).toBe(true);
    expect(shouldReconcileNativePage({ nativeIdle: false, olderPage: false })).toBe(false);
  });

  it('reconciles idle older pages, but never guesses that a busy page is stale', () => {
    expect(shouldReconcileNativePage({ nativeIdle: true, olderPage: true })).toBe(true);
    expect(shouldReconcileNativePage({ nativeIdle: false, olderPage: true })).toBe(false);
  });
});

describe('transcript:page locator memory', () => {
  let tmpHome: string;
  let homedirSpy: ReturnType<typeof vi.spyOn>;
  let mockIpcMain: { handle: ReturnType<typeof vi.fn>; on: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-page-locator-'));
    homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
    mockIpcMain = { handle: vi.fn(), on: vi.fn() };
  });

  afterEach(() => {
    homedirSpy.mockRestore();
    try { fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }); } catch { /* best-effort */ }
  });

  function writeTranscript(turns: number, slug = SLUG, ccId = CC_ID): void {
    const dir = path.join(tmpHome, '.claude', 'projects', slug);
    fs.mkdirSync(dir, { recursive: true });
    let body = '';
    for (let i = 0; i < turns; i++) body += turnLines(i);
    fs.writeFileSync(path.join(dir, `${ccId}.jsonl`), body);
  }

  function pageHandler(windowRegistry?: WindowRegistry, sessionManagerOverride?: any, remoteServer?: any) {
    const mockSessionManager: any = {
      createSession: vi.fn(), destroySession: vi.fn(), listSessions: vi.fn(() => []),
      getSession: vi.fn(() => undefined),
      sendInput: vi.fn(), resizeSession: vi.fn(), on: vi.fn(),
    };
    const mockWindow: any = { webContents: { send: vi.fn() }, isDestroyed: () => false };
    const mockSkillProvider: any = {
      configStore: { getPackages: vi.fn(() => ({})) },
      install: vi.fn(), installMany: vi.fn(),
      ensureBundledPluginsInstalled: vi.fn(), ensureMigrated: vi.fn(),
    };
    const mockCommandProvider: any = { list: vi.fn(() => []), refresh: vi.fn() };
    registerWithRuntime(registerIpcHandlers, 
      mockIpcMain as any, sessionManagerOverride ?? mockSessionManager, mockWindow, mockSkillProvider, mockCommandProvider,
      undefined, undefined, remoteServer, windowRegistry,
    );
    const call = [...(mockIpcMain.handle as any).mock.calls].reverse().find((c: any) => c[0] === 'transcript:page');
    return call[1] as (evt: any, req: any) => Promise<any>;
  }

  const evt = { sender: { id: 1 } };

  it('a native transcript that cannot be read is unresolved (retry), never an empty beginning', async () => {
    const history = vi.spyOn(NativeSessionHost.prototype, 'getHistoryPageAsync')
      .mockRejectedValue(Object.assign(new Error('EBUSY'), { code: 'EBUSY' }));
    try {
      const page = await pageHandler()(evt, { sessionId: 'native-1', beforeCursor: null });
      expect(page).toMatchObject({ events: [], hasMore: false, unresolved: true });
    } finally { history.mockRestore(); }
  });

  it('does not interrupt a native turn that starts while history is being read', async () => {
    const history = vi.spyOn(NativeSessionHost.prototype, 'getHistoryPageAsync').mockResolvedValue({
      events: [{ type: 'tool-use', sessionId: 'native-1', uuid: 'u1', timestamp: 1,
        data: { toolUseId: 't1', toolName: 'Bash', toolInput: {} } }],
      nextIndex: null, hasMore: false,
    });
    const live = vi.spyOn(NativeSessionHost.prototype, 'isLive').mockReturnValue(true);
    const idle = vi.spyOn(NativeSessionHost.prototype, 'isIdle')
      .mockReturnValueOnce(true).mockReturnValueOnce(false);
    try {
      const page = await pageHandler()(evt, { sessionId: 'native-1', beforeCursor: null });
      expect(page.reconcileInterrupted).toBe(false);
      expect(idle).toHaveBeenCalledTimes(2);
    } finally {
      history.mockRestore();
      live.mockRestore();
      idle.mockRestore();
    }
  });

  it('snapshots the transcript size before a Claude Code resume can append', () => {
    writeTranscript(2);
    const boundary = snapshotResumeBoundary('/home/destin/project', CC_ID);
    expect(boundary?.offset).toBeGreaterThan(0);
    writeTranscript(3);
    expect(boundary?.offset).toBeLessThan(fs.statSync(boundary!.jsonlPath).size);
    expect(snapshotResumeBoundary('/home/destin/project', '../bad')).toBeNull();
  });

  it('bounds a just-resumed Claude Code fallback page before new transcript writes', async () => {
    writeTranscript(2);
    const file = path.join(tmpHome, '.claude', 'projects', SLUG, `${CC_ID}.jsonl`);
    fs.appendFileSync(file, JSON.stringify({ type: 'assistant', uuid: 'old-tool-line',
      timestamp: new Date(1_700_000_000_003).toISOString(),
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'old-tool', name: 'Bash', input: {} }] },
    }) + '\n');
    const manager: any = {
      createSession: vi.fn(() => ({ id: 'desktop-1', provider: 'claude', cwd: '/home/destin/project', status: 'active' })),
      destroySession: vi.fn(), listSessions: vi.fn(() => []), getSession: vi.fn(),
      sendInput: vi.fn(), resizeSession: vi.fn(), on: vi.fn(),
    };
    const registry = new WindowRegistry();
    const handler = pageHandler(registry, manager);
    const create = [...(mockIpcMain.handle as any).mock.calls].reverse().find((c: any) => c[0] === 'session:create')[1];
    await create(evt, { provider: 'claude', cwd: '/home/destin/project', resumeSessionId: CC_ID, name: 'Resuming' });
    const oldEnd = fs.statSync(file).size;
    fs.appendFileSync(file, turnLines(2)); // a live turn appended after the resume began
    const page = await handler(evt, {
      sessionId: 'desktop-1', beforeCursor: null, claudeSessionId: CC_ID, projectSlug: SLUG,
    });
    expect(page.reconcileInterruptedToolIds).toEqual(['old-tool']);
    expect(page.events.some((e: any) => e.data?.text === 'prompt 2')).toBe(true);
    // A screen that opens (a re-dock, a phone) reads to the end of the file: `toEnd`, which session:open always sets.
    const redocked = await handler(evt, { sessionId: 'desktop-1', beforeCursor: null, toEnd: true });
    expect(redocked.reconcileInterruptedToolIds).toEqual(['old-tool']);
    expect(redocked.events.some((e: any) => e.data?.text === 'prompt 2')).toBe(true);
    // An older page wholly before the restart is historical even after the
    // newest page has been redocked and a new turn has started.
    const older = await handler(evt, { sessionId: 'desktop-1',
      beforeCursor: { path: file, offset: oldEnd, sizeAtRead: fs.statSync(file).size } });
    expect(older.reconcileInterrupted).toBe(true);
  });

  it('a chat started by the app itself (a move) answers its first page with the whole history before Claude Code reports any path', async () => {
    writeTranscript(3);
    const manager: any = {
      createSession: vi.fn(() => ({ id: 'desktop-moved', provider: 'claude', cwd: '/home/destin/project', status: 'active' })),
      destroySession: vi.fn(), listSessions: vi.fn(() => []), getSession: vi.fn(),
      sendInput: vi.fn(), resizeSession: vi.fn(), on: vi.fn(),
    };
    const handler = pageHandler(new WindowRegistry(), manager);
    const create = [...(mockIpcMain.handle as any).mock.calls].reverse().find((c: any) => c[0] === 'session:create')[1];
    await create(evt, { provider: 'claude', cwd: '/home/destin/project', resumeSessionId: CC_ID, name: 'Moved here' });
    // no locator in the ask (nobody on a screen started this session) and no watcher yet: still found, never "Start a conversation"
    const page = await handler(evt, { sessionId: 'desktop-moved', beforeCursor: null, toEnd: true });
    expect(page.unresolved).toBeUndefined();
    expect(page.events.some((e: any) => e.data?.text === 'prompt 2')).toBe(true);
    expect(page.events.some((e: any) => e.data?.text === 'prompt 0')).toBe(true);
  });

  // A7/C3 (2026-10-22 audit): a conversation that is only being VIEWED (no watcher, no process we
  // spawned) cannot have background work still running — the page says so, and the renderer reads
  // the page's unreported "running" work as stopped. A just-resumed session is NOT that case: its new
  // process is live (it has a resume boundary), so the page must not claim otherwise.
  it('a page for a conversation with no attached process says its background work cannot be running', async () => {
    writeTranscript(2);
    const page = await pageHandler()(evt, { sessionId: 'viewing-only', beforeCursor: null, claudeSessionId: CC_ID, projectSlug: SLUG });
    expect(page.reconcileBackground).toBe(true);
  });

  it('a page for a just-resumed session (a live process we spawned) does not', async () => {
    writeTranscript(2);
    const manager: any = {
      createSession: vi.fn(() => ({ id: 'desktop-3', provider: 'claude', cwd: '/home/destin/project', status: 'active' })),
      destroySession: vi.fn(), listSessions: vi.fn(() => []), getSession: vi.fn(),
      sendInput: vi.fn(), resizeSession: vi.fn(), on: vi.fn(),
    };
    const handler = pageHandler(new WindowRegistry(), manager);
    const create = [...(mockIpcMain.handle as any).mock.calls].reverse().find((c: any) => c[0] === 'session:create')[1];
    await create(evt, { provider: 'claude', cwd: '/home/destin/project', resumeSessionId: CC_ID, name: 'Resuming' });
    const page = await handler(evt, { sessionId: 'desktop-3', beforeCursor: null, claudeSessionId: CC_ID, projectSlug: SLUG });
    expect(page.reconcileBackground).toBeFalsy();
  });

  it('a page for a live Claude Code session whose watcher is not attached yet does not', async () => {
    // A running process of ours, but no watcher and no resume boundary (not a resume, or the
    // pre-spawn snapshot failed): its background work may still be running, so nothing is settled.
    writeTranscript(2);
    const manager: any = {
      createSession: vi.fn(), destroySession: vi.fn(), listSessions: vi.fn(() => []),
      getSession: vi.fn(() => ({ id: 'desktop-4', provider: 'claude', cwd: '/home/destin/project', status: 'active' })),
      sendInput: vi.fn(), resizeSession: vi.fn(), on: vi.fn(),
    };
    const page = await pageHandler(new WindowRegistry(), manager)(evt, { sessionId: 'desktop-4', beforeCursor: null, claudeSessionId: CC_ID, projectSlug: SLUG });
    expect(page.reconcileBackground).toBeFalsy();
  });

  // The phone's session:create runs the desktop's own create path (the session:create table entry), so a
  // Claude Code resume started from a phone takes the same pre-spawn snapshot.
  it('a Claude Code resume started from a phone is bounded the same way', async () => {
    writeTranscript(2);
    const file = path.join(tmpHome, '.claude', 'projects', SLUG, `${CC_ID}.jsonl`);
    fs.appendFileSync(file, JSON.stringify({ type: 'assistant', uuid: 'old-tool-line',
      timestamp: new Date(1_700_000_000_003).toISOString(),
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'old-tool', name: 'Bash', input: {} }] },
    }) + '\n');
    const manager: any = {
      createSession: vi.fn(() => ({ id: 'desktop-2', provider: 'claude', cwd: '/home/destin/project', status: 'active' })),
      destroySession: vi.fn(), listSessions: vi.fn(() => []), getSession: vi.fn(),
      sendInput: vi.fn(), resizeSession: vi.fn(), on: vi.fn(),
    };
    const remote = {
      broadcast: vi.fn(), setSessionMetaWiring: vi.fn(),
      setLastTopic: vi.fn(), getClientCount: vi.fn(() => 0), broadcastStatusData: vi.fn(), onStatusChange: vi.fn(() => () => {}),
    };
    const handler = pageHandler(new WindowRegistry(), manager, remote);
    // The phone's session:create is the table entry a window reaches too (main/ipc/session.ts).
    const { findChannel } = await import('../src/main/ipc/channel-table');
    await findChannel('session:create')!.handler({ provider: 'claude', cwd: '/home/destin/project', resumeSessionId: CC_ID, name: 'Resuming' }, { door: 'remote', runtime: null, broadcast: () => {} } as any);
    fs.appendFileSync(file, turnLines(2)); // a live turn appended after the resume began
    const page = await handler(evt, {
      sessionId: 'desktop-2', beforeCursor: null, claudeSessionId: CC_ID, projectSlug: SLUG,
    });
    expect(page.reconcileInterruptedToolIds).toEqual(['old-tool']);
  });

  it('a scroll-up request resolves the file the first page already located', async () => {
    writeTranscript(40);
    const handler = pageHandler();

    const first = await handler(evt, {
      sessionId: 'desktop-1', beforeCursor: null, claudeSessionId: CC_ID, projectSlug: SLUG,
    });
    expect(first.hasMore).toBe(true);
    expect(first.cursor).not.toBeNull();
    // Locator fallback reads to EOF, so it cannot distinguish pre-crash work
    // from a newly running tool; do not claim that it has been interrupted.
    expect(first.reconcileInterruptedToolIds).toBeUndefined();

    // The sentinel's request. ChatView has no locator to send — only the cursor.
    const older = await handler(evt, { sessionId: 'desktop-1', beforeCursor: first.cursor });
    expect(older.events.length).toBeGreaterThan(0);
  });

  it('does not mistake a late watcher cutoff for the pre-resume boundary', async () => {
    writeTranscript(3);
    const file = path.join(tmpHome, '.claude', 'projects', SLUG, `${CC_ID}.jsonl`);
    const spy = vi.spyOn(TranscriptWatcher.prototype, 'pageSourceFor').mockReturnValue({
      jsonlPath: file, subagentsDir: path.join(path.dirname(file), CC_ID, 'subagents'),
      startOffset: fs.statSync(file).size, cwd: tmpHome,
    });
    try {
      const handler = pageHandler();
      const first = await handler(evt, { sessionId: 'desktop-1', beforeCursor: null });
      expect(first.reconcileInterruptedToolIds).toBeUndefined();

      const opened = await handler(evt, { sessionId: 'desktop-1', beforeCursor: null, toEnd: true });
      expect(opened.reconcileInterruptedToolIds).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  it('reports that it could not locate the transcript, rather than "no more history"', async () => {
    const handler = pageHandler();
    const page = await handler(evt, { sessionId: 'never-seen', beforeCursor: null });
    expect(page.events).toEqual([]);
    expect(page.hasMore).toBe(false);
    expect(page.unresolved).toBe(true);
  });

  it('reaching the real beginning of a conversation is NOT reported as unresolved', async () => {
    writeTranscript(3);
    const handler = pageHandler();
    const page = await handler(evt, {
      sessionId: 'desktop-1', beforeCursor: null, claudeSessionId: CC_ID, projectSlug: SLUG,
    });
    expect(page.events.length).toBeGreaterThan(0);
    expect(page.hasMore).toBe(false);
    expect(page.unresolved).toBeFalsy();
  });

  it('never remembers a traversal-shaped locator', async () => {
    writeTranscript(40);
    const handler = pageHandler();

    const bad = await handler(evt, {
      sessionId: 'desktop-1', beforeCursor: null,
      claudeSessionId: '../../../../etc/passwd', projectSlug: SLUG,
    });
    expect(bad.events).toEqual([]);
    expect(bad.unresolved).toBe(true);

    // …and nothing was stashed under that session id for a later request to use.
    const older = await handler(evt, {
      sessionId: 'desktop-1', beforeCursor: { path: 'x', offset: 10, sizeAtRead: 10 },
    });
    expect(older.unresolved).toBe(true);
  });

  it('forgets a remembered locator when its session is destroyed', async () => {
    writeTranscript(40);
    const handler = pageHandler();
    await handler(evt, {
      sessionId: 'desktop-1', beforeCursor: null, claudeSessionId: CC_ID, projectSlug: SLUG,
    });

    const destroy = (mockIpcMain.handle as any).mock.calls.find((c: any) => c[0] === 'session:destroy')[1];
    await destroy(evt, { sessionId: 'desktop-1' }); // one object on the wire (one-core R2)

    const older = await handler(evt, { sessionId: 'desktop-1', beforeCursor: null });
    expect(older.unresolved).toBe(true);
  });
});
