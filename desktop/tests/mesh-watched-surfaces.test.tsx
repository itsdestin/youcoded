// @vitest-environment jsdom
// A chat another device runs must never read, or act on, THIS device's files, folders, git, terminal or browser (watching deck W-13: full parity; the "no quiet wrong answers" bar).
// Showing a DIFFERENT local file that happens to share the path is the worst case, so this test gives every local read a spy that fails the test, watches a chat, and opens each surface.
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { ArtifactProvider, createArtifactStore } from '../src/renderer/state/ArtifactContext';
import { initialArtifactState } from '../src/renderer/state/artifact-tracker';
import { applyWatchState, isWatchedChat, resetWatchStates, watchedNoticeText } from '../src/renderer/state/watch-state';
import { SessionDrawer } from '../src/renderer/components/SessionDrawer';
import { SessionTerminal } from '../src/renderer/components/SessionTerminal';
import TerminalToolbar from '../src/renderer/components/TerminalToolbar';
import { ExpiredApprovalActions } from '../src/renderer/components/ExpiredApprovalActions';
import { ArtifactThumbnail } from '../src/renderer/components/ArtifactThumbnail';
import { openFilepath } from '../src/renderer/hooks/useOpenFilepath';
import { createArtifactToolUseTracker } from '../src/renderer/state/artifact-tool-use-tracker';
import { sendClaudeCommand } from '../src/renderer/state/claude-control';
import { notFromRemote } from '../src/shared/watch-limits';

const chatTools = vi.hoisted(() => ({ calls: new Map<string, unknown>() }));
vi.mock('../src/renderer/state/chat-context', async (real) => ({ ...(await real<object>()), useChatState: () => ({ toolCalls: chatTools.calls }) }));

const W = 'watched-1'; const LOCAL = 'local-1';
/** Every way this window can read a file, a folder, git or a terminal, or type into one. Any call fails the test. */
const reads: string[] = [];
function spyApi() {
  const trap = (name: string) => (..._a: unknown[]) => { reads.push(name); return Promise.resolve({ ok: false }); };
  const group = (g: string, names: string[]) => Object.fromEntries(names.map((n) => [n, trap(`${g}.${n}`)]));
  return {
    artifacts: group('artifacts', ['listSession', 'resolvePath', 'readBinary', 'read', 'get', 'appendVersion', 'listProject', 'listAllFiles', 'save', 'open']),
    fs: group('fs', ['readHead']), git: group('git', ['fileStatus', 'fileReview', 'commitFileDiff', 'stage', 'unstage', 'commit', 'discard', 'watch', 'unwatch']),
    terminal: group('terminal', ['getScreenText']), browser: group('browser', ['state', 'info', 'watch', 'open', 'input']),
    office: group('office', ['status', 'open', 'create']),
    session: { sendInput: (..._a: unknown[]) => { reads.push('session.sendInput'); return true; } },
    mesh: { watchCall: vi.fn(async () => ({ ok: true, result: { status: 'done' } })), state: async () => ({ on: true, inSet: true, devices: [{ id: 'hostdev', name: 'Desktop' }] }) },
    on: {},
  };
}
const watch = (id = W) => applyWatchState({ sessionId: id, hostDevice: 'hostdev', version: 'v1', state: 'live' });

beforeEach(() => { reads.length = 0; resetWatchStates(); (window as any).claude = spyApi(); });
afterEach(() => { cleanup(); resetWatchStates(); });

describe('the one question', () => {
  it('a chat is watched exactly while its window shows another device\'s state for it', () => {
    expect(isWatchedChat(W)).toBe(false); expect(isWatchedChat(null)).toBe(false);
    watch(); expect(isWatchedChat(W)).toBe(true); expect(isWatchedChat(LOCAL)).toBe(false);
    applyWatchState({ sessionId: W, hostDevice: 'hostdev', version: 'v1', state: 'closed' }); expect(isWatchedChat(W)).toBe(false);
  });
  it('the sentence names the device when it is known', () => {
    expect(watchedNoticeText('Desktop')).toBe('This lives on Desktop.');
    expect(watchedNoticeText()).toContain('another device');
  });
});

describe('surfaces of a watched chat read nothing of this device', () => {
  it('the files panel (file viewer, file list, git review, Office) shows the notice and reads nothing', async () => {
    watch();
    const store = createArtifactStore({ ...initialArtifactState, drawerOpenBySession: { [W]: true, [LOCAL]: true } });
    render(<ArtifactProvider store={store}><SessionDrawer sessionId={W} cwd="/home/someone/project" projectRoot="/home/someone/project" projectId="p" projectName="project" /></ArtifactProvider>);
    expect(await screen.findByText('This lives on Desktop.')).toBeInTheDocument();
    expect(reads).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Close drawer' }));
    expect(store.getState().drawerOpenBySession[W]).toBe(false);
  });
  it('a click on a file in the chat opens the panel (with the notice) and reads nothing at that path', async () => {
    watch();
    const dispatched: unknown[] = [];
    await openFilepath({ state: { ...initialArtifactState }, dispatch: (a: unknown) => dispatched.push(a) } as never, W, '/home/someone/project/notes.md');
    expect(dispatched).toEqual([{ type: 'DRAWER_OPENED', sessionId: W }]);
    // the one question asked: whether this computer holds a copy of an attached file by that name (no folder, so nothing at the path is looked at)
    expect(reads).toEqual(['artifacts.resolvePath']);
  });
  it('the terminal view shows the notice instead of a terminal, and the toolbar keys are switched off', () => {
    watch();
    render(<SessionTerminal sessionId={W} provider="claude" visible />);
    expect(screen.getByText(/This lives on/)).toBeInTheDocument();
    cleanup();
    render(<TerminalToolbar sessionId={W} />);
    for (const k of ['Ctrl', 'Esc', 'Tab', 'Enter', 'Space', 'Left', 'Right']) expect(screen.getByRole('button', { name: k })).toBeDisabled();
    expect(screen.getByText(notFromRemote('').trim(), { exact: false })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Esc' }));
    expect(reads).toEqual([]);
  });
  it('the kept card reads no terminal, types nothing, and still lets the person dismiss it', () => {
    watch();
    const onDismiss = vi.fn();
    render(<ExpiredApprovalActions words={{ icon: 'file', title: 'Run a command' }} sessionId={W} toolName="Bash" input={{ command: 'ls' }} onDismiss={onDismiss} />);
    // nothing to press but the way out: the answer belongs to the device running the chat
    expect(screen.getAllByRole('button')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Close this card' }));
    expect(onDismiss).toHaveBeenCalled();
    expect(reads).toEqual([]);
  });
  it('a file preview tile draws the plain file-type tile and reads no bytes', async () => {
    render(<ArtifactThumbnail artifact={{ id: 'a', kind: 'external', path: 'pic.png', absolutePath: '/home/someone/pic.png' } as never} projectPath="" skipRead />);
    await act(async () => { await Promise.resolve(); });
    expect(reads).toEqual([]);
  });
  it('the tool-call tracker records nothing (no sidecar write, no list read) for a watched chat, and still does for a local one', async () => {
    watch();
    const appended: string[] = []; const listed: string[] = [];
    const tracker = createArtifactToolUseTracker({
      getSessions: () => [{ id: W, cwd: '/p' }, { id: LOCAL, cwd: '/p' }], getSessionArtifacts: () => [],
      appendVersion: async (_r, id) => { appended.push(id); }, listSession: async (id) => { listed.push(id); return undefined; }, onSessionArtifacts: () => undefined,
      refreshDelayMs: 0, isWatched: isWatchedChat,
    });
    const ev = (sessionId: string) => ({ type: 'tool-use', sessionId, data: { toolName: 'Write', toolUseId: `t-${sessionId}`, toolInput: { file_path: '/p/a.md' } } }) as never;
    const done = (sessionId: string) => ({ type: 'tool-result', sessionId, data: { toolUseId: `t-${sessionId}` } }) as never;
    for (const id of [W, LOCAL]) { tracker.handle(ev(id)); tracker.handle(done(id)); }
    // the local chat's record and list read are awaited (the positive half); the watched chat's absence is then judged
    await vi.waitFor(() => { expect(appended).toEqual([LOCAL]); expect(listed).toEqual([LOCAL]); });
    tracker.dispose();
  });
});

describe('controls that would type into a terminal this device does not have', () => {
  it('/fast and /effort go to the running device as the closed mode:set call, never as keystrokes', async () => {
    watch();
    sendClaudeCommand(W, '/fast on\r'); sendClaudeCommand(W, '/effort High\r'); sendClaudeCommand(W, '/fast off\r');
    await act(async () => { await Promise.resolve(); });
    expect((window as any).claude.mesh.watchCall.mock.calls).toEqual([
      [W, 'mode:set', { setting: 'fast', value: 'on' }], [W, 'mode:set', { setting: 'effort', value: 'high' }], [W, 'mode:set', { setting: 'fast', value: 'off' }],
    ]);
    expect(reads).toEqual([]);
  });
  it('any other raw text for a watched chat is refused, never typed into nothing', () => {
    watch();
    sendClaudeCommand(W, '/config\r');
    expect(reads).toEqual([]);
    expect((window as any).claude.mesh.watchCall).not.toHaveBeenCalled();
  });
});

describe('a chat this device runs itself is unchanged', () => {
  it('the files panel is the ordinary one', async () => {
    const store = createArtifactStore({ ...initialArtifactState, drawerOpenBySession: { [LOCAL]: true } });
    render(<ArtifactProvider store={store}><SessionDrawer sessionId={LOCAL} cwd="/p" projectRoot="/p" projectId="p" projectName="p" /></ArtifactProvider>);
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByText(/This lives on/)).toBeNull();
    expect(reads).toContain('artifacts.listSession');
  });
});

describe('a watched chat whose project is synced here', () => {
  it('the files panel is this device\'s copy, and the files the chat wrote are recorded in it', async () => {
    watch();
    applyWatchState({ sessionId: W, hostDevice: 'hostdev', version: 'v1', state: 'live', chatId: 'claude:abc' } as never);
    const appended: Array<[string, string, string]> = [];
    (window as any).claude.mesh.watchedFiles = async ({ paths }: { paths: string[] }) => ({ ok: true, folder: '/here/project', files: paths.map((path) => ({ path, here: path.replace('/there/project', '/here/project') })) });
    (window as any).claude.artifacts.listProjectsIndex = async () => ({ ok: true, projects: [{ id: 'p', name: 'project', path: '/here/project' }] });
    (window as any).claude.artifacts.appendVersion = async (root: string, id: string, args: { path: string; absolutePath: string | null }) => { appended.push([root, id, args.path]); return { ok: true }; };
    chatTools.calls = new Map([['t1', { toolUseId: 't1', toolName: 'Write', input: { file_path: '/there/project/notes.md' }, status: 'complete' }]]);
    const store = createArtifactStore({ ...initialArtifactState, drawerOpenBySession: { [W]: true } });
    render(<ArtifactProvider store={store}><SessionDrawer sessionId={W} cwd="/there/project" projectRoot="" projectId="" projectName="project" /></ArtifactProvider>);
    await waitFor(() => expect(appended).toEqual([['/here/project', W, 'notes.md']]));
    expect(screen.queryByText(/This lives on/)).toBeNull();
    expect(reads).toContain('artifacts.listSession');
  });
});
