import { EventEmitter } from 'node:events';
import { phoneWindows } from '../../src/main/office/office-phone-door';
import { existsSync } from 'node:fs';
import { promises as fsp } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// WHY mocked: office-commands imports the project watcher (chokidar and the artifact store);
// these tests only drive the IPC layer in front of it.
vi.mock('../../src/main/artifacts/project-watcher', () => ({ noteOwnWrite: vi.fn() }));
// WHY wrapped: the real logger still runs; one test reads what was logged.
vi.mock('../../src/main/logger', async (orig) => {
  const real = await orig<typeof import('../../src/main/logger')>();
  return { ...real, log: vi.fn(real.log) };
});
// WHY wrapped, not replaced: the real walk still runs; the tests count how often it starts.
vi.mock('../../src/main/office/office-home', async (orig) => {
  const real = await orig<typeof import('../../src/main/office/office-home')>();
  return { ...real, startWalk: vi.fn(real.startWalk) };
});

import type { OfficeFile } from '../../src/shared/office-types';
import { registerOfficeIpc } from '../../src/main/office/office-ipc';
import { drainSession } from '../../src/main/office/office-commands';
import { log } from '../../src/main/logger';
import { startWalk } from '../../src/main/office/office-home';
import { idle as recentIdle } from '../../src/main/office/recent';
import { readEditorSettings } from '../../src/main/office/editor-settings';
import { createSessions } from '../../src/main/office/office-sessions';
import { pruneAll, snapshot, versionsDir } from '../../src/main/office/versions';

const MEMO = fileURLToPath(new URL('./fixtures/memo.docx', import.meta.url));
const PICTURE = fileURLToPath(new URL('./fixtures/picture.docx', import.meta.url));
const ADDON = fileURLToPath(new URL('../../office-addon/', import.meta.url));
const HAS_ADDON = existsSync(path.join(ADDON, 'manifest.json'));
// The bundled translator's first run in a test process is slow (it loads its fonts and data).
const X2T_WARMUP_BUDGET_MS = 120_000;

type Handler = (event: unknown, ...args: unknown[]) => unknown;

/** Records what registerOfficeIpc hands ipcMain, so a test can call a channel directly. */
function fakeIpcMain() {
  const handlers = new Map<string, Handler>();
  const removed: string[] = [];
  return {
    handlers,
    removed,
    handle: (ch: string, fn: Handler) => {
      if (handlers.has(ch)) throw new Error(`Attempted to register a second handler for '${ch}'`);
      handlers.set(ch, fn);
    },
    removeHandler: (ch: string) => {
      removed.push(ch);
      handlers.delete(ch);
    },
  };
}

/** A window: an id and the destroyed event, as Electron's WebContents has them. */
function fakeSender(id: number) {
  return Object.assign(new EventEmitter(), { id });
}

let dir: string;
let sessions: ReturnType<typeof createSessions>;
let ipc: ReturnType<typeof fakeIpcMain>;
let registry: ReturnType<typeof createSessions> | null;
let available: boolean;
const win1 = fakeSender(1);
const win2 = fakeSender(2);

const call = (ch: string, sender: ReturnType<typeof fakeSender>, ...args: unknown[]) =>
  Promise.resolve(ipc.handlers.get(ch)!({ sender }, ...args));

beforeEach(async () => {
  // WHY realpath: on some systems the temp folder is itself behind a link (macOS /var), and
  // the session path is expected to be the real one.
  dir = await realpath(await mkdtemp(path.join(tmpdir(), 'office-ipc-test-')));
  sessions = createSessions(path.join(dir, 'base'));
  registry = sessions;
  available = true;
  ipc = fakeIpcMain();
  registerOfficeIpc(ipc, { getSessions: () => registry, available: async () => available, root: path.join(dir, 'addon'), userData: path.join(dir, 'userData') });
});
afterEach(async () => {
  win1.removeAllListeners();
  win2.removeAllListeners();
  await recentIdle();
  await rm(dir, { recursive: true, force: true, maxRetries: 3 });
});

async function aDocx(name = 'memo.docx'): Promise<string> {
  const file = path.join(dir, name);
  await copyFile(MEMO, file);
  return file;
}

describe('office IPC channels', () => {
  it('registers all twelve channels, clearing each one first so a reload can register again', () => {
    const all = ['office:status', 'office:create', 'office:pick', 'office:open', 'office:invoke', 'office:close', 'office:versions', 'office:restore', 'office:save-copy', 'office:rename', 'office:duplicate', 'office:forget-recent'];
    expect([...ipc.handlers.keys()].sort()).toEqual([...all].sort());
    expect([...ipc.removed].sort()).toEqual([...all].sort());
    expect(() => registerOfficeIpc(ipc, { getSessions: () => registry, available: async () => true, root: dir, userData: dir })).not.toThrow();
  });

  it('says a file that no longer exists cannot be opened', async () => {
    await expect(call('office:open', win1, path.join(dir, 'gone.docx'))).resolves.toEqual({ ok: false, message: 'This file no longer exists.' });
  });

  it('refuses a kind of file Office cannot open yet', async () => {
    const odt = path.join(dir, 'notes.odt');
    await writeFile(odt, 'not really a document');
    await expect(call('office:open', win1, odt)).resolves.toEqual({ ok: false, message: "Office can't open this kind of file yet." });
  });

  it('opens a document on its own office origin, named by an unguessable token', async () => {
    const r = await call('office:open', win1, await aDocx());
    expect(r).toMatchObject({ ok: true });
    const { token, origin } = r as { token: string; origin: string };
    expect(token).toMatch(/^[0-9a-f]{32}$/);
    expect(origin).toBe(`office://${token}`);
    expect(sessions.get(token)?.senderId).toBe(1);
  });

  // Windows and root ignore the mode bits this uses.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('says when a document it opens is read-only', async () => {
    const file = await aDocx();
    await fsp.chmod(file, 0o444);
    await expect(call('office:open', win1, file)).resolves.toMatchObject({ ok: true, readOnly: true });
    await fsp.chmod(file, 0o644);
    expect(await call('office:open', win1, file)).not.toHaveProperty('readOnly');
  });

  it('keeps no version of an empty file: there is nothing to restore', async () => {
    const file = path.join(dir, 'empty.docx');
    await writeFile(file, '');
    registerOfficeIpc(ipc, {
      getSessions: () => registry, available: async () => true, root: ADDON, userData: path.join(dir, 'userData'),
      convert: (async (_r: string, _i: string, out: string) => { await writeFile(out, 'BIN'); }) as never,
    });
    const { token } = (await call('office:open', win1, file)) as { token: string };
    await call('office:invoke', win1, token, 'open_file', {});
    await expect(call('office:versions', win1, file)).resolves.toEqual([]);
  });

  it('refuses an editor request from a window that did not open the document', async () => {
    const { token } = (await call('office:open', win1, await aDocx())) as { token: string };
    await expect(call('office:invoke', win2, token, 'get_current_path', {})).rejects.toThrow('refused');
    // ...while the window that opened it is answered, by the real command set.
    await expect(call('office:invoke', win1, token, 'get_current_path', {})).resolves.toBe('memo.docx');
  });

  it('refuses a command the editor bridge is not allowed to ask for', async () => {
    const { token } = (await call('office:open', win1, await aDocx())) as { token: string };
    await expect(call('office:invoke', win1, token, 'read_any_file', { path: '/etc/passwd' })).rejects.toThrow('refused');
  });

  it('remembers the editor settings a document changed, keeping only settings keys', async () => {
    const { token } = (await call('office:open', win1, await aDocx())) as { token: string };
    await expect(call('office:invoke', win1, token, 'save_editor_settings', { settings: { 'de-settings-unit': '1', 'guest-username': 'someone', 'ui-theme-id': 'x' } })).resolves.toBeNull();
    expect(await readEditorSettings(path.join(dir, 'userData'))).toEqual({ 'de-settings-unit': '1' });
    // Only the window that opened the document may send them.
    await expect(call('office:invoke', win2, token, 'save_editor_settings', { settings: { 'de-settings-unit': '2' } })).rejects.toThrow('refused');
    expect(await readEditorSettings(path.join(dir, 'userData'))).toEqual({ 'de-settings-unit': '1' });
  });

  it('refuses an editor request whose token or command is not text', async () => {
    const { token } = (await call('office:open', win1, await aDocx())) as { token: string };
    await expect(call('office:invoke', win1, { token }, 'get_current_path', {})).rejects.toThrow('refused');
    await expect(call('office:invoke', win1, token, ['get_current_path'], {})).rejects.toThrow('refused');
  });

  it('closing a document ends its session', async () => {
    const { token } = (await call('office:open', win1, await aDocx())) as { token: string };
    await call('office:close', win1, token);
    expect(sessions.get(token)).toBeUndefined();
    await expect(call('office:invoke', win1, token, 'get_current_path', {})).rejects.toThrow('refused');
  });

  it('keeps a document open until every place in the window that opened it has closed it', async () => {
    const file = await aDocx();
    const tab = (await call('office:open', win1, file)) as { token: string };
    const panel = (await call('office:open', win1, file)) as { token: string };
    expect(panel.token).toBe(tab.token);
    await call('office:close', win1, tab.token);
    expect(sessions.get(tab.token)).toBeDefined();
    await expect(call('office:invoke', win1, tab.token, 'get_current_path', {})).resolves.toBe('memo.docx');
    await call('office:close', win1, panel.token);
    expect(sessions.get(tab.token)).toBeUndefined();
  });

  it('closes a document opened twice when its window goes away, whatever the count', async () => {
    const file = await aDocx();
    const { token } = (await call('office:open', win1, file)) as { token: string };
    await call('office:open', win1, file);
    win1.emit('destroyed');
    await vi.waitFor(() => expect(sessions.get(token)).toBeUndefined());
    // A fresh open after that starts from a count of one again.
    const again = (await call('office:open', win1, file)) as { token: string };
    await call('office:close', win1, again.token);
    expect(sessions.get(again.token)).toBeUndefined();
  });

  it('releases document ownership when its renderer dies without destroying the window', async () => {
    const file = await aDocx();
    const { token } = (await call('office:open', win1, file)) as { token: string };
    win1.emit('render-process-gone', {}, { reason: 'crashed' });
    await vi.waitFor(() => expect(sessions.get(token)).toBeUndefined());
    await expect(call('office:open', win2, file)).resolves.toMatchObject({ ok: true });
  });

  it('releases old editor references on main-page navigation, not iframe navigation', async () => {
    const file = await aDocx();
    const { token } = (await call('office:open', win1, file)) as { token: string };
    win1.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false });
    expect(sessions.get(token)).toBeDefined();
    win1.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    await vi.waitFor(() => expect(sessions.get(token)).toBeUndefined());
    const again = (await call('office:open', win1, file)) as { token: string };
    await call('office:close', win1, again.token);
    expect(sessions.get(again.token)).toBeUndefined();
  });

  it('does not leave a session behind for a window that closed while it was being opened', async () => {
    const file = await aDocx();
    const gone = Object.assign(fakeSender(3), { isDestroyed: () => true });
    await expect(call('office:open', gone, file)).resolves.toMatchObject({ ok: false });
    await vi.waitFor(() => expect(sessions.byPath(file)).toBeUndefined());
  });

  it("a stray extra close only affects that window's own document", async () => {
    const a = (await call('office:open', win1, await aDocx('a.docx'))) as { token: string };
    const b = (await call('office:open', win1, await aDocx('b.docx'))) as { token: string };
    const other = (await call('office:open', win2, await aDocx('c.docx'))) as { token: string };
    await call('office:close', win1, a.token);
    await call('office:close', win1, a.token); // stray: already closed
    const again = (await call('office:open', win1, path.join(dir, 'a.docx'))) as { token: string };
    await call('office:close', win1, a.token); // stray, with the file open again under a new token
    expect(sessions.get(again.token)).toBeDefined();
    expect(sessions.get(b.token)).toBeDefined();
    expect(sessions.get(other.token)).toBeDefined();
  });

  it('does not let another window close a document it did not open', async () => {
    const { token } = (await call('office:open', win1, await aDocx())) as { token: string };
    await call('office:close', win2, token);
    expect(sessions.get(token)).toBeDefined();
  });

  it('closes every document of a window when that window goes away', async () => {
    const a = (await call('office:open', win1, await aDocx('a.docx'))) as { token: string };
    const b = (await call('office:open', win1, await aDocx('b.docx'))) as { token: string };
    const other = (await call('office:open', win2, await aDocx('c.docx'))) as { token: string };
    win1.emit('destroyed');
    await vi.waitFor(() => {
      expect(sessions.get(a.token)).toBeUndefined();
      expect(sessions.get(b.token)).toBeUndefined();
    });
    expect(sessions.get(other.token)).toBeDefined();
  });

  it('keeps one editor per file: the same file, even through a link to it, gets the same token', async () => {
    const file = await aDocx();
    const link = path.join(dir, 'link-to-memo.docx');
    await symlink(file, link);
    const first = (await call('office:open', win1, file)) as { token: string };
    const again = (await call('office:open', win1, file)) as { token: string };
    const viaLink = (await call('office:open', win1, link)) as { token: string };
    expect(again.token).toBe(first.token);
    expect(viaLink.token).toBe(first.token);
    expect(sessions.get(first.token)?.path).toBe(file);
  });

  it('opens a file only once even when two opens race', async () => {
    const file = await aDocx();
    const [x, y] = (await Promise.all([call('office:open', win1, file), call('office:open', win1, file)])) as { token: string }[];
    expect(y.token).toBe(x.token);
  });

  it('takes a file over from a phone that is out of reach, and says where it is open while the phone is connected', async () => {
    const file = await aDocx();
    let away = false;
    const phone = Object.assign(fakeSender(-7), { single: true });
    phoneWindows.set(-7, { isDestroyed: () => false, send: () => {}, endIfAway: () => { if (away) { phoneWindows.delete(-7); phone.emit('destroyed'); } return away; } });
    const first = (await call('office:open', phone, file)) as { token: string };
    await expect(call('office:open', win1, file)).resolves.toMatchObject({ ok: false, message: expect.stringMatching(/open on a phone/) });
    away = true;
    const mine = (await call('office:open', win1, file)) as { ok: boolean; token: string };
    expect(mine.ok).toBe(true);
    expect(mine.token).not.toBe(first.token);
  });

  it('counts one editor per file for a phone, whose close may answer several opens', async () => {
    const file = await aDocx();
    const phone = Object.assign(fakeSender(-8), { single: true });
    const { token } = (await call('office:open', phone, file)) as { token: string };
    await call('office:open', phone, file);
    await call('office:close', phone, token);
    expect(sessions.get(token)).toBeUndefined();
  });

  it('says a file open in another window is already open there', async () => {
    const file = await aDocx();
    await call('office:open', win1, file);
    await expect(call('office:open', win2, file)).resolves.toEqual({ ok: false, message: 'This file is already open in another window. Close it there, then try again.' });
  });

  it('says Office is not in this build when there is no session registry, or no add-on', async () => {
    const file = await aDocx();
    registry = null;
    await expect(call('office:open', win1, file)).resolves.toEqual({ ok: false, message: "This copy of YouCoded doesn't include Office." });
    await expect(call('office:status', win1, null)).resolves.toMatchObject({ available: false });
    registry = sessions;
    available = false;
    await expect(call('office:open', win1, file)).resolves.toEqual({ ok: false, message: "This copy of YouCoded doesn't include Office." });
    await expect(call('office:status', win1, null)).resolves.toMatchObject({ available: false });
  });

});

describe('the start screen: Recent, the project list, New and Open', () => {
  let templates: string;
  let documents: string;
  let picked: OfficeFile | null;
  let pickedBy: unknown[];
  beforeEach(async () => {
    // Generated stand-in templates (a real .docx for the document, so opening one works).
    templates = path.join(dir, 'addon', 'templates');
    await mkdir(templates, { recursive: true });
    await copyFile(MEMO, path.join(templates, 'blank.docx'));
    await writeFile(path.join(templates, 'blank.xlsx'), 'xlsx template');
    await writeFile(path.join(templates, 'blank.pptx'), 'pptx template');
    documents = path.join(dir, 'Documents');
    await mkdir(documents);
    picked = null;
    pickedBy = [];
    ipc = fakeIpcMain();
    registerOfficeIpc(ipc, {
      getSessions: () => registry, available: async () => available, root: path.join(dir, 'addon'), userData: path.join(dir, 'userData'), documents,
      pickFile: async (sender) => { pickedBy.push(sender); return picked; },
    });
  });

  it('lists nothing in Recent before any file was opened', async () => {
    await expect(call('office:status', win1, null)).resolves.toEqual({ available: true, recent: [], project: null });
  });

  it('adds a file to Recent when it opens in Office, and not when the open is refused', async () => {
    const file = await aDocx();
    await writeFile(path.join(dir, 'notes.txt'), 'x');
    await call('office:open', win1, path.join(dir, 'notes.txt'));
    await call('office:open', win1, path.join(dir, 'gone.docx'));
    expect((await call('office:status', win1, null) as { recent: unknown[] }).recent).toEqual([]);
    expect(await call('office:open', win1, file)).toMatchObject({ ok: true });
    // Added without holding up the open, so it lands just after.
    const recent = await vi.waitFor(async () => {
      const r = (await call('office:status', win1, null) as { recent: Array<Record<string, string>> }).recent;
      expect(r).toHaveLength(1);
      return r;
    });
    expect(recent[0]).toMatchObject({ path: file, name: 'memo.docx', kind: 'document', folder: path.basename(dir) });
  });

  it("lists the focused conversation's project files, named after its folder", async () => {
    const project = path.join(dir, 'garden');
    await mkdir(path.join(project, 'plans'), { recursive: true });
    await copyFile(MEMO, path.join(project, 'plans', 'Plan.docx'));
    await writeFile(path.join(project, 'readme.txt'), 'x');
    const s = await call('office:status', win1, project) as { project: { name: string; files: Array<{ name: string }> } };
    expect(s.project.name).toBe('garden');
    expect(s.project.files.map((f) => f.name)).toEqual(['Plan.docx']);
  });

  it('shares one project walk between requests for the same folder that overlap, and walks nothing for Recent alone', async () => {
    const project = path.join(dir, 'garden');
    await mkdir(project);
    await copyFile(MEMO, path.join(project, 'Plan.docx'));
    vi.mocked(startWalk).mockClear();
    await call('office:status', win1, null);
    expect(startWalk).not.toHaveBeenCalled();
    const [a, b] = await Promise.all([call('office:status', win1, project), call('office:status', win2, project)]) as Array<{ project: { files: unknown[] } }>;
    expect(startWalk).toHaveBeenCalledTimes(1);
    expect(a.project.files).toHaveLength(1);
    expect(b.project.files).toHaveLength(1);
    // Once it has answered, the next showing walks again (files may have changed).
    await call('office:status', win1, project);
    expect(startWalk).toHaveBeenCalledTimes(2);
  });

  it('lists a file created while a walk of its folder was still running', async () => {
    const project = path.join(dir, 'garden');
    await mkdir(project);
    await copyFile(MEMO, path.join(project, 'Plan.docx'));
    // The first walk's first folder read is held until the test lets it go.
    let hold = true;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const walkFs = {
      opendir: async (d: string) => { if (hold) { hold = false; await gate; } return fsp.opendir(d); },
      stat: (p: string) => fsp.stat(p),
    };
    ipc = fakeIpcMain();
    registerOfficeIpc(ipc, { getSessions: () => registry, available: async () => true, root: path.join(dir, 'addon'), userData: path.join(dir, 'userData'), documents, walkFs });
    const first = call('office:status', win1, project);
    await vi.waitFor(() => expect(hold).toBe(false));
    const made = await call('office:create', win1, 'document', project) as { ok: true; file: { name: string } };
    expect(made.ok).toBe(true);
    const after = await call('office:status', win1, project) as { project: { files: Array<{ name: string }> } };
    expect(after.project.files.map((f) => f.name).sort()).toEqual(['Plan.docx', 'Untitled document.docx']);
    release();
    await first;
  });

  it('starts only one walk of a folder that never answers, and at most two walks at once', async () => {
    const hung = { opendir: () => new Promise<never>(() => {}), stat: (p: string) => fsp.stat(p) };
    ipc = fakeIpcMain();
    registerOfficeIpc(ipc, { getSessions: () => registry, available: async () => true, root: path.join(dir, 'addon'), userData: path.join(dir, 'userData'), walkFs: hung, walkDeadlineMs: 20 });
    const [a, b, c] = ['a', 'b', 'c'].map((n) => path.join(dir, n));
    for (const f of [a, b, c]) await mkdir(f);
    vi.mocked(startWalk).mockClear();
    for (let i = 0; i < 3; i++) {
      const s = await call('office:status', win1, a) as { project: { files: unknown[] } };
      expect(s.project.files).toEqual([]); // answered at the deadline with nothing found
    }
    expect(startWalk).toHaveBeenCalledTimes(1);
    await call('office:status', win1, b);
    expect(startWalk).toHaveBeenCalledTimes(2);
    // Two walks are stuck: a third folder gets an empty list, and no third walk starts.
    const third = await call('office:status', win1, c) as { project: { name: string; files: unknown[] } };
    expect(third.project).toEqual({ name: 'c', files: [], partial: 'reading' });
    expect(startWalk).toHaveBeenCalledTimes(2);
  });

  // A cut-short list must not pass for the whole project.
  it('marks a list that is still being read, and hands the finished one to the next ask without reading again', async () => {
    const project = path.join(dir, 'garden');
    await mkdir(project);
    await copyFile(MEMO, path.join(project, 'Plan.docx'));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const walkFs = { opendir: async (d: string) => { await gate; return fsp.opendir(d); }, stat: (p: string) => fsp.stat(p) };
    ipc = fakeIpcMain();
    registerOfficeIpc(ipc, { getSessions: () => registry, available: async () => true, root: path.join(dir, 'addon'), userData: path.join(dir, 'userData'), walkFs, walkDeadlineMs: 20 });
    vi.mocked(startWalk).mockClear();
    const first = await call('office:status', win1, project) as { project: { partial?: string; files: unknown[] } };
    expect(first.project).toMatchObject({ files: [], partial: 'reading' });
    release();
    await vi.mocked(startWalk).mock.results[0].value.done;
    const next = await call('office:status', win1, project) as { project: { partial?: string; files: Array<{ name: string }> } };
    expect(next.project.files.map((f) => f.name)).toEqual(['Plan.docx']);
    expect(next.project.partial).toBeUndefined();
    expect(startWalk).toHaveBeenCalledTimes(1);
  });

  it('marks a list that was cut because the project is too large', async () => {
    const project = path.join(dir, 'garden');
    await mkdir(project);
    for (let i = 0; i < 51; i++) await writeFile(path.join(project, `f${i}.docx`), 'x');
    const s = await call('office:status', win1, project) as { project: { partial?: string; files: unknown[] } };
    expect(s.project.files).toHaveLength(50);
    expect(s.project.partial).toBe('capped');
  });

  it('has no project list for no conversation, a folder that is gone, or a path that is not absolute', async () => {
    for (const root of [null, path.join(dir, 'gone'), 'relative/folder', 42]) {
      expect((await call('office:status', win1, root) as { project: unknown }).project).toBeNull();
    }
  });

  it('says Office is unavailable without reading Recent or the project', async () => {
    available = false;
    await expect(call('office:status', win1, dir)).resolves.toEqual({ available: false, recent: [], project: null });
  });

  it('creates a new document in the focused project, which then opens', async () => {
    const project = path.join(dir, 'garden');
    await mkdir(project);
    const r = await call('office:create', win1, 'document', project) as { ok: true; file: { path: string; name: string } };
    expect(r).toMatchObject({ ok: true, file: { name: 'Untitled document.docx', kind: 'document', folder: 'garden' } });
    expect(r.file.path).toBe(path.join(project, 'Untitled document.docx'));
    expect(await call('office:open', win1, r.file.path)).toMatchObject({ ok: true });
    const again = await call('office:create', win1, 'document', project) as { file: { name: string } };
    expect(again.file.name).toBe('Untitled document 2.docx');
  });

  it('creates in Documents when no conversation is focused', async () => {
    const r = await call('office:create', win1, 'spreadsheet', null) as { ok: true; file: { path: string } };
    expect(r.file.path).toBe(path.join(documents, 'Untitled spreadsheet.xlsx'));
    expect(await readFile(r.file.path, 'utf8')).toBe('xlsx template');
  });

  it('makes the Documents folder when it is missing, then creates the new file in it', async () => {
    await rm(documents, { recursive: true });
    const r = await call('office:create', win1, 'document', null) as { ok: true; file: { path: string } };
    expect(r.file.path).toBe(path.join(documents, 'Untitled document.docx'));
    expect(await readdir(documents)).toEqual(['Untitled document.docx']);
  });

  it('refuses an unknown kind, and a project folder that is gone, creating nothing', async () => {
    await expect(call('office:create', win1, 'drawing', null)).resolves.toMatchObject({ ok: false });
    await expect(call('office:create', win1, 'document', path.join(dir, 'gone'))).resolves.toEqual({ ok: false, message: 'This folder no longer exists.' });
    expect(await readdir(documents)).toEqual([]);
  });

  it('refuses to create a file in a protected folder', async () => {
    // Any folder named .ssh is protected (editable-path-policy) — a temp one, never the real one.
    const ssh = path.join(dir, '.ssh');
    await mkdir(ssh);
    await expect(call('office:create', win1, 'document', ssh)).resolves.toEqual({ ok: false, message: "Office can't create files in this protected folder." });
    expect(await readdir(ssh)).toEqual([]);
  });

  it('says Office is unavailable instead of creating a file', async () => {
    available = false;
    await expect(call('office:create', win1, 'document', null)).resolves.toEqual({ ok: false, message: "This copy of YouCoded doesn't include Office." });
    expect(await readdir(documents)).toEqual([]);
  });

  it("opens the system picker for the asking window, and answers null when it's cancelled", async () => {
    await expect(call('office:pick', win1)).resolves.toBeNull();
    expect(pickedBy).toEqual([win1]);
  });

  it('does not show the picker when Office is unavailable', async () => {
    available = false;
    await expect(call('office:pick', win1)).resolves.toBeNull();
    expect(pickedBy).toEqual([]);
  });

  it('answers the picked file', async () => {
    const f: OfficeFile = { path: await aDocx(), name: 'memo.docx', kind: 'document', folder: path.basename(dir), at: 'now' };
    picked = f;
    await expect(call('office:pick', win1)).resolves.toEqual(f);
  });
});

describe('the editor asks for a file dialog (Insert → Picture)', () => {
  // bridge.js's own picture filter, plus its "All files".
  const PICS = [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'bmp', 'svg', 'ico', 'tif', 'tiff', 'webp'] }, { name: 'All files', extensions: ['*'] }];
  /** Re-registers with a fake open dialog that answers `paths`. */
  function withPicker(paths: string[] | null) {
    const pick = vi.fn(async () => paths);
    ipc = fakeIpcMain();
    registerOfficeIpc(ipc, { getSessions: () => registry, available: async () => available, root: path.join(dir, 'addon'), userData: path.join(dir, 'userData'), pickEditorFiles: pick });
    return pick;
  }

  it('shows the dialog for the asking window and answers handles, never the folders', async () => {
    const pick = withPicker([path.join(dir, 'pics', 'cat.png'), path.join(dir, 'pics', 'dog.jpg')]);
    const { token } = (await call('office:open', win1, await aDocx())) as { token: string };
    const filters = [{ name: 'Images', extensions: ['png'] }];
    const many = (await call('office:invoke', win1, token, 'open_dialog', { multiple: true, filters })) as string[];
    expect(pick).toHaveBeenCalledWith(win1, { multiple: true, filters });
    expect(many).toHaveLength(2);
    expect(many[0]).toMatch(/^yc-picked\/[0-9a-f]{32}\/cat\.png$/);
    expect(many[1].endsWith('/dog.jpg')).toBe(true);
    expect(JSON.stringify(many)).not.toContain(dir);
    // one file, as Tauri's dialog answers when multiple is off
    const one = await call('office:invoke', win1, token, 'open_dialog', { multiple: false, filters: PICS });
    expect(typeof one).toBe('string');
  });

  // TIFF cannot be drawn, so it was picked and then silently not inserted.
  it('does not offer TIFF files', async () => {
    const pick = withPicker(null);
    const { token } = (await call('office:open', win1, await aDocx())) as { token: string };
    await call('office:invoke', win1, token, 'open_dialog', { filters: PICS });
    expect(pick).toHaveBeenCalledWith(win1, { multiple: false, filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'bmp', 'svg', 'ico', 'webp'] }] });
  });

  it('answers null when the dialog is cancelled', async () => {
    const pick = withPicker(null);
    const { token } = (await call('office:open', win1, await aDocx())) as { token: string };
    await expect(call('office:invoke', win1, token, 'open_dialog', { filters: PICS })).resolves.toBeNull();
    expect(pick).toHaveBeenCalledTimes(1);
  });

  it('a dialog that fails answers null and keeps its error out of the frame', async () => {
    const pick = vi.fn(async () => { throw Object.assign(new Error('GTK failed at /home/secret/folder'), { code: 'EACCES' }); });
    ipc = fakeIpcMain();
    registerOfficeIpc(ipc, { getSessions: () => registry, available: async () => available, root: path.join(dir, 'addon'), userData: path.join(dir, 'userData'), pickEditorFiles: pick });
    const { token } = (await call('office:open', win1, await aDocx())) as { token: string };
    await expect(call('office:invoke', win1, token, 'open_dialog', { filters: PICS })).resolves.toBeNull();
    // the log gets a reason, never the error's text (it named a folder)
    const logged = vi.mocked(log).mock.calls.filter((c) => c[2] === 'editor file dialog failed');
    expect(logged).toHaveLength(1);
    expect(JSON.stringify(logged)).not.toContain('/home/secret');
    // ... but the cause survives: its kind and system code
    expect(logged[0][3]).toEqual({ kind: 'Error', code: 'EACCES' });
  });

  it("never shows a dialog for another window's document", async () => {
    const pick = withPicker(['/p/a.png']);
    const { token } = (await call('office:open', win1, await aDocx())) as { token: string };
    await expect(call('office:invoke', win2, token, 'open_dialog', { filters: PICS })).rejects.toThrow('refused');
    expect(pick).not.toHaveBeenCalled();
  });

  // Ctrl+O asks this same dialog for documents, and answering it reloads the editor and drops unsaved
  // edits, so only picture requests are answered.
  it('shows no dialog for anything but pictures (the editor\'s own Open asks for documents)', async () => {
    const pick = withPicker([path.join(dir, 'other.docx')]);
    const { token } = (await call('office:open', win1, await aDocx())) as { token: string };
    const docs = [{ name: 'Documents', extensions: ['docx', 'xlsx', 'pptx', 'pdf'] }, { name: 'All files', extensions: ['*'] }];
    await expect(call('office:invoke', win1, token, 'open_dialog', { multiple: false, filters: docs })).resolves.toBeNull();
    await expect(call('office:invoke', win1, token, 'open_dialog', { filters: [{ name: 'All files', extensions: ['*'] }] })).resolves.toBeNull();
    await expect(call('office:invoke', win1, token, 'open_dialog', { filters: [{ name: 'Mixed', extensions: ['png', 'docx'] }] })).resolves.toBeNull();
    await expect(call('office:invoke', win1, token, 'open_dialog', {})).resolves.toBeNull();
    expect(pick).not.toHaveBeenCalled();
  });
});

// The editor's dialog.save becomes save_dialog; its answer comes back in save_file_as.
describe('the editor asks for a save dialog (Save As, Export)', () => {
  const fakeDoc = async (_r: string, _f: string, to: string) => { await writeFile(to, 'PK\x03\x04doc'); };
  /** Re-registers with a fake save dialog answering `answer`, and a translator that writes a zip. */
  function withSaver(answer: string | null | { refused: string } | Error) {
    const pick = vi.fn(async () => { if (answer instanceof Error) throw answer; return answer; });
    ipc = fakeIpcMain();
    registerOfficeIpc(ipc, { getSessions: () => registry, available: async () => available, root: path.join(dir, 'addon'), userData: path.join(dir, 'userData'), pickSaveTarget: pick, convert: fakeDoc });
    return pick;
  }
  async function openEdited() {
    const file = await aDocx();
    const { token } = (await call('office:open', win1, file)) as { token: string };
    await call('office:invoke', win1, token, 'write_editor_bin', { data: Buffer.from('edits').toString('base64') });
    return { file, token };
  }

  it("shows the asking window's dialog in the document's folder, and answers a handle, never the folder", async () => {
    const target = path.join(dir, 'out', 'Report.docx');
    const pick = withSaver(target);
    const { file, token } = await openEdited();
    const filters = [{ name: 'Word', extensions: ['docx'] }];
    const handle = (await call('office:invoke', win1, token, 'save_dialog', { filters })) as string;
    expect(pick).toHaveBeenCalledWith(win1, { filters, folder: path.dirname(file), name: 'memo', ext: 'docx' });
    expect(handle).toMatch(/^yc-save\/[0-9a-f]{32}\/Report\.docx$/);
    expect(handle).not.toContain(dir);
  });

  it('save_file_as writes where that dialog said, once, and names the copy for the renderer to open', async () => {
    const target = path.join(dir, 'out', 'Report.docx');
    await mkdir(path.dirname(target), { recursive: true });
    withSaver(target);
    const { file, token } = await openEdited();
    const original = await readFile(file);
    const handle = await call('office:invoke', win1, token, 'save_dialog', {});
    // `file` is for the renderer, which opens the copy in a tab; EditorFrame tells the frame only "ok".
    await expect(call('office:invoke', win1, token, 'save_file_as', { path: handle })).resolves.toMatchObject({
      name: 'Report.docx', folder: 'out', file: { path: target, name: 'Report.docx', kind: 'document', folder: 'out' },
    });
    expect((await readFile(target)).toString('latin1')).toBe('PK\x03\x04doc');
    expect(await readFile(file)).toEqual(original);
    // A handle is good for one save.
    await expect(call('office:invoke', win1, token, 'save_file_as', { path: handle })).rejects.toThrow('refused');
  });

  it("refuses a made-up handle, a path, and another document's handle", async () => {
    withSaver(path.join(dir, 'Report.docx'));
    const { token } = await openEdited();
    const other = (await call('office:open', win1, await aDocx('other.docx'))) as { token: string };
    const theirs = await call('office:invoke', win1, other.token, 'save_dialog', {});
    await expect(call('office:invoke', win1, token, 'save_file_as', { path: theirs })).rejects.toThrow('refused');
    await expect(call('office:invoke', win1, token, 'save_file_as', { path: `yc-save/${'0'.repeat(32)}/Report.docx` })).rejects.toThrow('refused');
    await expect(call('office:invoke', win1, token, 'save_file_as', { path: path.join(dir, 'Report.docx') })).rejects.toThrow('refused');
    expect(existsSync(path.join(dir, 'Report.docx'))).toBe(false);
  });

  it('answers null when cancelled, and says why when the dialog refused the name', async () => {
    withSaver(null);
    const { token } = await openEdited();
    await expect(call('office:invoke', win1, token, 'save_dialog', {})).resolves.toBeNull();
    withSaver({ refused: 'A file named "memo.pdf" already exists there. Choose another name.' });
    const again = await openEdited();
    await expect(call('office:invoke', win1, again.token, 'save_dialog', {})).rejects.toThrow('A file named "memo.pdf" already exists there. Choose another name.');
  });

  it('a dialog that fails answers null and logs only its kind and code', async () => {
    withSaver(Object.assign(new Error('GTK failed at /home/secret/folder'), { code: 'EACCES' }));
    const { token } = await openEdited();
    await expect(call('office:invoke', win1, token, 'save_dialog', {})).resolves.toBeNull();
    const logged = vi.mocked(log).mock.calls.filter((c) => c[2] === 'editor save dialog failed');
    expect(logged).toHaveLength(1);
    expect(logged[0][3]).toEqual({ kind: 'Error', code: 'EACCES' });
  });

  it("never shows a dialog for another window's document", async () => {
    const pick = withSaver(path.join(dir, 'x.docx'));
    const { token } = await openEdited();
    await expect(call('office:invoke', win2, token, 'save_dialog', {})).rejects.toThrow('refused');
    expect(pick).not.toHaveBeenCalled();
  });
});

// bridge.js's Print sends write_editor_bin, then print_document.
describe('the editor asks to print', () => {
  type Outcome = 'printed' | 'cancelled' | { failed: 'no-printer' | 'not-loaded' | 'other' };
  interface Rig { printed: Array<{ file: string; bytes: string; beside: boolean }>; offers: string[]; pick: ReturnType<typeof vi.fn>; convert: ReturnType<typeof vi.fn> }
  /** Re-registers with a fake print window answering `outcome`, a fake offer, and a translator
   *  that writes a PDF naming what it was given. */
  function withPrinter(outcome: Outcome | (() => Promise<Outcome>), opts: { accept?: boolean; target?: string | null; failConvert?: boolean } = {}): Rig {
    const rig: Rig = { printed: [], offers: [], pick: vi.fn(async () => opts.target ?? null), convert: vi.fn() };
    rig.convert.mockImplementation(async (_r: string, _f: string, to: string, _fmt: number, _t: string, _s: unknown, extra?: { params?: { json?: string } }) => {
      if (opts.failConvert) throw new Error('x2t failed at /home/secret');
      await writeFile(to, `%PDF-1.7 ${extra?.params?.json ?? 'whole'}`);
    });
    ipc = fakeIpcMain();
    registerOfficeIpc(ipc, {
      getSessions: () => registry, available: async () => available, root: path.join(dir, 'addon'), userData: path.join(dir, 'userData'),
      convert: rig.convert as never, pickSaveTarget: rig.pick as never,
      printPdf: async (file: string) => {
        rig.printed.push({ file, bytes: await readFile(file, 'latin1'), beside: path.dirname(file) === dir });
        return typeof outcome === 'function' ? outcome() : outcome;
      },
      offerPdf: async (_sender: unknown, message: string) => { rig.offers.push(message); return opts.accept ?? false; },
    });
    return rig;
  }
  async function openEdited(name = 'memo.docx') {
    const file = name.endsWith('.docx') ? await aDocx(name) : path.join(dir, name);
    if (!name.endsWith('.docx')) await copyFile(MEMO, file);
    const { token } = (await call('office:open', win1, file)) as { token: string };
    await call('office:invoke', win1, token, 'write_editor_bin', { data: Buffer.from('edits').toString('base64') });
    return { file, token };
  }

  it('prints a PDF of the document made in Office\'s own temp folder, named after it, and removes it afterwards', async () => {
    const rig = withPrinter('printed');
    const { token } = await openEdited();
    await expect(call('office:invoke', win1, token, 'print_document', {})).resolves.toEqual({});
    expect(rig.printed).toHaveLength(1);
    expect(path.basename(rig.printed[0].file)).toBe('memo.pdf');
    expect(rig.printed[0].beside).toBe(false);
    expect(rig.printed[0].bytes).toBe('%PDF-1.7 whole');
    expect(existsSync(rig.printed[0].file)).toBe(false);
    expect(existsSync(path.dirname(rig.printed[0].file))).toBe(false);
    expect(rig.offers).toEqual([]);
    // Nothing beside the person's file, and no print folder left in Office's temp.
    expect((await readdir(dir)).filter((n) => n !== 'base' && n !== 'userData')).toEqual(['memo.docx']);
    expect((await readdir(path.join(dir, 'base'))).filter((n) => n.startsWith('print-'))).toEqual([]);
  });

  it('a cancelled print dialog changes nothing and offers nothing', async () => {
    const rig = withPrinter('cancelled');
    const { file, token } = await openEdited();
    const before = await readFile(file);
    await expect(call('office:invoke', win1, token, 'print_document', {})).resolves.toEqual({});
    expect(rig.offers).toEqual([]);
    expect(rig.pick).not.toHaveBeenCalled();
    expect(await readFile(file)).toEqual(before);
    expect(existsSync(rig.printed[0].file)).toBe(false);
  });

  it('with no printer, says so and offers a PDF instead — written where the person chose', async () => {
    const target = path.join(dir, 'out', 'memo.pdf');
    await mkdir(path.dirname(target), { recursive: true });
    const rig = withPrinter({ failed: 'no-printer' }, { accept: true, target });
    const { file, token } = await openEdited();
    await expect(call('office:invoke', win1, token, 'print_document', {})).resolves.toEqual({ saved: { name: 'memo.pdf', folder: 'out' } });
    expect(rig.offers).toEqual(["Office couldn't find a printer on this computer."]);
    expect(rig.pick).toHaveBeenCalledWith(win1, { filters: [{ name: 'PDF', extensions: ['pdf'] }], folder: path.dirname(file), name: 'memo', ext: 'docx' });
    expect(await readFile(target, 'latin1')).toMatch(/^%PDF/);
    // The print window's own PDF is gone either way.
    expect(existsSync(rig.printed[0].file)).toBe(false);
  });

  it('any other failure says Office could not open the print window; declining writes nothing', async () => {
    const rig = withPrinter({ failed: 'not-loaded' }, { accept: false });
    const { token } = await openEdited();
    await expect(call('office:invoke', win1, token, 'print_document', {})).resolves.toEqual({});
    expect(rig.offers).toEqual(["Office couldn't open the print window."]);
    expect(rig.pick).not.toHaveBeenCalled();
    // A print window that throws is the same failure, logged by kind only.
    const thrown = withPrinter(async () => { throw new Error('boom at /home/secret'); });
    await expect(call('office:invoke', win1, token, 'print_document', {})).resolves.toEqual({});
    expect(thrown.offers).toEqual(["Office couldn't open the print window."]);
  });

  it('prints only the pages the print panel chose, and refuses "selection" rather than print more', async () => {
    const rig = withPrinter('printed');
    const { token } = await openEdited();
    await call('office:invoke', win1, token, 'print_document', { json: JSON.stringify({ nativeOptions: { pages: '2-3', printer: 'x', copies: 4 } }) });
    expect(rig.printed[0].bytes).toBe('%PDF-1.7 {"nativeOptions":{"pages":"2-3"}}');
    await call('office:invoke', win1, token, 'print_document', { json: JSON.stringify({ nativeOptions: { pages: 'all' } }) });
    expect(rig.printed[1].bytes).toBe('%PDF-1.7 whole');
    await call('office:invoke', win1, token, 'print_document', { json: '{"nativeOptions":{"pages":"1;rm -rf"}}' });
    expect(rig.printed[2].bytes).toBe('%PDF-1.7 whole');
    await expect(call('office:invoke', win1, token, 'print_document', { json: JSON.stringify({ printOptions: { selection: 1 } }) }))
      .rejects.toThrow("Office can't print only the selected part. Print the whole document, or choose its pages.");
    expect(rig.printed).toHaveLength(3);
  });

  it('one print at a time', async () => {
    let finish!: (o: Outcome) => void;
    withPrinter(() => new Promise<Outcome>((r) => { finish = r; }));
    const { token } = await openEdited();
    const first = call('office:invoke', win1, token, 'print_document', {});
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    await expect(call('office:invoke', win1, token, 'print_document', {})).rejects.toThrow('Office is already printing a document. Finish or cancel that first.');
    finish('printed');
    await expect(first).resolves.toEqual({});
    finish = undefined as never;
    const again = call('office:invoke', win1, token, 'print_document', {});
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    finish('cancelled');
    await expect(again).resolves.toEqual({});
  });

  it('a PDF that cannot be made says so in words, never a path, and leaves no temp folder', async () => {
    const rig = withPrinter('printed', { failConvert: true });
    const { token } = await openEdited();
    const err = await Promise.resolve(call('office:invoke', win1, token, 'print_document', {})).catch((e: Error) => e);
    expect((err as Error).message).toBe("Office couldn't get this document ready to print.");
    expect(rig.printed).toEqual([]);
    expect((await readdir(path.join(dir, 'base'))).filter((n) => n.startsWith('print-'))).toEqual([]);
  });

  it("never prints another window's document", async () => {
    const rig = withPrinter('printed');
    const { token } = await openEdited();
    await expect(call('office:invoke', win2, token, 'print_document', {})).rejects.toThrow('refused');
    expect(rig.printed).toEqual([]);
  });
});

describe('office:save-copy', () => {
  /** Re-registers with a fake save dialog that answers `target`. */
  function withDialog(target: string | null) {
    const pick = vi.fn(async () => target);
    ipc = fakeIpcMain();
    registerOfficeIpc(ipc, { getSessions: () => registry, available: async () => available, root: path.join(dir, 'addon'), userData: path.join(dir, 'userData'), pickCopyTarget: pick });
    return pick;
  }

  it('changes nothing when the save dialog is cancelled', async () => {
    const pick = withDialog(null);
    const file = await aDocx();
    const r = (await call('office:open', win1, file)) as { token: string };
    await expect(call('office:save-copy', win1, r.token, 'save')).resolves.toEqual({ ok: false, cancelled: true });
    expect(pick).toHaveBeenCalledWith(win1, file);
  });

  it("refuses another window's document without asking where", async () => {
    const pick = withDialog(path.join(dir, 'x.docx'));
    const r = (await call('office:open', win1, await aDocx())) as { token: string };
    await expect(call('office:save-copy', win2, r.token, 'save')).resolves.toEqual({ ok: false, message: 'refused' });
    expect(pick).not.toHaveBeenCalled();
  });

  it('says a copy is not possible before any edited copy exists', async () => {
    withDialog(null);
    const r = (await call('office:open', win1, await aDocx())) as { token: string };
    await expect(call('office:save-copy', win1, r.token, 'check')).resolves.toEqual({ ok: true, possible: false });
  });
});

// Task 8: a window that closes before its last save loses nothing — its document's edits are in
// the recovery journal, and the next open of the file (any window) is offered them back.
describe('a window closed before its last save', () => {
  const copying = vi.fn(async (_root: string, input: string, output: string) => { await copyFile(input, output); });
  beforeEach(() => {
    // As in the app: closing a document waits for its commands and its journal before its temp goes.
    registry = createSessions(path.join(dir, 'base'), { drain: (s) => drainSession(s, 1_000) });
    ipc = fakeIpcMain();
    registerOfficeIpc(ipc, { getSessions: () => registry, available: async () => available, root: path.join(dir, 'addon'), userData: path.join(dir, 'userData'), convert: copying as never });
  });

  it('keeps its edits for the next open of the file', async () => {
    const file = await aDocx();
    const w = fakeSender(9);
    const { token } = (await call('office:open', w, file)) as { token: string };
    await call('office:invoke', w, token, 'open_file', {});
    await call('office:invoke', w, token, 'recovery_begin', { docType: 'word' });
    await call('office:invoke', w, token, 'save_changes', { changes: ['typed'], deleteIndex: null, count: 1 });
    w.emit('destroyed'); // the window went before any save
    await vi.waitFor(async () => {
      const next = (await call('office:open', win1, file)) as { token: string };
      const offered = (await call('office:invoke', win1, next.token, 'recovery_candidates', {})) as Array<{ id: string; name: string }>;
      expect(offered.map((c) => c.name)).toEqual([path.basename(file)]);
    });
  });
});

// Kept versions, through the channels: taken on open and every 10 minutes of saving, listed, and
// restored — also under an open editor, whose later saves must never land on the restored file.
describe('office versions and restore', () => {
  // WHY a copying translator: the real x2t is not in the test tree. Opening copies the file to
  // Editor.bin and saving copies Editor.bin back, so every byte is traceable.
  const copying = vi.fn(async (_root: string, input: string, output: string) => { await copyFile(input, output); });
  const doc = (text: string) => Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), Buffer.from(text)]);
  const userData = () => path.join(dir, 'userData');
  beforeEach(() => {
    ipc = fakeIpcMain();
    registerOfficeIpc(ipc, { getSessions: () => registry, available: async () => available, root: path.join(dir, 'addon'), userData: userData(), convert: copying as never });
  });
  afterEach(() => { vi.useRealTimers(); });

  async function openedIn(sender: ReturnType<typeof fakeSender>) {
    const file = await aDocx();
    const r = (await call('office:open', sender, file)) as { ok: true; token: string };
    await call('office:invoke', sender, r.token, 'open_file', {});
    return { file, token: r.token };
  }
  const saveAs = async (sender: ReturnType<typeof fakeSender>, token: string, bytes: Buffer) => {
    await call('office:invoke', sender, token, 'write_editor_bin', { data: bytes.toString('base64') });
    return call('office:invoke', sender, token, 'save_file', {});
  };

  it('keeps the file as it was opened, and lists it', async () => {
    const { file } = await openedIn(win1);
    const list = (await call('office:versions', win1, file)) as { reason: string; bytes: number }[];
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ reason: 'opened', bytes: (await readFile(MEMO)).length });
  });

  it('keeps one more version per 10 minutes of saving — the file as it was before that save', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const t0 = new Date(2026, 8, 28, 9, 0).getTime();
    vi.setSystemTime(t0);
    const { file, token } = await openedIn(win1);
    await saveAs(win1, token, doc('first'));   // the file before it is the opened one: nothing new
    vi.setSystemTime(t0 + 60_000);
    await saveAs(win1, token, doc('second'));  // within 10 minutes: nothing kept
    vi.setSystemTime(t0 + 11 * 60_000);
    await saveAs(win1, token, doc('third'));   // keeps 'second', the file as this save found it
    const list = (await call('office:versions', win1, file)) as { reason: string; bytes: number }[];
    expect(list.map((v) => v.reason)).toEqual(['autosave', 'opened']);
    expect(list[0].bytes).toBe(doc('second').length);
  });

  // Another program (or the assistant) changes the file while it is open: the next autosave must keep
  // that version before writing over it.
  it('keeps the file as another program left it, at once, when an autosave is about to write over it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const t0 = new Date(2026, 8, 28, 9, 0).getTime();
    vi.setSystemTime(t0);
    const { file, token } = await openedIn(win1);
    await saveAs(win1, token, doc('first'));
    vi.setSystemTime(t0 + 60_000);                        // well inside the 10 minutes
    await writeFile(file, doc('their change from outside, longer than ours'));
    await saveAs(win1, token, doc('second'));
    const list = (await call('office:versions', win1, file)) as { reason: string; bytes: number }[];
    expect(list.map((v) => v.reason)).toEqual(['autosave', 'opened']);   // red before the fix: only 'opened'
    expect(list[0].bytes).toBe(doc('their change from outside, longer than ours').length);
  });

  it('keeps nothing extra when the file is still the one this editor last wrote', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 8, 28, 9, 0).getTime());
    const { file, token } = await openedIn(win1);
    await saveAs(win1, token, doc('first'));
    await saveAs(win1, token, doc('second'));
    await saveAs(win1, token, doc('third'));
    expect(((await call('office:versions', win1, file)) as unknown[]).length).toBe(1);
  });

  it('shows the same versions for a file named through a link', async () => {
    const { file } = await openedIn(win1);
    const link = path.join(dir, 'link.docx');
    await symlink(file, link);
    await expect(call('office:versions', win1, link)).resolves.toHaveLength(1);
  });

  it('restores under an open editor, tells its window, and refuses the old editor\'s saves until it reloads', async () => {
    const w = Object.assign(fakeSender(7), { send: vi.fn() });
    const { file, token } = await openedIn(w);
    const [opened] = (await call('office:versions', w, file)) as { id: string }[];
    await saveAs(w, token, doc('edited'));
    await expect(call('office:restore', w, file, opened.id)).resolves.toEqual({ ok: true });
    expect((await readFile(file)).equals(await readFile(MEMO))).toBe(true);
    expect(w.send).toHaveBeenCalledWith('office:changed', { path: file, token });
    // The editor still holds 'edited': its save must not put it back over the restored file.
    await expect(saveAs(w, token, doc('stale'))).rejects.toThrow('This file was restored from a kept version, so Office is reloading it.');
    expect((await readFile(file)).equals(await readFile(MEMO))).toBe(true);
    // The edited file was kept first, so the restore itself can be taken back.
    const list = (await call('office:versions', w, file)) as { reason: string }[];
    expect(list[0].reason).toBe('before-restore');
    // Once the editor has reloaded the file, it saves again.
    await call('office:invoke', w, token, 'open_file', {});
    await saveAs(w, token, doc('after reload'));
    expect((await readFile(file)).equals(doc('after reload'))).toBe(true);
    w.removeAllListeners();
  });

  // Design §4a: the window is told, so an unmodified document can reload instead of showing old text.
  describe('a change made outside Office to an open file', () => {
    const settle = () => new Promise((r) => setTimeout(r, 1_500));
    const told = (w: { send: ReturnType<typeof vi.fn> }) => w.send.mock.calls.filter((c) => c[0] === 'office:changed');

    it('is pushed to the window, for a write in place and for a replace by rename', async () => {
      const w = Object.assign(fakeSender(11), { send: vi.fn() });
      const { file, token } = await openedIn(w);
      await writeFile(file, doc('their change'));
      await vi.waitFor(() => expect(w.send).toHaveBeenCalledWith('office:changed', { path: file, token, outside: true }), { timeout: 5_000 });
      await call('office:invoke', w, token, 'open_file', {});
      w.send.mockClear();
      await writeFile(`${file}.tmp`, doc('their second change, renamed over it'));
      await fsp.rename(`${file}.tmp`, file);
      await vi.waitFor(() => expect(w.send).toHaveBeenCalledWith('office:changed', { path: file, token, outside: true }), { timeout: 5_000 });
      w.removeAllListeners();
    });

    it('is not pushed for Office\'s own saves', async () => {
      const w = Object.assign(fakeSender(12), { send: vi.fn() });
      const { token } = await openedIn(w);
      await saveAs(w, token, doc('mine'));
      await saveAs(w, token, doc('mine again, longer'));
      // settle (negative assertion): longer than the watcher's quiet period.
      await settle();
      expect(told(w)).toEqual([]);
      w.removeAllListeners();
    });

    it('is not pushed once the document is closed', async () => {
      const w = Object.assign(fakeSender(13), { send: vi.fn() });
      const { file, token } = await openedIn(w);
      await call('office:close', w, token);
      await writeFile(file, doc('their change'));
      // settle (negative assertion): longer than the watcher's quiet period.
      await settle();
      expect(told(w)).toEqual([]);
      w.removeAllListeners();
    });
  });

  it('refuses to restore a file another window is editing, and changes nothing', async () => {
    const { file } = await openedIn(win1);
    const [opened] = (await call('office:versions', win1, file)) as { id: string }[];
    await writeFile(file, doc('newer'));
    await expect(call('office:restore', win2, file, opened.id)).resolves.toEqual({ ok: false, message: 'This file is already open in another window. Close it there, then try again.' });
    expect((await readFile(file)).equals(doc('newer'))).toBe(true);
  });

  it('restores a file no editor has open', async () => {
    const { file, token } = await openedIn(win1);
    const [opened] = (await call('office:versions', win1, file)) as { id: string }[];
    await call('office:close', win1, token);
    await writeFile(file, doc('changed elsewhere'));
    await expect(call('office:restore', win1, file, opened.id)).resolves.toEqual({ ok: true });
    expect((await readFile(file)).equals(await readFile(MEMO))).toBe(true);
  });

  it('says so when the version is no longer kept', async () => {
    const { file } = await openedIn(win1);
    await expect(call('office:restore', win1, file, '2020-01-01T000000.000Z-abcd')).resolves.toEqual({ ok: false, message: 'That version is no longer kept.' });
  });

  it('after a version cannot be kept, waits 10 minutes before trying again instead of on every save', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const t0 = new Date(2026, 8, 28, 9, 0).getTime();
    vi.setSystemTime(t0);
    // The versions folder cannot be made: every snapshot fails.
    await writeFile(path.join(dir, 'userData-blocker'), '');
    ipc = fakeIpcMain();
    const blocked = path.join(dir, 'userData-blocker');
    registerOfficeIpc(ipc, { getSessions: () => registry, available: async () => available, root: path.join(dir, 'addon'), userData: blocked, convert: copying as never });
    const { file, token } = await openedIn(win1);
    const read = vi.spyOn(fsp, 'readFile');
    const readsOfFile = () => read.mock.calls.filter((c) => c[0] === file).length;
    await saveAs(win1, token, doc('first'));        // due: reads the file, the snapshot fails
    expect(readsOfFile()).toBe(1);
    vi.setSystemTime(t0 + 60_000);
    await saveAs(win1, token, doc('second'));       // not due after the failure: the file is not even read
    expect(readsOfFile()).toBe(1);
    vi.setSystemTime(t0 + 11 * 60_000);
    await saveAs(win1, token, doc('third'));        // due again
    expect(readsOfFile()).toBe(2);
    read.mockRestore();
  });

  it('says the versions could not be loaded when their index cannot be read, rather than listing none', async () => {
    const { file } = await openedIn(win1);
    const vdir = versionsDir(userData(), file);
    await rm(path.join(vdir, 'index.json'));
    await mkdir(path.join(vdir, 'index.json'));
    await expect(call('office:versions', win1, file)).rejects.toThrow("Office couldn't load the versions of this file.");
  });

  it("copies an editor's own handed-in bytes without touching the file or the document's working copy", async () => {
    const pickTarget = path.join(dir, 'kept typing.docx');
    ipc = fakeIpcMain();
    registerOfficeIpc(ipc, { getSessions: () => registry, available: async () => available, root: path.join(dir, 'addon'), userData: userData(), convert: copying as never, pickCopyTarget: async () => pickTarget });
    const { file, token } = await openedIn(win1);
    const s = sessions.get(token)!;
    const binBefore = await readFile(path.join(s.temp, 'Editor.bin'));
    const fileBefore = await readFile(file);
    const kept = doc('kept typing');
    await expect(call('office:save-copy', win1, token, 'save', kept.toString('base64'))).resolves.toMatchObject({ ok: true, path: pickTarget });
    expect((await readFile(pickTarget)).equals(kept)).toBe(true);
    expect((await readFile(file)).equals(fileBefore)).toBe(true);
    expect((await readFile(path.join(s.temp, 'Editor.bin'))).equals(binBefore)).toBe(true);
  });

  it('puts the pictures aside at a restore under an open editor, and drops them when that editor is let go', async () => {
    const { file, token } = await openedIn(win1);
    const s = sessions.get(token)!;
    const [opened] = (await call('office:versions', win1, file)) as { id: string }[];
    await call('office:restore', win1, file, opened.id);
    const kept = () => readdir(s.temp).then((n) => n.filter((x) => x.startsWith('media-kept-')));
    expect(await kept()).toHaveLength(1);
    await expect(call('office:save-copy', win1, token, 'release')).resolves.toEqual({ ok: true, released: true });
    expect(await kept()).toEqual([]);
  });

  it("refuses the old editor's bytes as the document's working copy after a restore, until it reloads", async () => {
    const { file, token } = await openedIn(win1);
    const [opened] = (await call('office:versions', win1, file)) as { id: string }[];
    await expect(call('office:restore', win1, file, opened.id)).resolves.toEqual({ ok: true });
    await expect(call('office:invoke', win1, token, 'write_editor_bin', { data: doc('stale').toString('base64') }))
      .rejects.toThrow('This file was restored from a kept version, so Office is reloading it.');
  });
});

// A copy made from a kept editor's bytes after a restore (the editor kept its typing): with the
// REAL translator, so the pictures the old document's bytes refer to must still be found.
describe.skipIf(!HAS_ADDON)('a copy from kept typing after a restore, with the bundled x2t', () => {
  it('keeps the old document\'s picture even after the file was restored to one without it and reopened', async () => {
    const target = path.join(dir, 'kept copy.docx');
    ipc = fakeIpcMain();
    registerOfficeIpc(ipc, { getSessions: () => registry, available: async () => true, root: ADDON, userData: path.join(dir, 'userData'), pickCopyTarget: async () => target });
    const file = path.join(dir, 'pictures.docx');
    await copyFile(PICTURE, file);
    const w = Object.assign(fakeSender(9), { send: vi.fn() });
    const { token } = (await call('office:open', w, file)) as { token: string };
    const kept = (await call('office:invoke', w, token, 'open_file', {})) as string; // the editor's bytes
    // A kept version without the picture, restored while the editor still holds the old document.
    const plain = await snapshot(path.join(dir, 'userData'), file, 'autosave', await readFile(MEMO));
    await expect(call('office:restore', w, file, plain!.id)).resolves.toEqual({ ok: true });
    // Another editor of the same document reloads the restored file (its pictures: none).
    await call('office:invoke', w, token, 'open_file', {});
    await expect(call('office:save-copy', w, token, 'save', kept)).resolves.toMatchObject({ ok: true, path: target });
    const copy = await readFile(target);
    expect(copy.includes('word/media/')).toBe(true);
    // The restored file itself is the plain version.
    expect((await readFile(file)).equals(await readFile(MEMO))).toBe(true);
    w.removeAllListeners();
  }, X2T_WARMUP_BUDGET_MS);

  it('refuses a handed-in editor copy that is not text, never falling back to the working copy', async () => {
    const w = Object.assign(fakeSender(10), { send: vi.fn() });
    const file = path.join(dir, 'p2.docx');
    await copyFile(PICTURE, file);
    const { token } = (await call('office:open', w, file)) as { token: string };
    await expect(call('office:save-copy', w, token, 'save', 42)).resolves.toEqual({ ok: false, message: 'refused' });
    w.removeAllListeners();
  });
});

// Office Home's row actions: rename, make a copy, remove from Recent.
describe('Home row actions', () => {
  const recentOf = async () => (await call('office:status', win1, null) as { recent: OfficeFile[] }).recent;
  /** Open a file (so it is in Recent and has a kept version), then close it so it can be renamed. */
  async function openedAndClosed(name = 'memo.docx') {
    const file = await aDocx(name);
    const r = (await call('office:open', win1, file)) as { token: string };
    await call('office:close', win1, r.token);
    // WHY seeded by hand: the "opened" version is kept by open_file, which needs the real converter.
    await snapshot(path.join(dir, 'userData'), file, 'opened', await readFile(file));
    await vi.waitFor(async () => expect((await recentOf()).some((f) => f.path === file)).toBe(true));
    return file;
  }

  it('renames a file, keeps its place in Recent and carries its kept versions to the new name', async () => {
    const other = await aDocx('other.docx');
    await call('office:open', win1, other);
    const file = await openedAndClosed();
    const before = (await call('office:versions', win1, file)) as unknown[];
    expect(before.length).toBeGreaterThan(0);
    const r = (await call('office:rename', win1, file, 'Plan.docx')) as { ok: boolean; file: OfficeFile };
    expect(r).toMatchObject({ ok: true, file: { name: 'Plan.docx', path: path.join(dir, 'Plan.docx') } });
    expect(existsSync(file)).toBe(false);
    expect(existsSync(path.join(dir, 'Plan.docx'))).toBe(true);
    // Recent: same row (first), new name.
    const list = await recentOf();
    expect(list.map((f) => f.name)).toEqual(['Plan.docx', 'other.docx']);
    // History follows the file; the old key is empty.
    expect(((await call('office:versions', win1, path.join(dir, 'Plan.docx'))) as unknown[]).length).toBe(before.length);
    expect(existsSync(versionsDir(path.join(dir, 'userData'), file))).toBe(false);
  });

  it('refuses a name that is taken, and leaves both files as they were', async () => {
    const file = await openedAndClosed();
    await writeFile(path.join(dir, 'Taken.docx'), 'someone else');
    await expect(call('office:rename', win1, file, 'Taken.docx')).resolves.toEqual({ ok: false, message: 'A file with that name is already in this folder.' });
    expect(await readFile(path.join(dir, 'Taken.docx'), 'utf8')).toBe('someone else');
    expect(existsSync(file)).toBe(true);
  });

  it.each([
    ['a/b.docx', "A file name can't contain / or \\."],
    ['a\\b.docx', "A file name can't contain / or \\."],
    ['', 'Type a name for this file.'],
    ['  ..  ', 'Type a name for this file.'],
    ['what?.docx', `A file name can't contain any of these: < > : " | ? *`],
    ['bad.docx ', "A file name can't end with a space or a period."],
    ['bad.docx.', "A file name can't end with a space or a period."],
    ['CON.docx', '"CON" is a name your computer keeps for itself. Pick another.'],
    ['lpt3.docx', '"lpt3" is a name your computer keeps for itself. Pick another.'],
    ['x'.repeat(260) + '.docx', 'That name is too long.'],
    ['memo.xlsx', 'The file type has to stay .docx.'],
    ['memo', 'The file type has to stay .docx.'],
  ])('refuses the name %j with a specific sentence', async (name, message) => {
    const file = await openedAndClosed();
    await expect(call('office:rename', win1, file, name)).resolves.toEqual({ ok: false, message });
    expect(existsSync(file)).toBe(true);
  });

  it('will not rename a file that is open in Office', async () => {
    const file = await aDocx();
    await call('office:open', win1, file);
    const t0 = Date.now();
    await expect(call('office:rename', win1, file, 'Plan.docx')).resolves.toEqual({ ok: false, message: 'Close this file in Office first, then rename it.' });
    // An open tab is refused at once; only a tab still closing is waited for.
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(existsSync(file)).toBe(true);
  });

  it('refuses after waiting when Office still holds the file (a close that never finishes)', async () => {
    const file = await aDocx();
    registry = { ...sessions, byPath: () => undefined, inUse: () => true } as unknown as typeof sessions;
    await expect(call('office:rename', win1, file, 'Plan.docx')).resolves.toEqual({ ok: false, message: 'Close this file in Office first, then rename it.' });
    expect(existsSync(file)).toBe(true);
  }, 15_000);

  it('renames a file whose tab was only just closed, once its last save has drained', async () => {
    const file = await aDocx();
    const r = (await call('office:open', win1, file)) as { token: string };
    const closing = call('office:close', win1, r.token);
    await expect(call('office:rename', win1, file, 'Plan.docx')).resolves.toMatchObject({ ok: true });
    await closing;
  });

  it('renames only the case of a name (the same file) when that is all that changes', async () => {
    const file = await openedAndClosed('memo.docx');
    await expect(call('office:rename', win1, file, 'MEMO.docx')).resolves.toMatchObject({ ok: true, file: { name: 'MEMO.docx' } });
    expect(await readdir(dir)).toContain('MEMO.docx');
    expect(await readdir(dir)).not.toContain('memo.docx');
  });

  it('says the file cannot be found when it is gone', async () => {
    await expect(call('office:rename', win1, path.join(dir, 'gone.docx'), 'New.docx')).resolves.toEqual({ ok: false, message: "Office can't find this file." });
  });

  it('moves a crash-recovery journal (and its recorded path) to the new name', async () => {
    const { keepRecoveryIn } = await import('../../src/main/office/office-recovery');
    const file = await openedAndClosed();
    const root = path.join(dir, 'userData', 'office-recovery');
    keepRecoveryIn(path.join(dir, 'userData'));
    const { createHash } = await import('node:crypto');
    const key = (f: string) => createHash('sha256').update(f).digest('hex').slice(0, 32);
    await mkdir(path.join(root, key(file) + '.held'), { recursive: true });
    await writeFile(path.join(root, key(file) + '.held', 'info.json'), JSON.stringify({ path: file }));
    await call('office:rename', win1, file, 'Plan.docx');
    const next = path.join(dir, 'Plan.docx');
    const info = JSON.parse(await readFile(path.join(root, key(next) + '.held', 'info.json'), 'utf8'));
    expect(info.path).toBe(next);
    expect(existsSync(path.join(root, key(file) + '.held'))).toBe(false);
  });

  it('refuses to rename a file that is not an Office file', async () => {
    await writeFile(path.join(dir, 'notes.txt'), 'x');
    await expect(call('office:rename', win1, path.join(dir, 'notes.txt'), 'other.txt')).resolves.toEqual({ ok: false, message: "Office can't find this file." });
    expect(existsSync(path.join(dir, 'notes.txt'))).toBe(true);
  });

  it('refuses to rename a link whose target is not an Office file', async () => {
    await writeFile(path.join(dir, 'notes.txt'), 'x');
    await symlink(path.join(dir, 'notes.txt'), path.join(dir, 'report.docx'));
    await expect(call('office:rename', win1, path.join(dir, 'report.docx'), 'other.docx')).resolves.toEqual({ ok: false, message: "Office can't find this file." });
    expect((await fsp.lstat(path.join(dir, 'report.docx'))).isSymbolicLink()).toBe(true);
  });

  it('renames a symbolic link, not the file it points to, and history stays with the real file', async () => {
    const real = await openedAndClosed('q3.docx');
    const link = path.join(dir, 'report.docx');
    await symlink(real, link);
    const before = (await call('office:versions', win1, real)) as unknown[];
    const r = (await call('office:rename', win1, link, 'Q3 report.docx')) as { ok: boolean; file: OfficeFile };
    expect(r).toMatchObject({ ok: true, file: { name: 'Q3 report.docx', path: path.join(dir, 'Q3 report.docx') } });
    expect(existsSync(real)).toBe(true);
    expect(existsSync(link)).toBe(false);
    expect((await fsp.lstat(path.join(dir, 'Q3 report.docx'))).isSymbolicLink()).toBe(true);
    // Recent is keyed by the real file, which did not change.
    expect((await recentOf()).map((f) => f.name)).toEqual(['q3.docx']);
    expect(((await call('office:versions', win1, path.join(dir, 'Q3 report.docx'))) as unknown[]).length).toBe(before.length);
  });

  it('will not rename a link while its real file is open in Office', async () => {
    const real = await aDocx('q3.docx');
    await symlink(real, path.join(dir, 'report.docx'));
    await call('office:open', win1, real);
    await expect(call('office:rename', win1, path.join(dir, 'report.docx'), 'x.docx')).resolves.toEqual({ ok: false, message: 'Close this file in Office first, then rename it.' });
  });

  it('copies a link as a regular file beside the link, named after it', async () => {
    const real = await aDocx('q3.docx');
    await symlink(real, path.join(dir, 'report.docx'));
    const r = (await call('office:duplicate', win1, path.join(dir, 'report.docx'))) as { ok: true; file: OfficeFile };
    expect(r.file.name).toBe('report (copy).docx');
    expect((await fsp.lstat(r.file.path)).isSymbolicLink()).toBe(false);
    expect((await readFile(r.file.path)).equals(await readFile(real))).toBe(true);
  });

  it('keeps the renamed file\'s history when a stale history already sits at the new name, and ages the stale one out', async () => {
    const userData = path.join(dir, 'userData');
    const file = await openedAndClosed();
    const newPath = path.join(dir, 'Plan.docx');
    await snapshot(userData, newPath, 'opened', Buffer.from('PK\x03\x04 stale history of a deleted file'));
    const before = ((await call('office:versions', win1, file)) as { id: string }[]).map((v) => v.id);
    await call('office:rename', win1, file, 'Plan.docx');
    expect(((await call('office:versions', win1, newPath)) as { id: string }[]).map((v) => v.id)).toEqual(before);
    const stale = (await readdir(path.join(userData, 'office-versions'))).filter((n) => n.includes('.stale-'));
    expect(stale).toHaveLength(1);
    // The normal tidy-up removes it once its versions are old enough.
    await pruneAll(userData, new Date(Date.now() + 90 * 86_400_000));
    expect((await readdir(path.join(userData, 'office-versions'))).filter((n) => n.includes('.stale-'))).toEqual([]);
  });

  it('moves a recovery journal aside-safely: the path is rewritten, and one already at the new name is kept aside', async () => {
    const { keepRecoveryIn } = await import('../../src/main/office/office-recovery');
    const { createHash } = await import('node:crypto');
    const key = (f: string) => createHash('sha256').update(f).digest('hex').slice(0, 32);
    const file = await openedAndClosed();
    const next = path.join(dir, 'Plan.docx');
    const root = path.join(dir, 'userData', 'office-recovery');
    keepRecoveryIn(path.join(dir, 'userData'));
    for (const [f, tag] of [[file, 'mine'], [next, 'other']] as const) {
      await mkdir(path.join(root, key(f)), { recursive: true });
      await writeFile(path.join(root, key(f), 'info.json'), JSON.stringify({ path: f, tag }));
    }
    await call('office:rename', win1, file, 'Plan.docx');
    const info = JSON.parse(await readFile(path.join(root, key(next), 'info.json'), 'utf8'));
    expect(info).toMatchObject({ path: next, tag: 'mine' });
    const aside = (await readdir(root)).filter((n) => n.includes('.stale-'));
    expect(aside).toHaveLength(1);
    expect(JSON.parse(await readFile(path.join(root, aside[0], 'info.json'), 'utf8')).tag).toBe('other');
  });

  it('makes copies beside the file: (copy), (copy 2), (copy 3), never over an existing file', async () => {
    const file = await aDocx();
    const names: string[] = [];
    for (let i = 0; i < 3; i++) {
      const r = (await call('office:duplicate', win1, file)) as { ok: true; file: OfficeFile };
      expect(r.ok).toBe(true);
      names.push(r.file.name);
    }
    expect(names).toEqual(['memo (copy).docx', 'memo (copy 2).docx', 'memo (copy 3).docx']);
    expect((await readFile(path.join(dir, 'memo (copy 2).docx'))).equals(await readFile(file))).toBe(true);
  });

  // Home lists only Recent and the current project, so a copy made elsewhere must go into Recent to be seen at all.
  it('puts the copy in Recent before it answers, so it shows on Home wherever it is', async () => {
    const file = await aDocx();
    const r = (await call('office:duplicate', win1, file)) as { ok: true; file: OfficeFile };
    const status = (await call('office:status', win1, null)) as { recent: OfficeFile[] };
    expect(status.recent.map((f) => f.path)).toEqual([r.file.path]);
  });

  it('skips a copy name already taken by another file without touching it', async () => {
    const file = await aDocx();
    await writeFile(path.join(dir, 'memo (copy).docx'), 'precious');
    const r = (await call('office:duplicate', win1, file)) as { ok: true; file: OfficeFile };
    expect(r.file.name).toBe('memo (copy 2).docx');
    expect(await readFile(path.join(dir, 'memo (copy).docx'), 'utf8')).toBe('precious');
  });

  it('removes a file from Recent only, leaving the file itself, even when the file is gone', async () => {
    const file = await openedAndClosed();
    await call('office:forget-recent', win1, file);
    expect(await recentOf()).toEqual([]);
    expect(existsSync(file)).toBe(true);
    // A gone file is matched by its stored path.
    const second = await openedAndClosed('b.docx');
    await rm(second);
    await call('office:forget-recent', win1, second);
    expect(await readFile(path.join(dir, 'userData', 'office-recent.json'), 'utf8')).not.toContain('b.docx');
  });
});
