// @vitest-environment jsdom
// The files panel of a chat another device runs, with the REAL record and list handlers over real folders: what this person sees listed. (Two computers: the panel said "Session files (0)" though the file was recorded.)
import '@testing-library/jest-dom/vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ArtifactProvider, createArtifactStore } from '../src/renderer/state/ArtifactContext';
import { initialArtifactState } from '../src/renderer/state/artifact-tracker';
import { applyWatchState, resetWatchStates } from '../src/renderer/state/watch-state';
import { SessionDrawer } from '../src/renderer/components/SessionDrawer';
import { artifactsChannels } from '../src/main/ipc/artifacts';
import { bindSessionOps } from '../src/main/ipc/session';
import { docCommentsChannels } from '../src/main/ipc/doc-comments';
import { bindRemoteChats } from '../src/main/mesh-remote-chats';
import { setActiveMeshUi } from '../src/main/mesh/active';
import { markMissing, placeInCopy } from '../src/main/mesh/files/chat-copy';
import { IPC } from '../src/shared/backend-contract';

const chat = vi.hoisted(() => ({ calls: new Map<string, unknown>() }));
vi.mock('../src/renderer/state/chat-context', async (real) => ({ ...(await real<object>()), useChatState: () => ({ toolCalls: chat.calls }) }));

const CONVERSATION = '387b6566-f25f-4ef7-bbd7-1d275d0aba5a';
/** The tab's id is the running device's session id: its own for Claude Code, the conversation's for the other two. */
const KINDS = [['claude-code', 'app-desktop-9'], ['native', CONVERSATION], ['antigravity', CONVERSATION]] as const;
const THEIRS = '/home/them/YouCoded/Projects/notes';
const dirs: string[] = [];
let here = '';

const ctx = { door: 'desktop', desktop: { sendToWindows: () => undefined, sessionRoots: () => [] }, runtime: { sessionState: { sessionIdMap: new Map() } } } as never;
const serve = (name: string, payload: unknown) => (artifactsChannels.find((c) => c.name === name) as { handler: (p: unknown, c: never) => unknown }).handler(payload, ctx);

function world(kind: string, tab: string) {
  here = fs.mkdtempSync(path.join(os.tmpdir(), 'watched-copy-')); dirs.push(here);
  const chatId = `${kind}:${CONVERSATION}`;
  const answer = async (paths: string[]) => ({ ok: true as const, folder: here, files: await markMissing(await placeInCopy(here, THEIRS, paths)) });
  bindRemoteChats({ owns: (id: string) => id === tab, versionOf: () => 'v1' } as never);
  setActiveMeshUi({ chatOfVersion: () => chatId, watchedFiles: (_c: string, paths: string[]) => answer(paths) } as never);
  (window as any).claude = {
    artifacts: {
      appendVersion: (projectRoot: string, sessionId: string, args: unknown) => serve(IPC.ARTIFACTS_APPEND_VERSION, { projectRoot, sessionId, args }),
      listSession: (sessionId: string, projectRoot: string) => serve(IPC.ARTIFACTS_LIST_SESSION, { sessionId, projectRoot }),
      listProjectsIndex: () => serve(IPC.ARTIFACTS_LIST_PROJECTS_INDEX, undefined),
      checkExistence: async () => ({ ok: true, exists: {} }), onChanged: () => () => {}, watchProject: async () => ({ ok: true }), unwatchProject: async () => ({ ok: true }),
    },
    mesh: { watchedFiles: ({ paths }: { paths: string[] }) => answer(paths), watchCall: vi.fn(async () => ({ ok: false, reason: 'not-allowed' })), state: async () => ({ on: true, inSet: true, devices: [] }) },
    on: {},
  };
  applyWatchState({ sessionId: tab, hostDevice: 'h', version: 'v1', state: 'live', chatId } as never);
  return { chatId };
}
/** A file the chat wrote over there, already synced here unless `arrives` is false. */
function made(name: string, arrives = true) {
  if (arrives) fs.writeFileSync(path.join(here, name), 'proj notes\n');
  return { toolUseId: `t-${name}`, toolName: 'Write', input: { file_path: `${THEIRS}/${name}` }, status: 'complete' };
}
const calls = (...list: Array<{ toolUseId: string }>) => { chat.calls = new Map(list.map((c) => [c.toolUseId, c])); };
function panel(tab: string) {
  const store = createArtifactStore({ ...initialArtifactState, drawerOpenBySession: { [tab]: true } });
  // (the stand-in chat is not reactive: a changed prop makes the panel draw again, as a new chat line would)
  let n = 0;
  const draw = () => <ArtifactProvider store={store}><SessionDrawer sessionId={tab} cwd={THEIRS} projectRoot="" projectId="" projectName={`notes ${n++}`} /></ArtifactProvider>;
  const view = render(draw());
  return { redraw: () => view.rerender(draw()) };
}
const shown = (name: string) => screen.findByText(name, undefined, { timeout: 8000 });

beforeEach(() => {
  resetWatchStates(); chat.calls = new Map();
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => { cleanup(); resetWatchStates(); bindRemoteChats(null); setActiveMeshUi(null); for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

describe.each(KINDS)('the files panel of a watched %s chat', (kind, tab) => {
  it('lists the files the chat wrote, its helpers\' files too, and one made while the panel is open', async () => {
    world(kind, tab);
    const helper = made('from-helper.md');
    const task = { toolUseId: 'task', toolName: 'Task', input: {}, status: 'complete', subagentSegments: [{ type: 'tool', id: 's1', ...helper }] };
    calls(made('first.md'), task);
    const p = panel(tab);
    expect(await shown('first.md')).toBeInTheDocument();
    expect(await shown('from-helper.md')).toBeInTheDocument();
    calls(made('first.md'), task, made('later.md'));
    act(() => p.redraw());
    expect(await shown('later.md')).toBeInTheDocument();
  }, 30_000);
});
describe('the files panel of a watched chat', () => {
  it('lists a file the loaded part of a long chat no longer shows: the running device lists it', async () => {
    world('native', CONVERSATION);
    made('long-ago.md');
    (window as any).claude.mesh.watchCall = vi.fn(async (_s: string, name: string) => (name === 'artifacts:list-session'
      ? { ok: true, result: { ok: true, artifacts: [{ id: 'a1', kind: 'internal', path: 'long-ago.md', absolutePath: null, versions: [{ type: 'create', toolUseId: 'old-1' }] }] } } : { ok: false, reason: 'not-allowed' }));
    panel(CONVERSATION);
    expect(await shown('long-ago.md')).toBeInTheDocument();
  }, 30_000);
  it('lists a file that reaches this device only after the chat has finished speaking', async () => {
    world('native', CONVERSATION);
    // (kept at a place this device was never told of, so only the file itself shows where it belongs in the copy)
    const late = { toolUseId: 't-late', toolName: 'Write', input: { file_path: `/srv/elsewhere/${path.basename(here)}/late.md` }, status: 'complete' };
    calls(late);
    panel(CONVERSATION);
    await new Promise((r) => setTimeout(r, 500));
    expect(screen.queryByText('late.md')).toBeNull();
    fs.writeFileSync(path.join(here, 'late.md'), 'x');
    expect(await shown('late.md')).toBeInTheDocument();
  }, 30_000);
  it('still lists them when the running device opens the chat again under another session id', async () => {
    world('claude-code', 'app-desktop-9');
    calls(made('kept.md'));
    panel('app-desktop-9');
    await shown('kept.md');
    cleanup(); resetWatchStates(); chat.calls = new Map();
    const folder = here;
    world('claude-code', 'app-desktop-12'); fs.rmSync(here, { recursive: true }); here = folder;
    panel('app-desktop-12');
    expect(await shown('kept.md')).toBeInTheDocument();
  }, 30_000);
  it('reads no other folder of this device for that chat, even one that holds records under its id', async () => {
    world('native', CONVERSATION);
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'not-the-copy-')); dirs.push(other);
    fs.writeFileSync(path.join(other, 'private.md'), 'x');
    await (window as any).claude.artifacts.appendVersion(other, CONVERSATION, { path: 'private.md', kind: 'internal', absolutePath: null, type: 'create', author: 'agent' });
    expect(await (window as any).claude.artifacts.listSession(CONVERSATION, other)).toEqual({ ok: true, artifacts: [] });
  });
});

describe('the running device asked for a chat\'s files by a watching one', () => {
  it('lists them from its own session\'s folder, whatever folder is named', async () => {
    const own = fs.mkdtempSync(path.join(os.tmpdir(), 'their-own-')); dirs.push(own);
    fs.writeFileSync(path.join(own, 'mine.md'), 'x');
    const list = artifactsChannels.find((c) => c.name === IPC.ARTIFACTS_LIST_SESSION) as unknown as { handler: (p: unknown, c: unknown) => Promise<{ artifacts: Array<{ path: string }> }> };
    await serve(IPC.ARTIFACTS_APPEND_VERSION, { projectRoot: own, sessionId: 'host-1', args: { path: 'mine.md', kind: 'internal', absolutePath: null, type: 'create', author: 'agent' } });
    const peer = { door: 'remote', peer: true, runtime: { sessionState: { sessionIdMap: new Map() } } };
    bindSessionOps({ sessionManager: { getSession: (id: string) => (id === 'host-1' ? { cwd: own } : undefined) } } as never);
    expect((await list.handler({ sessionId: 'host-1', projectRoot: '/etc' }, peer)).artifacts.map((a) => a.path)).toEqual(['mine.md']);
  });
});

describe('a file of a watched chat', () => {
  it('can be opened and commented on, and Ask Your Assistant sends the comments\' words', async () => {
    world('native', CONVERSATION);
    calls(made('report.md'));
    const doc = (name: string, payload: unknown) => (docCommentsChannels.find((c) => c.name === name) as unknown as { handler: (p: unknown, c: unknown) => unknown }).handler(payload, ctx);
    const claude = (window as any).claude;
    claude.artifacts.get = (projectRoot: string, artifactId: string) => serve(IPC.ARTIFACTS_GET, { projectRoot, artifactId });
    claude.docComments = {
      list: (p: string, projectRoot: string) => doc(IPC.DOC_COMMENTS_LIST, { path: p, projectRoot }),
      add: (p: string, selector: unknown, text: string, author: unknown, projectRoot: string, id: string) => doc(IPC.DOC_COMMENTS_ADD, { path: p, selector, text, author, projectRoot, id }),
      watch: async () => ({ ok: true }), unwatch: async () => ({ ok: true }), onChanged: () => () => {},
    };
    const heard: Array<{ text?: string }> = [];
    const listen = (e: Event) => heard.push((e as CustomEvent).detail);
    window.addEventListener('youcoded:compose-send-comments', listen);
    panel(CONVERSATION);
    const row = await shown('report.md');
    // (listed means recorded, so the copy is now a project of this device)
    const added = await claude.docComments.add('report.md', { kind: 'text', selector: { exact: 'proj notes', prefix: '', suffix: '' }, lineHint: [1, 1] }, 'say how long', 'user', here);
    expect(added).toMatchObject({ ok: true });
    fireEvent.click(row);
    fireEvent.click(await screen.findByRole('button', { name: /comment/i }, { timeout: 8000 }));
    const ask = await screen.findByRole('button', { name: /Ask Your Assistant/ }, { timeout: 8000 });
    await waitFor(() => expect(ask).toBeEnabled(), { timeout: 8000 });
    fireEvent.click(ask);
    window.removeEventListener('youcoded:compose-send-comments', listen);
    expect(heard[0].text).toBe('Please work through these comments on report.md:\n1. line 1, at "proj notes": say how long');
  }, 40_000);
});
