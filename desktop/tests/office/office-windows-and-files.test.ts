import { EventEmitter } from 'node:events';
import { existsSync, promises as fsp } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// WHY mocked: office-commands imports the project watcher (chokidar and the artifact store); these tests
// only drive the channels in front of it.
vi.mock('../../src/main/artifacts/project-watcher', () => ({ noteOwnWrite: vi.fn() }));
// WHY wrapped: the real logger still runs; some tests read what was logged.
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
import { phoneWindows } from '../../src/main/office/office-phone-door';
import { keepRecoveryIn } from '../../src/main/office/office-recovery';
import { createSessions } from '../../src/main/office/office-sessions';
import { pruneAll, snapshot, versionsDir } from '../../src/main/office/versions';
import { ADDON_ROOT, b64, deferred, failure, fakeDoc, HAS_ADDON, MEMO, PICTURE, X2T_WARMUP_BUDGET_MS, ZIP_HEAD } from '../helpers/office-engine';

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

/** A window: an id, the events Electron's WebContents emits, and a `send` to hear what it is told. */
const fakeSender = (id: number) => Object.assign(new EventEmitter(), { id, send: vi.fn() });
type Sender = ReturnType<typeof fakeSender>;

let dir: string;
let userData: string;
let sessions: ReturnType<typeof createSessions>;
let ipc: ReturnType<typeof fakeIpcMain>;
let registry: ReturnType<typeof createSessions> | null;
let available: boolean;
const win1 = fakeSender(1);
const win2 = fakeSender(2);

const call = (ch: string, sender: Sender, ...args: unknown[]) => Promise.resolve(ipc.handlers.get(ch)!({ sender }, ...args));
const invoke = (sender: Sender, token: string, command: string, args: unknown = {}) => call('office:invoke', sender, token, command, args);

/** (Re-)register the channels on a fresh fake ipcMain, with extra options (fake dialogs, translator, walk). */
function register(extra: Record<string, unknown> = {}) {
  ipc = fakeIpcMain();
  registerOfficeIpc(ipc, { getSessions: () => registry, available: async () => available, root: path.join(dir, 'addon'), userData, ...extra } as never);
}

beforeEach(async () => {
  // WHY realpath: on some systems the temp folder is itself behind a link (macOS /var), and the session path is the real one.
  dir = await realpath(await mkdtemp(path.join(tmpdir(), 'office-windows-')));
  userData = path.join(dir, 'userData');
  sessions = createSessions(path.join(dir, 'base'));
  registry = sessions;
  available = true;
  register();
  vi.mocked(log).mockClear();
});
afterEach(async () => {
  for (const w of [win1, win2]) { w.removeAllListeners(); w.send.mockClear(); }
  vi.useRealTimers();
  vi.restoreAllMocks();
  await recentIdle();
  await rm(dir, { recursive: true, force: true, maxRetries: 3 });
});

/** Open a document through the real channel and return its token. */
const openTok = async (sender: Sender, file: string) => (await call('office:open', sender, file)) as { token: string; origin: string };
async function aDocx(name = 'memo.docx'): Promise<string> {
  const file = path.join(dir, name);
  await copyFile(MEMO, file);
  return file;
}
const statusOf = (sender: Sender = win1, root: unknown = null) => call('office:status', sender, root) as Promise<{ available: boolean; recent: OfficeFile[]; project: { name: string; files: Array<{ name: string }> } | null }>;
const messageOf = async (p: Promise<unknown>) => {
  const r = (await p) as { ok: boolean; message?: string };
  expect(r.ok).toBe(false);
  return r.message!;
};

describe('opening a document in a window', () => {
  it('registers every channel (clearing each first, so a reload can register again) and opens on an unguessable origin', async () => {
    const all = ['office:status', 'office:create', 'office:pick', 'office:open', 'office:invoke', 'office:close', 'office:versions', 'office:restore', 'office:save-copy', 'office:rename', 'office:duplicate', 'office:forget-recent'];
    expect([...ipc.handlers.keys()].sort()).toEqual([...all].sort());
    expect([...ipc.removed].sort()).toEqual([...all].sort());
    expect(() => registerOfficeIpc(ipc, { getSessions: () => registry, available: async () => true, root: dir, userData: dir })).not.toThrow();
    const { token, origin } = await openTok(win1, await aDocx());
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

  it('tells apart a file that is gone, one of an unsupported kind, one open in another window, and a build without Office', async () => {
    await writeFile(path.join(dir, 'notes.odt'), 'not really a document');
    const file = await aDocx();
    await call('office:open', win1, file);
    const gone = await messageOf(call('office:open', win1, path.join(dir, 'gone.docx')));
    const unsupported = await messageOf(call('office:open', win1, path.join(dir, 'notes.odt')));
    // A path that is not absolute is refused with the catch-all answer: a missing file must say something more specific.
    const catchAll = await messageOf(call('office:open', win1, 'relative.docx'));
    const elsewhere = await messageOf(call('office:open', win2, file));
    registry = null;
    const noRegistry = await messageOf(call('office:open', win1, file));
    expect((await statusOf()).available).toBe(false);
    registry = sessions;
    available = false;
    // No add-on reads the same as no registry: Office is not in this build.
    expect(await messageOf(call('office:open', win1, file))).toBe(noRegistry);
    expect(new Set([gone, unsupported, elsewhere, noRegistry, catchAll]).size).toBe(5);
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

  it('gives one editor per file, however it is named or raced, and a window that closed meanwhile leaves nothing behind', async () => {
    const file = await aDocx();
    const link = path.join(dir, 'link-to-memo.docx');
    await symlink(file, link);
    const [x, y] = (await Promise.all([call('office:open', win1, file), call('office:open', win1, file)])) as { token: string }[];
    const viaLink = await openTok(win1, link);
    expect(y.token).toBe(x.token);
    expect(viaLink.token).toBe(x.token);
    expect(sessions.get(x.token)?.path).toBe(file);
    const other = await aDocx('other.docx');
    const gone = Object.assign(fakeSender(3), { isDestroyed: () => true });
    await expect(call('office:open', gone, other)).resolves.toMatchObject({ ok: false });
    await vi.waitFor(() => expect(sessions.byPath(other)).toBeUndefined());
  });
});

describe('who may talk to a document', () => {
  it('answers only the window that opened it, only for real commands, and refuses anything else', async () => {
    const { token } = await openTok(win1, await aDocx());
    await expect(invoke(win1, token, 'get_current_path')).resolves.toBe('memo.docx');
    await expect(invoke(win2, token, 'get_current_path')).rejects.toThrow('refused');
    await expect(invoke(win1, token, 'read_any_file', { path: '/etc/passwd' })).rejects.toThrow('refused');
    await expect(call('office:invoke', win1, { token }, 'get_current_path', {})).rejects.toThrow('refused');
    await expect(call('office:invoke', win1, token, ['get_current_path'], {})).rejects.toThrow('refused');
    // Another window may not close it either.
    await call('office:close', win2, token);
    expect(sessions.get(token)).toBeDefined();
  });

  it('remembers only the editor settings keys a document changed, and only from the window that opened it', async () => {
    const { token } = await openTok(win1, await aDocx());
    await expect(invoke(win1, token, 'save_editor_settings', { settings: { 'de-settings-unit': '1', 'guest-username': 'someone', 'ui-theme-id': 'x' } })).resolves.toBeNull();
    await expect(invoke(win2, token, 'save_editor_settings', { settings: { 'de-settings-unit': '2' } })).rejects.toThrow('refused');
    expect(await readEditorSettings(userData)).toEqual({ 'de-settings-unit': '1' });
  });
});

describe('closing documents', () => {
  it('keeps a document open until every place in the window that opened it has closed it, and ignores stray closes', async () => {
    const file = await aDocx();
    const tab = await openTok(win1, file);
    const panel = await openTok(win1, file);
    expect(panel.token).toBe(tab.token);
    const b = await openTok(win1, await aDocx('b.docx'));
    const other = await openTok(win2, await aDocx('c.docx'));
    await call('office:close', win1, tab.token);
    await expect(invoke(win1, tab.token, 'get_current_path')).resolves.toBe('memo.docx');
    await call('office:close', win1, panel.token);
    expect(sessions.get(tab.token)).toBeUndefined();
    await expect(invoke(win1, tab.token, 'get_current_path')).rejects.toThrow('refused');
    // Stray extra closes, even with the file open again under a new token, touch nothing else.
    await call('office:close', win1, tab.token);
    const again = await openTok(win1, file);
    await call('office:close', win1, tab.token);
    for (const t of [again, b, other]) expect(sessions.get(t.token)).toBeDefined();
  });

  it.each([
    ['its window is destroyed', (w: Sender) => w.emit('destroyed')],
    ['its renderer dies without destroying the window', (w: Sender) => w.emit('render-process-gone', {}, { reason: 'crashed' })],
    ['its window navigates the main page', (w: Sender) => w.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })],
  ])('closes a document opened twice, whatever the count, when %s', async (_name, release) => {
    const file = await aDocx();
    const { token } = await openTok(win1, file);
    await call('office:open', win1, file);
    const other = await openTok(win2, await aDocx('other.docx'));
    // An iframe navigation is not a page change.
    win1.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false });
    expect(sessions.get(token)).toBeDefined();
    release(win1);
    await vi.waitFor(() => expect(sessions.get(token)).toBeUndefined());
    expect(sessions.get(other.token)).toBeDefined();
    // A fresh open after that starts from a count of one again, and the file is free for another window.
    const again = await openTok(win1, file);
    await call('office:close', win1, again.token);
    expect(sessions.get(again.token)).toBeUndefined();
    await expect(call('office:open', win2, file)).resolves.toMatchObject({ ok: true });
  });

  it('keeps the edits of a window that closed before its last save for the next open of the file', async () => {
    registry = createSessions(path.join(dir, 'base'), { drain: (s) => drainSession(s, 1_000) });
    register({ convert: async (_r: string, input: string, output: string) => { await copyFile(input, output); } });
    const file = await aDocx();
    const w = fakeSender(9);
    const { token } = await openTok(w, file);
    await invoke(w, token, 'open_file');
    await invoke(w, token, 'recovery_begin', { docType: 'word' });
    await invoke(w, token, 'save_changes', { changes: ['typed'], deleteIndex: null, count: 1 });
    w.emit('destroyed'); // the window went before any save
    await vi.waitFor(async () => {
      const next = await openTok(win1, file);
      const offered = (await invoke(win1, next.token, 'recovery_candidates')) as Array<{ name: string }>;
      expect(offered.map((c) => c.name)).toEqual([path.basename(file)]);
    });
  });
});

describe('the start screen', () => {
  let templates: string;
  let documents: string;
  let picked: OfficeFile | null;
  let pickedBy: unknown[];
  beforeEach(async () => {
    // Stand-in templates (a real .docx for the document, so opening one works).
    templates = path.join(dir, 'addon', 'templates');
    await mkdir(templates, { recursive: true });
    await copyFile(MEMO, path.join(templates, 'blank.docx'));
    await writeFile(path.join(templates, 'blank.xlsx'), 'xlsx template');
    documents = path.join(dir, 'Documents');
    await mkdir(documents);
    picked = null;
    pickedBy = [];
    register({ documents, pickFile: async (sender: unknown) => { pickedBy.push(sender); return picked; } });
  });
  const plan = async (name = 'garden') => {
    const project = path.join(dir, name);
    await mkdir(path.join(project, 'plans'), { recursive: true });
    await copyFile(MEMO, path.join(project, 'plans', 'Plan.docx'));
    await writeFile(path.join(project, 'readme.txt'), 'x');
    return project;
  };

  it('lists Recent only for files that really opened, the focused project\'s Office files, and nothing when Office is unavailable', async () => {
    expect(await statusOf()).toEqual({ available: true, recent: [], project: null });
    const file = await aDocx();
    await writeFile(path.join(dir, 'notes.txt'), 'x');
    await call('office:open', win1, path.join(dir, 'notes.txt'));
    await call('office:open', win1, path.join(dir, 'gone.docx'));
    expect((await statusOf()).recent).toEqual([]);
    await call('office:open', win1, file);
    // Added without holding up the open, so it lands just after.
    const recent = await vi.waitFor(async () => {
      const r = (await statusOf()).recent;
      expect(r).toHaveLength(1);
      return r;
    });
    expect(recent[0]).toMatchObject({ path: file, name: 'memo.docx', kind: 'document', folder: path.basename(dir) });
    const project = (await statusOf(win1, await plan())).project!;
    expect(project.name).toBe('garden');
    expect(project.files.map((f) => f.name)).toEqual(['Plan.docx']);
    for (const root of [null, path.join(dir, 'gone'), 'relative/folder', 42]) expect((await statusOf(win1, root)).project).toBeNull();
    available = false;
    expect(await statusOf(win1, project.name)).toEqual({ available: false, recent: [], project: null });
  });

  it('shares one walk between overlapping requests for a folder, and sees a file made while a walk was still running', async () => {
    const project = await plan();
    vi.mocked(startWalk).mockClear();
    await statusOf();
    expect(startWalk).not.toHaveBeenCalled(); // Recent alone walks nothing
    const [a, b] = await Promise.all([statusOf(win1, project), statusOf(win2, project)]);
    expect(startWalk).toHaveBeenCalledTimes(1);
    expect(a.project!.files).toHaveLength(1);
    expect(b.project!.files).toHaveLength(1);
    await statusOf(win1, project); // once it has answered, the next showing walks again
    expect(startWalk).toHaveBeenCalledTimes(2);
    // The first walk's first folder read is held until the test lets it go.
    let hold = true;
    const gate = deferred();
    const walkFs = {
      opendir: async (d: string) => { if (hold) { hold = false; await gate.promise; } return fsp.opendir(d); },
      stat: (p: string) => fsp.stat(p),
    };
    register({ documents, walkFs });
    const first = statusOf(win1, project);
    await vi.waitFor(() => expect(hold).toBe(false));
    const made = (await call('office:create', win1, 'document', project)) as { ok: boolean };
    expect(made.ok).toBe(true);
    expect((await statusOf(win1, project)).project!.files.map((f) => f.name).sort()).toEqual(['Plan.docx', 'Untitled document.docx']);
    gate.resolve();
    await first;
  });

  it('starts only one walk of a folder that never answers, and at most two walks at once', async () => {
    const hung = { opendir: () => new Promise<never>(() => {}), stat: (p: string) => fsp.stat(p) };
    register({ walkFs: hung, walkDeadlineMs: 20 });
    const [a, b, c] = ['a', 'b', 'c'].map((n) => path.join(dir, n));
    for (const f of [a, b, c]) await mkdir(f);
    vi.mocked(startWalk).mockClear();
    for (let i = 0; i < 3; i++) expect((await statusOf(win1, a)).project!.files).toEqual([]); // answered at the deadline with nothing
    expect(startWalk).toHaveBeenCalledTimes(1);
    await statusOf(win1, b);
    expect(startWalk).toHaveBeenCalledTimes(2);
    // Two walks are stuck: a third folder gets an empty list, and no third walk starts.
    expect((await statusOf(win1, c)).project).toEqual({ name: 'c', files: [], partial: 'reading' });
    expect(startWalk).toHaveBeenCalledTimes(2);
  });

  // A cut-short list must not pass for the whole project.
  it('marks a list that is still being read, and hands the finished one to the next ask without reading again', async () => {
    const project = await plan();
    const gate = deferred();
    const walkFs = { opendir: async (d: string) => { await gate.promise; return fsp.opendir(d); }, stat: (p: string) => fsp.stat(p) };
    register({ walkFs, walkDeadlineMs: 20 });
    vi.mocked(startWalk).mockClear();
    expect((await statusOf(win1, project)).project).toMatchObject({ files: [], partial: 'reading' });
    gate.resolve();
    await vi.mocked(startWalk).mock.results[0].value.done;
    const next = (await statusOf(win1, project)).project!;
    expect(next.files.map((f) => f.name)).toEqual(['Plan.docx']);
    expect(next).not.toHaveProperty('partial');
    expect(startWalk).toHaveBeenCalledTimes(1);
  });

  it('marks a list that was cut because the project is too large', async () => {
    const project = path.join(dir, 'big');
    await mkdir(project);
    for (let i = 0; i < 51; i++) await writeFile(path.join(project, `f${i}.docx`), 'x');
    const list = (await statusOf(win1, project)).project!;
    expect(list.files).toHaveLength(50);
    expect(list).toMatchObject({ partial: 'capped' });
  });

  it('creates a new document in the focused project (numbering a second one), in Documents when none is focused, and makes Documents when missing', async () => {
    const project = path.join(dir, 'garden');
    await mkdir(project);
    const made = (await call('office:create', win1, 'document', project)) as { ok: true; file: OfficeFile };
    expect(made).toMatchObject({ ok: true, file: { kind: 'document', folder: 'garden' } });
    expect(path.dirname(made.file.path)).toBe(project);
    expect(await call('office:open', win1, made.file.path)).toMatchObject({ ok: true });
    const again = (await call('office:create', win1, 'document', project)) as { file: { name: string } };
    expect(again.file.name).not.toBe(made.file.name);
    const sheet = (await call('office:create', win1, 'spreadsheet', null)) as { file: { path: string } };
    expect(path.dirname(sheet.file.path)).toBe(documents);
    expect(await readFile(sheet.file.path, 'utf8')).toBe('xlsx template');
    await rm(documents, { recursive: true });
    const regained = (await call('office:create', win1, 'document', null)) as { file: { path: string } };
    expect(await readdir(documents)).toEqual([path.basename(regained.file.path)]);
  });

  it('refuses to create an unknown kind, in a folder that is gone, in a protected folder, or when Office is unavailable — each for its own reason, creating nothing', async () => {
    const ssh = path.join(dir, '.ssh'); // any folder named .ssh is protected — a temp one, never the real one
    await mkdir(ssh);
    const reasons = [
      await messageOf(call('office:create', win1, 'drawing', null)),
      await messageOf(call('office:create', win1, 'document', path.join(dir, 'gone'))),
      await messageOf(call('office:create', win1, 'document', ssh)),
    ];
    available = false;
    reasons.push(await messageOf(call('office:create', win1, 'document', null)));
    expect(new Set(reasons).size).toBe(4);
    expect(await readdir(ssh)).toEqual([]);
    expect(await readdir(documents)).toEqual([]);
  });

  it("opens the system picker for the asking window, answers null when cancelled or unavailable, and answers the picked file", async () => {
    await expect(call('office:pick', win1)).resolves.toBeNull();
    expect(pickedBy).toEqual([win1]);
    const f: OfficeFile = { path: await aDocx(), name: 'memo.docx', kind: 'document', folder: path.basename(dir), at: 'now' };
    picked = f;
    await expect(call('office:pick', win1)).resolves.toEqual(f);
    available = false;
    pickedBy = [];
    await expect(call('office:pick', win1)).resolves.toBeNull();
    expect(pickedBy).toEqual([]);
  });
});

describe('the editor asks for a file or save dialog', () => {
  // bridge.js's own picture filter, plus its "All files".
  const PICS = [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'bmp', 'svg', 'ico', 'tif', 'tiff', 'webp'] }, { name: 'All files', extensions: ['*'] }];
  const open = async () => (await openTok(win1, await aDocx())).token;

  it('shows the file dialog for the asking window and answers handles, never folders; a cancelled one answers null', async () => {
    const pick = vi.fn(async () => [path.join(dir, 'pics', 'cat.png'), path.join(dir, 'pics', 'dog.jpg')] as string[] | null);
    register({ pickEditorFiles: pick });
    const token = await open();
    const filters = [{ name: 'Images', extensions: ['png'] }];
    const many = (await invoke(win1, token, 'open_dialog', { multiple: true, filters })) as string[];
    expect(pick).toHaveBeenCalledWith(win1, { multiple: true, filters });
    expect(many[0]).toMatch(/^yc-picked\/[0-9a-f]{32}\/cat\.png$/);
    expect(many[1].endsWith('/dog.jpg')).toBe(true);
    expect(JSON.stringify(many)).not.toContain(dir);
    expect(typeof (await invoke(win1, token, 'open_dialog', { multiple: false, filters: PICS }))).toBe('string');
    pick.mockResolvedValue(null);
    await expect(invoke(win1, token, 'open_dialog', { filters: PICS })).resolves.toBeNull();
  });

  it('keeps a failing dialog\'s error out of the frame and the log text (its kind and code survive), and never shows one for another window', async () => {
    const pick = vi.fn(async () => { throw Object.assign(new Error('GTK failed at /home/secret/folder'), { code: 'EACCES' }); });
    register({ pickEditorFiles: pick, pickSaveTarget: pick });
    const token = await open();
    await expect(invoke(win1, token, 'open_dialog', { filters: PICS })).resolves.toBeNull();
    await expect(invoke(win1, token, 'save_dialog', {})).resolves.toBeNull();
    const logged = vi.mocked(log).mock.calls.filter((c) => String(c[2]).includes('dialog failed'));
    expect(logged).toHaveLength(2);
    expect(JSON.stringify(logged)).not.toContain('/home/secret');
    for (const l of logged) expect(l[3]).toEqual({ kind: 'Error', code: 'EACCES' });
    pick.mockClear();
    await expect(invoke(win2, token, 'open_dialog', { filters: PICS })).rejects.toThrow('refused');
    await expect(invoke(win2, token, 'save_dialog', {})).rejects.toThrow('refused');
    expect(pick).not.toHaveBeenCalled();
  });

  // TIFF cannot be drawn, so it was picked and then silently not inserted.
  it('does not offer TIFF pictures', async () => {
    const pick = vi.fn(async () => null);
    register({ pickEditorFiles: pick });
    await invoke(win1, await open(), 'open_dialog', { filters: PICS });
    expect(pick).toHaveBeenCalledWith(win1, { multiple: false, filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'bmp', 'svg', 'ico', 'webp'] }] });
  });

  // WHY: the editor's own Open (Ctrl+O) asks this same dialog for documents; answering made it reload the file and drop unsaved edits.
  it('shows no dialog for anything but pictures', async () => {
    const pick = vi.fn(async () => [path.join(dir, 'other.docx')]);
    register({ pickEditorFiles: pick });
    const token = await open();
    const docs = [{ name: 'Documents', extensions: ['docx', 'xlsx', 'pptx', 'pdf'] }, { name: 'All files', extensions: ['*'] }];
    for (const args of [{ multiple: false, filters: docs }, { filters: [{ name: 'All files', extensions: ['*'] }] }, { filters: [{ name: 'Mixed', extensions: ['png', 'docx'] }] }, {}]) {
      await expect(invoke(win1, token, 'open_dialog', args)).resolves.toBeNull();
    }
    expect(pick).not.toHaveBeenCalled();
  });

  describe('Save As', () => {
    async function withSaver(answer: string | null | { refused: string }) {
      const pick = vi.fn(async () => answer);
      register({ pickSaveTarget: pick, convert: fakeDoc });
      const file = await aDocx();
      const { token } = await openTok(win1, file);
      await invoke(win1, token, 'write_editor_bin', { data: b64('edits') });
      return { pick, file, token };
    }

    it("shows the asking window's dialog in the document's folder, answers a handle never a folder, and writes where it said once", async () => {
      const target = path.join(dir, 'out', 'Report.docx');
      await mkdir(path.dirname(target), { recursive: true });
      const { pick, file, token } = await withSaver(target);
      const original = await readFile(file);
      const filters = [{ name: 'Word', extensions: ['docx'] }];
      const handle = (await invoke(win1, token, 'save_dialog', { filters })) as string;
      expect(pick).toHaveBeenCalledWith(win1, { filters, folder: path.dirname(file), name: 'memo', ext: 'docx' });
      expect(handle).toMatch(/^yc-save\/[0-9a-f]{32}\/Report\.docx$/);
      expect(handle).not.toContain(dir);
      // `file` is for the renderer, which opens the copy in a tab; the frame is told only "ok".
      await expect(invoke(win1, token, 'save_file_as', { path: handle })).resolves.toMatchObject({
        name: 'Report.docx', folder: 'out', file: { path: target, name: 'Report.docx', kind: 'document', folder: 'out' },
      });
      expect((await readFile(target)).subarray(0, 4)).toEqual(ZIP_HEAD);
      expect(await readFile(file)).toEqual(original);
      await expect(invoke(win1, token, 'save_file_as', { path: handle })).rejects.toThrow('refused'); // good for one save
      await expect(invoke(win2, token, 'save_dialog', {})).rejects.toThrow('refused');
    });

    it("refuses a made-up handle, a path and another document's handle, and passes a refused name's reason through", async () => {
      const { token } = await withSaver(path.join(dir, 'Report.docx'));
      const other = await openTok(win1, await aDocx('other.docx'));
      const theirs = await invoke(win1, other.token, 'save_dialog', {});
      for (const bad of [theirs, `yc-save/${'0'.repeat(32)}/Report.docx`, path.join(dir, 'Report.docx')]) {
        await expect(invoke(win1, token, 'save_file_as', { path: bad })).rejects.toThrow('refused');
      }
      expect(existsSync(path.join(dir, 'Report.docx'))).toBe(false);
      const reason = 'a name the dialog refused, for its own reason';
      const refused = await withSaver({ refused: reason });
      expect(await failure(Promise.resolve(invoke(win1, refused.token, 'save_dialog', {})))).toBe(reason);
      const cancelled = await withSaver(null);
      await expect(invoke(win1, cancelled.token, 'save_dialog', {})).resolves.toBeNull();
    });
  });
});

describe('the editor asks to print', () => {
  type Outcome = 'printed' | 'cancelled' | { failed: 'no-printer' | 'not-loaded' | 'other' };
  /** Registers with a fake print window answering `outcome`, a fake offer, and a translator whose PDF names what it was given. */
  function withPrinter(outcome: Outcome | (() => Promise<Outcome>), opts: { accept?: boolean; target?: string | null; failConvert?: boolean } = {}) {
    const printed: Array<{ file: string; bytes: string; beside: boolean }> = [];
    const offers: string[] = [];
    const pick = vi.fn(async () => opts.target ?? null);
    register({
      pickSaveTarget: pick,
      convert: async (_r: string, _f: string, to: string, _fmt: number, _t: string, _s: unknown, extra?: { params?: { json?: string } }) => {
        if (opts.failConvert) throw new Error('x2t failed at /home/secret');
        await writeFile(to, `%PDF-1.7 ${extra?.params?.json ?? 'whole'}`);
      },
      printPdf: async (file: string) => {
        printed.push({ file, bytes: await readFile(file, 'latin1'), beside: path.dirname(file) === dir });
        return typeof outcome === 'function' ? outcome() : outcome;
      },
      offerPdf: async (_sender: unknown, message: string) => { offers.push(message); return opts.accept ?? false; },
    });
    return { printed, offers, pick };
  }
  async function edited() {
    const file = await aDocx();
    const { token } = await openTok(win1, file);
    await invoke(win1, token, 'write_editor_bin', { data: b64('edits') });
    return { file, token };
  }
  const printTemps = async () => (await readdir(path.join(dir, 'base'))).filter((n) => n.startsWith('print-'));

  it("prints a PDF made in Office's own temp folder, named after the document, and removes it afterwards; a cancelled print changes nothing", async () => {
    const rig = withPrinter('printed');
    const { file, token } = await edited();
    const before = await readFile(file);
    await expect(invoke(win1, token, 'print_document')).resolves.toEqual({});
    expect(rig.printed).toHaveLength(1);
    expect(path.basename(rig.printed[0].file)).toBe('memo.pdf');
    expect(rig.printed[0].beside).toBe(false);
    expect(rig.printed[0].bytes).toBe('%PDF-1.7 whole');
    expect(existsSync(path.dirname(rig.printed[0].file))).toBe(false);
    expect(rig.offers).toEqual([]);
    expect((await readdir(dir)).filter((n) => n !== 'base' && n !== 'userData')).toEqual(['memo.docx']); // nothing beside the file
    expect(await printTemps()).toEqual([]);
    const cancelled = withPrinter('cancelled');
    const again = await edited();
    await expect(invoke(win1, again.token, 'print_document')).resolves.toEqual({});
    expect(cancelled.offers).toEqual([]);
    expect(cancelled.pick).not.toHaveBeenCalled();
    expect(await readFile(file)).toEqual(before);
    expect(existsSync(cancelled.printed[0].file)).toBe(false);
  });

  it('with no printer offers a PDF instead, written where the person chose; another failure offers something different and a declined offer writes nothing', async () => {
    const target = path.join(dir, 'out', 'memo.pdf');
    await mkdir(path.dirname(target), { recursive: true });
    const noPrinter = withPrinter({ failed: 'no-printer' }, { accept: true, target });
    const { file, token } = await edited();
    await expect(invoke(win1, token, 'print_document')).resolves.toEqual({ saved: { name: 'memo.pdf', folder: 'out' } });
    expect(noPrinter.pick).toHaveBeenCalledWith(win1, { filters: [{ name: 'PDF', extensions: ['pdf'] }], folder: path.dirname(file), name: 'memo', ext: 'docx' });
    expect(await readFile(target, 'latin1')).toMatch(/^%PDF/);
    expect(existsSync(noPrinter.printed[0].file)).toBe(false);
    const other = withPrinter({ failed: 'not-loaded' }, { accept: false });
    await expect(invoke(win1, token, 'print_document')).resolves.toEqual({});
    expect(other.pick).not.toHaveBeenCalled();
    // A print window that throws is the same failure.
    const thrown = withPrinter(async () => { throw new Error('boom at /home/secret'); });
    await expect(invoke(win1, token, 'print_document')).resolves.toEqual({});
    expect(thrown.offers).toEqual(other.offers);
    expect(other.offers[0]).not.toBe(noPrinter.offers[0]);
  });

  it('prints only the pages the print panel chose, and refuses "selection" rather than print more', async () => {
    const rig = withPrinter('printed');
    const { token } = await edited();
    const print = (json: string) => invoke(win1, token, 'print_document', { json });
    await print(JSON.stringify({ nativeOptions: { pages: '2-3', printer: 'x', copies: 4 } }));
    await print(JSON.stringify({ nativeOptions: { pages: 'all' } }));
    await print('{"nativeOptions":{"pages":"1;rm -rf"}}');
    expect(rig.printed.map((p) => p.bytes)).toEqual(['%PDF-1.7 {"nativeOptions":{"pages":"2-3"}}', '%PDF-1.7 whole', '%PDF-1.7 whole']);
    await expect(print(JSON.stringify({ printOptions: { selection: 1 } }))).rejects.toThrow();
    expect(rig.printed).toHaveLength(3);
  });

  it('allows one print at a time, says in words when the PDF cannot be made, and never prints another window\'s document', async () => {
    let finish!: (o: Outcome) => void;
    const started = deferred();
    withPrinter(() => new Promise<Outcome>((r) => { finish = r; started.resolve(); }));
    const { token } = await edited();
    const first = invoke(win1, token, 'print_document');
    await started.promise;
    const busy = await failure(Promise.resolve(invoke(win1, token, 'print_document')));
    finish('printed');
    await expect(first).resolves.toEqual({});
    const broken = withPrinter('printed', { failConvert: true });
    const cannot = await failure(Promise.resolve(invoke(win1, token, 'print_document')));
    expect(cannot).not.toMatch(/secret|[\\/]/);
    // WHY the key word: the failure must say it is about printing, not the catch-all "could not finish" answer.
    expect(cannot).toMatch(/print/i);
    expect(cannot).not.toBe(busy);
    expect(broken.printed).toEqual([]);
    expect(await printTemps()).toEqual([]);
    const other = withPrinter('printed');
    await expect(invoke(win2, token, 'print_document')).rejects.toThrow('refused');
    expect(other.printed).toEqual([]);
  });
});

describe('keeping and restoring versions', () => {
  // WHY a copying translator: opening copies the file to Editor.bin and saving copies Editor.bin back, so every byte is traceable.
  const copying = async (_root: string, input: string, output: string) => { await copyFile(input, output); };
  const doc = (text: string) => Buffer.concat([ZIP_HEAD, Buffer.from(text)]);
  const versionsOf = (sender: Sender, file: string) => call('office:versions', sender, file) as Promise<{ id: string; reason: string; bytes: number }[]>;
  beforeEach(() => register({ convert: copying }));

  async function openedIn(sender: Sender, name = 'memo.docx') {
    const file = await aDocx(name);
    const r = (await call('office:open', sender, file)) as { token: string };
    await invoke(sender, r.token, 'open_file');
    return { file, token: r.token };
  }
  const saveAs = async (sender: Sender, token: string, bytes: Buffer) => {
    await invoke(sender, token, 'write_editor_bin', { data: bytes.toString('base64') });
    return invoke(sender, token, 'save_file');
  };

  it('keeps the file as opened, one more per 10 minutes of saving, and at once when another program changed the file', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const t0 = new Date(2026, 8, 28, 9, 0).getTime();
    vi.setSystemTime(t0);
    const a = await openedIn(win1, 'a.docx');
    const first = await versionsOf(win1, a.file);
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ reason: 'opened', bytes: (await readFile(MEMO)).length });
    // The same file named through a link has the same versions.
    const link = path.join(dir, 'link.docx');
    await symlink(a.file, link);
    await expect(versionsOf(win1, link)).resolves.toHaveLength(1);
    await saveAs(win1, a.token, doc('first')); // the file before it is the opened one: nothing new
    vi.setSystemTime(t0 + 60_000);
    await saveAs(win1, a.token, doc('second')); // within 10 minutes: nothing kept
    vi.setSystemTime(t0 + 11 * 60_000);
    await saveAs(win1, a.token, doc('third')); // keeps 'second', the file as this save found it
    const list = await versionsOf(win1, a.file);
    expect(list.map((v) => v.reason)).toEqual(['autosave', 'opened']);
    expect(list[0].bytes).toBe(doc('second').length);
    // Another program changes the file inside the 10 minutes: its version is kept before it is written over.
    const b = await openedIn(win1, 'b.docx');
    await saveAs(win1, b.token, doc('first'));
    vi.setSystemTime(t0 + 12 * 60_000);
    const theirs = doc('their change from outside, longer than ours');
    await writeFile(b.file, theirs);
    await saveAs(win1, b.token, doc('second'));
    const outside = await versionsOf(win1, b.file);
    expect(outside.map((v) => v.reason)).toEqual(['autosave', 'opened']);
    expect(outside[0].bytes).toBe(theirs.length);
    // A file still the one this editor last wrote keeps nothing extra.
    const c = await openedIn(win1, 'c.docx');
    for (const t of ['first', 'second', 'third']) await saveAs(win1, c.token, doc(t));
    expect(await versionsOf(win1, c.file)).toHaveLength(1);
  });

  it('keeps no version of an empty file: there is nothing to restore', async () => {
    const file = path.join(dir, 'empty.docx');
    await writeFile(file, '');
    register({ convert: async (_r: string, _i: string, out: string) => { await writeFile(out, 'BIN'); } });
    const { token } = await openTok(win1, file);
    await invoke(win1, token, 'open_file');
    await expect(versionsOf(win1, file)).resolves.toEqual([]);
  });

  // The window is told, so an unmodified document can reload instead of showing old text.
  describe('a change made outside Office to an open file', () => {
    const settle = () => new Promise((r) => setTimeout(r, 1_500));
    const told = (w: Sender) => w.send.mock.calls.filter((c) => c[0] === 'office:changed');

    it('is pushed to the window, for a write in place and for a replace by rename', async () => {
      const w = fakeSender(11);
      const { file, token } = await openedIn(w);
      await writeFile(file, doc('their change'));
      await vi.waitFor(() => expect(w.send).toHaveBeenCalledWith('office:changed', { path: file, token, outside: true }), { timeout: 5_000 });
      await invoke(w, token, 'open_file');
      w.send.mockClear();
      await writeFile(`${file}.tmp`, doc('their second change, renamed over it'));
      await fsp.rename(`${file}.tmp`, file);
      await vi.waitFor(() => expect(w.send).toHaveBeenCalledWith('office:changed', { path: file, token, outside: true }), { timeout: 5_000 });
      w.removeAllListeners();
    });

    it('is not pushed for Office\'s own saves', async () => {
      const w = fakeSender(12);
      const { token } = await openedIn(w);
      await saveAs(w, token, doc('mine'));
      await saveAs(w, token, doc('mine again, longer'));
      // settle (negative assertion): longer than the watcher's quiet period.
      await settle();
      expect(told(w)).toEqual([]);
      w.removeAllListeners();
    });

    it('is not pushed once the document is closed', async () => {
      const w = fakeSender(13);
      const { file, token } = await openedIn(w);
      await call('office:close', w, token);
      await writeFile(file, doc('their change'));
      // settle (negative assertion): longer than the watcher's quiet period.
      await settle();
      expect(told(w)).toEqual([]);
      w.removeAllListeners();
    });
  });

  it('after a version cannot be kept, waits 10 minutes before trying again instead of on every save', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const t0 = new Date(2026, 8, 28, 9, 0).getTime();
    vi.setSystemTime(t0);
    // The versions folder cannot be made (a file is where it should go): every snapshot fails.
    const blocked = path.join(dir, 'userData-blocker');
    await writeFile(blocked, '');
    register({ convert: copying, userData: blocked });
    const { file, token } = await openedIn(win1);
    const read = vi.spyOn(fsp, 'readFile');
    const readsOfFile = () => read.mock.calls.filter((c) => c[0] === file).length;
    await saveAs(win1, token, doc('first')); // due: reads the file, the snapshot fails
    expect(readsOfFile()).toBe(1);
    vi.setSystemTime(t0 + 60_000);
    await saveAs(win1, token, doc('second')); // not due after the failure: the file is not even read
    expect(readsOfFile()).toBe(1);
    vi.setSystemTime(t0 + 11 * 60_000);
    await saveAs(win1, token, doc('third')); // due again
    expect(readsOfFile()).toBe(2);
  });

  it('says the versions could not be loaded when their index cannot be read, rather than listing none', async () => {
    const { file } = await openedIn(win1);
    const vdir = versionsDir(userData, file);
    await rm(path.join(vdir, 'index.json'));
    await mkdir(path.join(vdir, 'index.json'));
    await expect(versionsOf(win1, file)).rejects.toThrow();
  });

  it("restores under an open editor, tells its window, puts its pictures aside, and refuses the old editor's bytes and saves until it reloads", async () => {
    const w = fakeSender(7);
    const { file, token } = await openedIn(w);
    const s = sessions.get(token)!;
    const [opened] = await versionsOf(w, file);
    await saveAs(w, token, doc('edited'));
    await expect(call('office:restore', w, file, opened.id)).resolves.toEqual({ ok: true });
    expect((await readFile(file)).equals(await readFile(MEMO))).toBe(true);
    expect(w.send).toHaveBeenCalledWith('office:changed', { path: file, token });
    const kept = () => readdir(s.temp).then((n) => n.filter((x) => x.startsWith('media-kept-')));
    expect(await kept()).toHaveLength(1);
    // The editor still holds 'edited': neither its save nor its bytes may land on the restored file.
    const stale = await failure(saveAs(w, token, doc('stale')));
    expect(await failure(Promise.resolve(invoke(w, token, 'write_editor_bin', { data: doc('stale').toString('base64') })))).toBe(stale);
    expect((await readFile(file)).equals(await readFile(MEMO))).toBe(true);
    // The edited file was kept first, so the restore itself can be taken back.
    expect((await versionsOf(w, file))[0].reason).toBe('before-restore');
    // A copy of the editor's own handed-in bytes touches neither the file nor the working copy.
    const target = path.join(dir, 'kept typing.docx');
    register({ convert: copying, pickCopyTarget: async () => target });
    const binBefore = await readFile(path.join(s.temp, 'Editor.bin'));
    const fileBefore = await readFile(file);
    await expect(call('office:save-copy', w, token, 'save', doc('kept typing').toString('base64'))).resolves.toMatchObject({ ok: true, path: target });
    expect((await readFile(target)).equals(doc('kept typing'))).toBe(true);
    expect((await readFile(file)).equals(fileBefore)).toBe(true);
    expect((await readFile(path.join(s.temp, 'Editor.bin'))).equals(binBefore)).toBe(true);
    // Letting the editor go drops the put-aside pictures; once it has reloaded the file, it saves again.
    await expect(call('office:save-copy', w, token, 'release')).resolves.toEqual({ ok: true, released: true });
    expect(await kept()).toEqual([]);
    await invoke(w, token, 'open_file');
    await saveAs(w, token, doc('after reload'));
    expect((await readFile(file)).equals(doc('after reload'))).toBe(true);
  });

  it('restores a file no editor has open, refuses one another window is editing (changing nothing), and says so when the version is gone', async () => {
    const { file, token } = await openedIn(win1);
    const [opened] = await versionsOf(win1, file);
    await writeFile(file, doc('newer'));
    const busy = await messageOf(call('office:restore', win2, file, opened.id));
    expect((await readFile(file)).equals(doc('newer'))).toBe(true);
    const missing = await messageOf(call('office:restore', win1, file, '2020-01-01T000000.000Z-abcd'));
    expect(missing).not.toBe(busy);
    await call('office:close', win1, token);
    await writeFile(file, doc('changed elsewhere'));
    await expect(call('office:restore', win1, file, opened.id)).resolves.toEqual({ ok: true });
    expect((await readFile(file)).equals(await readFile(MEMO))).toBe(true);
  });

  it('copies through the save-copy channel only for the window that asked, and answers whether a copy is possible', async () => {
    const pick = vi.fn(async () => null as string | null);
    register({ convert: copying, pickCopyTarget: pick });
    const file = await aDocx();
    const r = await openTok(win1, file);
    await expect(call('office:save-copy', win1, r.token, 'save')).resolves.toEqual({ ok: false, cancelled: true });
    expect(pick).toHaveBeenCalledWith(win1, file);
    await expect(call('office:save-copy', win1, r.token, 'check')).resolves.toEqual({ ok: true, possible: false });
    pick.mockClear();
    await expect(call('office:save-copy', win2, r.token, 'save')).resolves.toEqual({ ok: false, message: 'refused' });
    expect(pick).not.toHaveBeenCalled();
  });
});

describe.skipIf(!HAS_ADDON)('a copy from kept typing after a restore, with the bundled translator', () => {
  it("keeps the old document's picture even after the file was restored to one without it, and refuses a handed-in copy that is not text", async () => {
    const target = path.join(dir, 'kept copy.docx');
    register({ root: ADDON_ROOT, pickCopyTarget: async () => target });
    const file = path.join(dir, 'pictures.docx');
    await copyFile(PICTURE, file);
    const w = fakeSender(9);
    const { token } = await openTok(w, file);
    const kept = (await invoke(w, token, 'open_file')) as string; // the editor's bytes
    // A kept version without the picture, restored while the editor still holds the old document.
    const plain = await snapshot(userData, file, 'autosave', await readFile(MEMO));
    await expect(call('office:restore', w, file, plain!.id)).resolves.toEqual({ ok: true });
    await invoke(w, token, 'open_file'); // another editor of the same document reloads the restored file (no pictures)
    await expect(call('office:save-copy', w, token, 'save', kept)).resolves.toMatchObject({ ok: true, path: target });
    expect((await readFile(target)).includes('word/media/')).toBe(true);
    expect((await readFile(file)).equals(await readFile(MEMO))).toBe(true);
    // A handed-in copy that is not text is never swapped for the working copy.
    await expect(call('office:save-copy', w, token, 'save', 42)).resolves.toEqual({ ok: false, message: 'refused' });
  }, X2T_WARMUP_BUDGET_MS);
});

describe('Home row actions', () => {
  const recentOf = async () => (await statusOf()).recent;
  const key = (f: string) => createHash('sha256').update(f).digest('hex').slice(0, 32);
  /** Open a file (so it is in Recent and has a kept version), then close it so it can be renamed. */
  async function openedAndClosed(name = 'memo.docx') {
    const file = await aDocx(name);
    const r = (await call('office:open', win1, file)) as { token: string };
    await call('office:close', win1, r.token);
    // WHY seeded by hand: the "opened" version is kept by open_file, which needs the real converter.
    await snapshot(userData, file, 'opened', await readFile(file));
    await vi.waitFor(async () => expect((await recentOf()).some((f) => f.path === file)).toBe(true));
    return file;
  }
  const rename = (file: string, to: string) => call('office:rename', win1, file, to);
  const versionIds = async (file: string) => ((await call('office:versions', win1, file)) as { id: string }[]).map((v) => v.id);

  it('renames a file, keeps its place in Recent, and carries its kept versions and crash-recovery journal to the new name', async () => {
    await call('office:open', win1, await aDocx('other.docx'));
    const file = await openedAndClosed();
    const next = path.join(dir, 'Plan.docx');
    const before = await versionIds(file);
    expect(before.length).toBeGreaterThan(0);
    // A recovery journal for the old name, and a leftover one already at the new name.
    const root = path.join(userData, 'office-recovery');
    keepRecoveryIn(userData);
    for (const [f, tag] of [[file, 'mine'], [next, 'other']] as const) {
      await mkdir(path.join(root, key(f)), { recursive: true });
      await writeFile(path.join(root, key(f), 'info.json'), JSON.stringify({ path: f, tag }));
    }
    // And a stale history of a deleted file already at the new name.
    await snapshot(userData, next, 'opened', Buffer.from('PK\x03\x04 stale history of a deleted file'));
    expect(await rename(file, 'Plan.docx')).toMatchObject({ ok: true, file: { name: 'Plan.docx', path: next } });
    expect(existsSync(file)).toBe(false);
    expect(existsSync(next)).toBe(true);
    expect((await recentOf()).map((f) => f.name)).toEqual(['Plan.docx', 'other.docx']);
    expect(await versionIds(next)).toEqual(before);
    expect(existsSync(versionsDir(userData, file))).toBe(false);
    // The stale history is kept aside and aged out by the normal tidy-up.
    expect((await readdir(path.join(userData, 'office-versions'))).filter((n) => n.includes('.stale-'))).toHaveLength(1);
    await pruneAll(userData, new Date(Date.now() + 90 * 86_400_000));
    expect((await readdir(path.join(userData, 'office-versions'))).filter((n) => n.includes('.stale-'))).toEqual([]);
    // The journal moved with the file, its recorded path rewritten; the one already there is kept aside.
    expect(JSON.parse(await readFile(path.join(root, key(next), 'info.json'), 'utf8'))).toMatchObject({ path: next, tag: 'mine' });
    const aside = (await readdir(root)).filter((n) => n.includes('.stale-'));
    expect(aside).toHaveLength(1);
    expect(JSON.parse(await readFile(path.join(root, aside[0], 'info.json'), 'utf8')).tag).toBe('other');
    expect(existsSync(path.join(root, key(file)))).toBe(false);
  });

  it('refuses a name that is taken, a file that is gone or not an Office file, and a file open in Office, each for its own reason, changing nothing', async () => {
    const file = await openedAndClosed();
    await writeFile(path.join(dir, 'Taken.docx'), 'someone else');
    // A rename that is not possible for no stated reason gets the catch-all answer; a taken name must say more.
    const catchAll = await messageOf(rename('relative.docx', 'x.docx'));
    const taken = await messageOf(rename(file, 'Taken.docx'));
    expect(await readFile(path.join(dir, 'Taken.docx'), 'utf8')).toBe('someone else');
    expect(existsSync(file)).toBe(true);
    await writeFile(path.join(dir, 'notes.txt'), 'x');
    const gone = await messageOf(rename(path.join(dir, 'gone.docx'), 'New.docx'));
    expect(await messageOf(rename(path.join(dir, 'notes.txt'), 'other.txt'))).toBe(gone);
    await symlink(path.join(dir, 'notes.txt'), path.join(dir, 'report.docx'));
    expect(await messageOf(rename(path.join(dir, 'report.docx'), 'other.docx'))).toBe(gone);
    expect((await fsp.lstat(path.join(dir, 'report.docx'))).isSymbolicLink()).toBe(true);
    const openFile = await aDocx('open.docx');
    await call('office:open', win1, openFile);
    // An open tab is refused at once, without the wait a tab still closing gets (which polls inUse).
    const polled = vi.spyOn(sessions, 'inUse');
    const inOffice = await messageOf(rename(openFile, 'Plan.docx'));
    expect(polled).not.toHaveBeenCalled();
    expect(existsSync(openFile)).toBe(true);
    expect(new Set([taken, gone, inOffice, catchAll]).size).toBe(4);
  });

  // The groups are reasons: names in one group get the same message, and groups differ from each other.
  it('refuses a bad name, giving each reason its own message, without renaming', async () => {
    const file = await openedAndClosed();
    const groups: Record<string, string[]> = {
      slash: ['a/b.docx', 'a\\b.docx'],
      empty: ['', '  ..  '],
      characters: ['what?.docx'],
      ending: ['bad.docx ', 'bad.docx.'],
      reserved: ['CON.docx'],
      long: ['x'.repeat(260) + '.docx'],
      type: ['memo.xlsx', 'memo'],
    };
    const perReason: string[] = [];
    for (const names of Object.values(groups)) {
      const messages = new Set<string>();
      for (const name of names) {
        messages.add(await messageOf(rename(file, name)));
        expect(existsSync(file)).toBe(true);
      }
      expect(messages.size).toBe(1);
      perReason.push([...messages][0]);
    }
    expect(new Set(perReason).size).toBe(perReason.length);
  });

  it('renames a file whose tab was only just closed once its last save has drained, a case-only change, and gives up when Office still holds the file', async () => {
    const file = await aDocx();
    const r = (await call('office:open', win1, file)) as { token: string };
    const closing = call('office:close', win1, r.token);
    await expect(rename(file, 'Plan.docx')).resolves.toMatchObject({ ok: true });
    await closing;
    await expect(rename(path.join(dir, 'Plan.docx'), 'PLAN.docx')).resolves.toMatchObject({ ok: true, file: { name: 'PLAN.docx' } });
    expect(await readdir(dir)).toContain('PLAN.docx');
    expect(await readdir(dir)).not.toContain('Plan.docx');
    // A close that never finishes: refused after waiting.
    const held = await aDocx('held.docx');
    registry = { ...sessions, byPath: () => undefined, inUse: () => true } as unknown as typeof sessions;
    await expect(rename(held, 'Other.docx')).resolves.toMatchObject({ ok: false });
    expect(existsSync(held)).toBe(true);
  }, 15_000);

  it('renames a link, not the file it points to, keeping history with the real file; copies a link as a regular file named after it', async () => {
    const real = await openedAndClosed('q3.docx');
    const link = path.join(dir, 'report.docx');
    await symlink(real, link);
    const before = await versionIds(real);
    expect(await rename(link, 'Q3 report.docx')).toMatchObject({ ok: true, file: { name: 'Q3 report.docx', path: path.join(dir, 'Q3 report.docx') } });
    expect(existsSync(real)).toBe(true);
    expect(existsSync(link)).toBe(false);
    expect((await fsp.lstat(path.join(dir, 'Q3 report.docx'))).isSymbolicLink()).toBe(true);
    expect((await recentOf()).map((f) => f.name)).toEqual(['q3.docx']); // Recent is keyed by the real file
    expect(await versionIds(path.join(dir, 'Q3 report.docx'))).toEqual(before);
    // Not while the real file is open in Office.
    await symlink(real, link);
    await call('office:open', win1, real);
    await expect(rename(link, 'x.docx')).resolves.toMatchObject({ ok: false });
    const copy = (await call('office:duplicate', win1, link)) as { ok: true; file: OfficeFile };
    expect((await fsp.lstat(copy.file.path)).isSymbolicLink()).toBe(false);
    expect((await readFile(copy.file.path)).equals(await readFile(real))).toBe(true);
  });

  it('makes copies beside the file, each under a new name, never over an existing file', async () => {
    const file = await aDocx();
    await writeFile(path.join(dir, 'memo (copy).docx'), 'precious');
    const names: string[] = [];
    for (let i = 0; i < 3; i++) {
      const r = (await call('office:duplicate', win1, file)) as { ok: true; file: OfficeFile };
      expect(r.ok).toBe(true);
      names.push(r.file.name);
      expect((await readFile(r.file.path)).equals(await readFile(file))).toBe(true);
    }
    expect(new Set(names).size).toBe(3);
    expect(names).not.toContain('memo (copy).docx');
    expect(await readFile(path.join(dir, 'memo (copy).docx'), 'utf8')).toBe('precious');
  });

  // Home lists only Recent and the current project, so a copy made elsewhere must go into Recent to be seen at all.
  it('puts a copy in Recent before it answers', async () => {
    const r = (await call('office:duplicate', win1, await aDocx())) as { ok: true; file: OfficeFile };
    expect((await recentOf()).map((f) => f.path)).toEqual([r.file.path]);
  });

  it('removes a file from Recent only, leaving the file itself, even when the file is gone', async () => {
    const file = await openedAndClosed();
    await call('office:forget-recent', win1, file);
    expect(await recentOf()).toEqual([]);
    expect(existsSync(file)).toBe(true);
    const second = await openedAndClosed('b.docx');
    await rm(second);
    await call('office:forget-recent', win1, second); // a gone file is matched by its stored path
    expect(await readFile(path.join(userData, 'office-recent.json'), 'utf8')).not.toContain('b.docx');
  });
});
