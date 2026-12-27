// The file channels answer over remote from the SAME code the desktop uses. One fixture, both doors driven end to
// end (the registered `ipcMain.handle` and `RemoteServer.handleMessage` with a fake socket) against real files, a
// real symlink and a real watcher. Every channel answers the same, except the one divergence the design names:
// the phone's smaller preview ceiling (remote-file-limits.ts) answers `too-large` with the real size instead of a
// prefix. What a phone may NOT reach is the point of most rows here; never drop one.
import { EventEmitter } from 'node:events';
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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
    webContents: { getAllWebContents: vi.fn(() => []) },
  };
});

// A pass-through wrapper around the ONE lookup artifacts:resolve-path calls, so a test can prove the host refused
// BEFORE looking anything up. Behaviour is the real function's; only the call record is added.
vi.mock('../src/main/artifacts/read-service', async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, resolveArtifactPath: vi.fn((...args: any[]) => actual.resolveArtifactPath(...args)) };
});

import * as readService from '../src/main/artifacts/read-service';
import { stopArtifactWatches } from '../src/main/artifacts/artifact-watch';
import { decodeBinaryFrame } from '../src/shared/binary-frame';
import { REMOTE_TEXT_PREVIEW_MAX_BYTES, REMOTE_BINARY_PREVIEW_MAX_BYTES } from '../src/shared/remote-file-limits';
import { SIDECAR_SCHEMA_VERSION } from '../src/shared/artifacts/types';
import { canSymlink } from './helpers/remote-download-host';
import { openDoors, fakeClient } from './helpers/phone-door';

let root: string; let outside: string; let aliasTarget: string; let alias: string; let sessionRoot: string; let capRoots: string[];
let doors: ReturnType<typeof openDoors>;
const overRemote = (...a: Parameters<typeof doors.overRemote>) => doors.overRemote(...a);
const overIpc = (...a: Parameters<typeof doors.overIpc>) => doors.overIpc(...a);
const resolveSpy = () => vi.mocked(readService.resolveArtifactPath);

function writeSidecar(dir: string, projectId: string, artifacts: any[]) {
  fs.mkdirSync(path.join(dir, '.youcoded'), { recursive: true });
  const now = new Date().toISOString();
  fs.writeFileSync(path.join(dir, '.youcoded', 'artifacts.json'), JSON.stringify({
    $schema: SIDECAR_SCHEMA_VERSION, projectId, name: projectId, createdAt: now, updatedAt: now, artifacts, manualExcludes: [], manualIncludes: [],
  }));
}
const tracked = (id: string, p: string, kind: 'internal' | 'external' = 'internal', abs: string | null = null) => ({
  id, path: p, kind, absolutePath: abs, lastModified: new Date().toISOString(), status: 'active',
  versions: [{ id: 'v1', kind: 'create', at: new Date().toISOString(), sessionId: 'sess-live' }], comments: [], tags: [],
});

beforeAll(() => {
  // realpath: the handler compares against the RESOLVED root, and on some platforms the temp dir is itself a symlink.
  const tmp = (p: string) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
  root = tmp('yc-remote-files-'); outside = tmp('yc-remote-outside-');
  fs.writeFileSync(path.join(root, 'notes.md'), '# notes\n\nhello from the desktop\n');
  // 1.5 MB of text: under the desktop's 3 MB cap (whole on IPC), over the phone's 1 MB ceiling.
  const line = 'b'.repeat(99) + '\n';
  fs.writeFileSync(path.join(root, 'big.txt'), line.repeat(Math.ceil(1.5 * 1024 * 1024 / line.length)));
  // 24 MB sparse "PDF": under the desktop's 50 MB binary cap, over the phone's 10 MB.
  const pdf = fs.openSync(path.join(root, 'report.pdf'), 'w');
  fs.writeSync(pdf, '%PDF-1.4\n'); fs.ftruncateSync(pdf, 24 * 1024 * 1024); fs.closeSync(pdf);
  // A secret inside the root, and a symlink inside the root to a secret outside it.
  fs.writeFileSync(path.join(root, '.env'), 'SECRET=1\n');
  fs.mkdirSync(path.join(outside, '.ssh'));
  fs.writeFileSync(path.join(outside, '.ssh', 'id_rsa'), '-----BEGIN KEY-----\n');
  if (canSymlink) fs.symlinkSync(path.join(outside, '.ssh', 'id_rsa'), path.join(root, 'innocent-link.txt'));
  // A root recorded THROUGH A SYMLINK (macOS /tmp is one): reads compare real paths against the roots.
  aliasTarget = tmp('yc-remote-alias-target-');
  alias = path.join(os.tmpdir(), `yc-remote-alias-link-${process.pid}-${Date.now()}`);
  if (canSymlink) fs.symlinkSync(aliasTarget, alias);
  fs.writeFileSync(path.join(aliasTarget, 'pic.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  // A folder the host knows ONLY as a live session's working folder: one recorded file, one never recorded.
  sessionRoot = tmp('yc-remote-session-');
  fs.writeFileSync(path.join(sessionRoot, 'todo.md'), '- ship it\n');
  fs.writeFileSync(path.join(sessionRoot, 'untracked.txt'), 'not recorded by any session\n');
  writeSidecar(sessionRoot, 'session-only', [tracked('rec-todo', 'todo.md')]);
  capRoots = Array.from({ length: 5 }, () => tmp('yc-remote-cap-'));

  const home = process.env.HOME!;
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'youcoded-folders.json'), JSON.stringify([
    { path: root, nickname: 'fixture', addedAt: Date.now() }, { path: alias, nickname: 'through a symlink', addedAt: Date.now() },
    ...capRoots.map((p) => ({ path: p, nickname: 'cap', addedAt: Date.now() })),
  ]));
  doors = openDoors([{ id: 'sess-live', name: 'live', cwd: sessionRoot, status: 'active' }]);
});

afterAll(async () => {
  stopArtifactWatches();
  await doors?.cleanup();
  await fs.promises.unlink(alias).catch(() => {});
  for (const dir of [root, outside, aliasTarget, sessionRoot, ...capRoots]) await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

describe('a phone reading the same files as the computer', () => {
  it('every list answers the same on both doors, and the other bridged reads answer rather than falling to "unsupported"', async () => {
    const same: Array<[string, any]> = [
      ['artifacts:list-session', { sessionId: 'sess-1', projectRoot: root }],
      ['artifacts:list-project', { projectId: root, opts: { withCount: true } }],
      ['artifacts:check-existence', { projectRoot: root, artifactIds: ['nope'] }],
    ];
    for (const [type, payload] of same) expect(await overRemote(type, payload), type).toEqual(await overIpc(type, payload));

    const names = (r: any) => (r.files as any[]).map((f) => f.path).sort();
    const ipcAll = await overIpc('artifacts:list-all-files', { projectId: root });
    const remAll = await overRemote('artifacts:list-all-files', { projectId: root });
    expect(remAll.ok).toBe(true);
    expect(names(remAll)).toEqual(names(ipcAll));
    expect(names(remAll)).toContain('notes.md');

    // Each page-0 read hands back its own snapshot id; everything else matches.
    const page = { projectId: root, relDir: '', opts: { offset: 0 } };
    const { snapshot: a, ...ipcRest } = await overIpc('artifacts:list-folder', page);
    const { snapshot: b, ...remRest } = await overRemote('artifacts:list-folder', page);
    expect([typeof a, typeof b]).toEqual(['string', 'string']);
    expect(remRest).toEqual(ipcRest);

    for (const [type, payload] of [
      ['artifacts:search-content', { projectRoot: root, query: 'hello from' }],
      ['project:list-context', { projectPath: root }],
      ['project:list-conversations', { projectPath: root }],
      ['project:repo-info', { projectPath: root }],
      ['project:read-context-file', { projectPath: root, absolutePath: path.join(root, 'notes.md') }],
    ] as const) {
      const res = await overRemote(type, payload);
      expect(res?.unsupported, `${type} fell to the unsupported default`).toBeUndefined();
      expect(typeof res?.ok, `${type} has no ok field`).toBe('boolean');
    }
  });

  it('a small file is identical; a file over the phone ceiling is content on the computer and too-large (with its size, never a prefix) on the phone', async () => {
    const ipcSmall = await overIpc('artifacts:get', { projectRoot: root, artifactId: 'notes.md' });
    const remSmall = await overRemote('artifacts:get', { projectRoot: root, artifactId: 'notes.md' });
    expect(remSmall.ok).toBe(true);
    expect([remSmall.content, remSmall.sizeBytes]).toEqual([ipcSmall.content, ipcSmall.sizeBytes]);

    const textSize = fs.statSync(path.join(root, 'big.txt')).size;
    expect(textSize).toBeGreaterThan(REMOTE_TEXT_PREVIEW_MAX_BYTES);
    const ipcBig = await overIpc('artifacts:get', { projectRoot: root, artifactId: 'big.txt' });
    expect(ipcBig.ok).toBe(true);
    expect(ipcBig.content.length).toBe(textSize);
    const remBig = await overRemote('artifacts:get', { projectRoot: root, artifactId: 'big.txt' });
    expect(remBig).toMatchObject({ ok: false, error: 'too-large', sizeBytes: textSize, limitBytes: REMOTE_TEXT_PREVIEW_MAX_BYTES });
    expect(remBig.content).toBeUndefined();

    const pdf = path.join(root, 'report.pdf');
    const pdfSize = fs.statSync(pdf).size;
    expect(pdfSize).toBeGreaterThan(REMOTE_BINARY_PREVIEW_MAX_BYTES);
    const ipcPdf = await overIpc('artifacts:read-binary', { absolutePath: pdf });
    expect(ipcPdf.ok).toBe(true);
    expect(typeof ipcPdf.base64).toBe('string');
    const remPdf = await overRemote('artifacts:read-binary', { absolutePath: pdf });
    expect(remPdf).toMatchObject({ ok: false, error: 'too-large', sizeBytes: pdfSize, limitBytes: REMOTE_BINARY_PREVIEW_MAX_BYTES });
    expect(remPdf.base64).toBeUndefined();
  });

  it('a sensitive file, and a link under the root that resolves to a secret, are refused on both doors', async () => {
    const env = path.join(root, '.env');
    expect(await overIpc('artifacts:read-binary', { absolutePath: env })).toMatchObject({ ok: false, error: 'not-allowed' });
    expect(await overRemote('artifacts:read-binary', { absolutePath: env })).toMatchObject({ ok: false, error: 'not-allowed' });
    if (!canSymlink) return;
    // WHY: the link's own path is inside the root and matches no denylist entry; only the RESOLVED path is a secret.
    const link = path.join(root, 'innocent-link.txt');
    expect(await overIpc('artifacts:read-binary', { absolutePath: link })).toMatchObject({ ok: false, error: 'not-allowed' });
    expect(await overRemote('artifacts:read-binary', { absolutePath: link })).toMatchObject({ ok: false, error: 'not-allowed' });
    expect((await overRemote('artifacts:get', { projectRoot: root, artifactId: 'innocent-link.txt' })).ok).toBe(false);
  });

  it.skipIf(!canSymlink)('a root recorded through a symlink still reaches its own files, by either spelling of the path', async () => {
    const viaLink = path.join(alias, 'pic.png');
    expect((await overIpc('artifacts:read-binary', { absolutePath: viaLink })).ok).toBe(true);
    expect((await overRemote('artifacts:read-binary', { absolutePath: viaLink })).ok).toBe(true);
    expect((await overRemote('artifacts:read-binary', { absolutePath: path.join(aliasTarget, 'pic.png') })).ok).toBe(true);
  });
});

describe('the folders a phone may name are the ones the computer shows', () => {
  it('a folder the computer never showed is refused on every read and watch, while the computer\'s own door keeps working', async () => {
    fs.writeFileSync(path.join(outside, 'plain.md'), 'not a secret, just not yours\n');
    expect((await overIpc('artifacts:get', { projectRoot: outside, artifactId: 'plain.md' })).ok).toBe(true);
    for (const [type, payload] of [
      ['artifacts:get', { projectRoot: outside, artifactId: 'plain.md' }],
      ['artifacts:list-session', { sessionId: 's', projectRoot: outside }],
      ['artifacts:list-project', { projectId: outside }],
      ['artifacts:list-all-files', { projectId: outside }],
      ['artifacts:list-folder', { projectId: outside, relDir: '' }],
      ['artifacts:search-content', { projectRoot: outside, query: 'secret' }],
      ['artifacts:check-existence', { projectRoot: outside, artifactIds: ['x'] }],
      ['project:list-context', { projectPath: outside }],
      ['project:read-context-file', { projectPath: outside, absolutePath: path.join(outside, 'plain.md') }],
      ['project:list-conversations', { projectPath: outside }],
      ['project:repo-info', { projectPath: outside }],
      ['artifacts:watch', { projectRoot: outside, relDir: '' }],
      // resolve-path is refused BEFORE the lookup, so a missing file and a present one answer alike.
      ['artifacts:resolve-path', { projectRoot: outside, path: path.join(outside, 'plain.md') }],
      ['artifacts:resolve-path', { projectRoot: outside, path: path.join(outside, 'nope.md') }],
    ] as const) {
      resolveSpy().mockClear();
      expect(await overRemote(type, payload), type).toMatchObject({ ok: false, error: 'not-allowed' });
      expect(resolveSpy()).not.toHaveBeenCalled();
    }
  });

  // A phone can start a session in any folder ("No folder" lands in the home folder), so a folder known ONLY
  // because a session runs there must not hand out files by path: only that session's recorded files, by record.
  it("a live session's folder, known only because a session runs there, opens any file by name but is never listed or searched", async () => {
    const listed = await overRemote('artifacts:list-session', { sessionId: 'sess-live', projectRoot: sessionRoot });
    expect(listed.ok).toBe(true);
    expect((listed.artifacts as any[]).map((a) => a.id)).toEqual(['rec-todo']);
    const text = await overRemote('artifacts:get', { projectRoot: sessionRoot, artifactId: 'rec-todo' });
    expect(text.content).toBe('- ship it\n');
    expect((await overRemote('artifacts:check-existence', { projectRoot: sessionRoot, artifactIds: ['rec-todo'] })).ok).toBe(true);
    expect((await overRemote('artifacts:get', { projectRoot: sessionRoot, artifactId: 'untracked.txt' })).content).toContain('not recorded');
    expect((await overRemote('artifacts:read-binary', { absolutePath: path.join(sessionRoot, 'untracked.txt') })).ok).toBe(true);
    for (const [type, payload] of [
      ['artifacts:list-all-files', { projectId: sessionRoot }],
      ['artifacts:list-folder', { projectId: sessionRoot, relDir: '' }],
      ['artifacts:search-content', { projectRoot: sessionRoot, query: 'ship' }],
      ['artifacts:watch', { projectRoot: sessionRoot, relDir: '' }],
      ['project:list-context', { projectPath: sessionRoot }],
    ] as const) {
      expect(await overRemote(type, payload), type).toMatchObject({ ok: false, error: 'not-allowed' });
    }
  });

  it('a chat-only folder: recorded and other files both resolve; a missing one is not-found', async () => {
    const ask = (name: string) => overRemote('artifacts:resolve-path', { projectRoot: sessionRoot, path: path.join(sessionRoot, name) });
    expect(await ask('todo.md')).toMatchObject({ ok: true, artifact: { id: 'rec-todo' } });
    expect(await ask('untracked.txt')).toMatchObject({ ok: true, artifact: { path: 'untracked.txt' } });
    expect(await ask('nope.md')).toEqual({ ok: false, error: 'not-found' });
  });

  it('a malformed request answers bad-request, and the path lookup never runs', async () => {
    for (const [type, payload] of [
      ['artifacts:get', { projectRoot: root }], ['artifacts:list-all-files', {}], ['artifacts:list-folder', { projectId: root }],
      ['artifacts:watch', { projectRoot: 42 }],
      ['artifacts:resolve-path', { projectRoot: root }], ['artifacts:resolve-path', { path: 'notes.md' }], ['artifacts:resolve-path', { projectRoot: root, path: 7 }],
    ] as const) {
      resolveSpy().mockClear();
      expect(await overRemote(type, payload), type).toMatchObject({ ok: false, error: 'bad-request' });
      expect(resolveSpy()).not.toHaveBeenCalled();
    }
  });

  it('resolve-path on a saved folder gives the same discovered record on both doors; only the computer\'s own window may search beside the chat\'s files', async () => {
    const abs = path.join(root, 'notes.md');
    const remote = await overRemote('artifacts:resolve-path', { projectRoot: root, path: abs });
    expect(remote).toMatchObject({ ok: true, artifact: { id: 'notes.md', path: 'notes.md', discovered: true } });
    expect(remote).toEqual(await overIpc('artifacts:resolve-path', { projectRoot: root, path: abs }));

  });

  it('an Antigravity panel’s Open: its project rules files open on a phone as on the computer; a file outside the folder gets Claude Code’s answer', async () => {
    // WHY here: the panel's Open button goes through this one channel on every door (useOpenFilepath), the same as Claude Code's rows.
    fs.writeFileSync(path.join(root, 'GEMINI.md'), '# rules\n');
    fs.mkdirSync(path.join(root, '.agents', 'rules'), { recursive: true });
    fs.writeFileSync(path.join(root, '.agents', 'rules', 'style.md'), '---\ntrigger: always_on\n---\n');
    for (const rel of ['GEMINI.md', '.agents/rules/style.md']) {
      const abs = path.join(root, rel);
      const remote = await overRemote('artifacts:resolve-path', { projectRoot: root, path: abs });
      expect(remote, rel).toMatchObject({ ok: true, artifact: { path: rel } });
      expect(remote, rel).toEqual(await overIpc('artifacts:resolve-path', { projectRoot: root, path: abs }));
    }
    // ~/.gemini/GEMINI.md and ~/.claude/CLAUDE.md sit outside the chat's folder alike, and a phone is answered the same for both.
    fs.mkdirSync(path.join(outside, '.gemini'), { recursive: true });
    fs.mkdirSync(path.join(outside, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(outside, '.gemini', 'GEMINI.md'), 'g');
    fs.writeFileSync(path.join(outside, '.claude', 'CLAUDE.md'), 'c');
    const agyGlobal = await overRemote('artifacts:resolve-path', { projectRoot: root, path: path.join(outside, '.gemini', 'GEMINI.md') });
    const claudeGlobal = await overRemote('artifacts:resolve-path', { projectRoot: root, path: path.join(outside, '.claude', 'CLAUDE.md') });
    expect(agyGlobal).toMatchObject({ ok: false });
    expect(agyGlobal).toEqual(claudeGlobal);
  });

  it('one phone may watch four folders and eight files; asking again is not one more, and letting one go frees a place', async () => {
    const who = fakeClient('sock-cap');
    (doors.server as any).clients.add(who.client);
    const watch = (thing: object) => overRemote('artifacts:watch', thing, who);
    try {
      for (const cwd of capRoots.slice(0, 4)) expect((await watch({ projectRoot: cwd, relDir: '' })).ok).toBe(true);
      const fifth = { projectRoot: capRoots[4], relDir: '' };
      expect(await watch(fifth)).toMatchObject({ ok: false, error: 'too-many' });
      expect((await watch({ projectRoot: capRoots[0], relDir: '' })).ok).toBe(true);
      for (let i = 0; i < 2; i++) await overRemote('artifacts:unwatch', { projectRoot: capRoots[0], relDir: '' }, who);
      expect((await watch(fifth)).ok).toBe(true);
      for (let i = 0; i < 8; i++) expect((await watch({ projectRoot: root, artifactId: `f${i}.md` })).ok).toBe(true);
      expect(await watch({ projectRoot: root, artifactId: 'f8.md' })).toMatchObject({ ok: false, error: 'too-many' });
    } finally {
      who.ws.emit('close');
      (doors.server as any).clients.delete(who.client);
    }
  });

  it('may watch a recorded file of a chat-only folder, but never a file it may not open', async () => {
    const who = fakeClient('sock-private');
    expect((await overRemote('artifacts:watch', { projectRoot: sessionRoot, artifactId: 'rec-todo' }, who)).ok).toBe(true);
    for (const artifactId of ['.env', '../x.md', ...(canSymlink ? ['innocent-link.txt'] : [])]) {
      const read = await overRemote('artifacts:get', { projectRoot: root, artifactId }, who);
      const watched = await overRemote('artifacts:watch', { projectRoot: root, artifactId }, who);
      expect(read.ok, artifactId).toBe(false);
      expect(watched, artifactId).toEqual({ ok: false, error: read.error });
    }
    who.ws.emit('close');
  });
});

describe('live refresh over remote', () => {
  it('a change reaches only the phone showing that file or folder, and none that left; the app\'s own save is not called an outside change', async () => {
    const [a, b, gone] = ['a', 'b', 'gone'].map((n) => fakeClient(`sock-watch-${n}`));
    for (const c of [a, b, gone]) (doors.server as any).clients.add(c.client);
    fs.writeFileSync(path.join(root, 'live.md'), 'one');
    const file = { projectRoot: root, artifactId: 'live.md' };
    const folder = { projectRoot: root, relDir: '' };
    const outside = (who: typeof a) => who.frames.filter((f) => f.type === 'artifacts:changed' && f.payload?.by === 'external').map((f) => f.payload);
    try {
      expect((await overRemote('artifacts:watch', file, a)).ok).toBe(true);
      expect((await overRemote('artifacts:watch', folder, b)).ok).toBe(true);
      expect((await overRemote('artifacts:watch', file, gone)).ok).toBe(true);
      // The file was written just now, so its first look is itself news; that also shows the watch is running.
      await vi.waitFor(() => expect(outside(a)).toContainEqual({ ...file, kind: 'edit', by: 'external' }));
      gone.ws.emit('close');
      // The look after macOS and Windows have really started watching.
      await new Promise((r) => setTimeout(r, 1_000));
      for (const c of [a, b, gone]) c.frames.length = 0;

      const saved = await overRemote('artifacts:save', { projectRoot: root, projectId: 'p', projectName: 'p', sessionId: 's', artifactId: 'live.md', content: 'saved in the app' }, a);
      expect(saved).toMatchObject({ ok: true });
      await new Promise((r) => setTimeout(r, 1_000)); // settle: nothing may follow the save
      expect(outside(a)).toEqual([]);

      fs.writeFileSync(path.join(root, 'live.md'), 'edited by something else');
      await vi.waitFor(() => expect(outside(a)).toEqual([{ ...file, kind: 'edit', by: 'external' }]));
      fs.writeFileSync(path.join(root, 'made-by-the-assistant.md'), '# new\n');
      await vi.waitFor(() => expect(outside(b)).toEqual([{ ...folder, kind: 'list', by: 'external' }]));
      expect(outside(a)).toHaveLength(1);
      expect(outside(gone)).toEqual([]);
    } finally {
      for (const c of [a, b, gone]) { c.ws.emit('close'); (doors.server as any).clients.delete(c.client); }
    }
  });
});

// A file the assistant wrote through `../`: a record that opens can also be SAVED (judged exactly as it is read), a
// planted one is refused, and no refusal on either door says where the file is.
describe('files reached by climbing out of the folder', () => {
  let proj: string; let notes: string; let savedBefore = '[]'; let world: string;
  beforeAll(() => {
    const home = process.env.HOME!;
    world = fs.realpathSync(fs.mkdtempSync(path.join(home, 'yc-dotdot-')));
    proj = path.join(world, 'proj'); notes = path.join(world, 'notes');
    fs.mkdirSync(proj, { recursive: true }); fs.mkdirSync(notes, { recursive: true });
    fs.writeFileSync(path.join(notes, 'plan.md'), 'old\n');
    fs.writeFileSync(path.join(world, 'loose.md'), 'outside every project\n');
    fs.writeFileSync(path.join(home, '.git-credentials'), 'https://u:t@github.com\n');
    const ext = (id: string, rel: string) => tracked(id, path.basename(rel), 'external', rel);
    writeSidecar(proj, 'dotdot', [ext('plan', '../notes/plan.md'), ext('loose', '../loose.md'), ext('planted', path.relative(proj, path.join(home, '.git-credentials')))]);
    // NOT the home folder: this sandbox file is read by other suites' handlers too, and a saved home changes their answers.
    const file = path.join(home, '.claude', 'youcoded-folders.json');
    savedBefore = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, JSON.stringify([...JSON.parse(savedBefore), { path: notes, nickname: 'notes', addedAt: Date.now() }, { path: proj, nickname: 'proj', addedAt: Date.now() }]));
  });
  afterAll(() => {
    fs.writeFileSync(path.join(process.env.HOME!, '.claude', 'youcoded-folders.json'), savedBefore);
    fs.rmSync(world, { recursive: true, force: true, maxRetries: 3 });
  });
  const save = (artifactId: string, content: string) => ({ projectRoot: proj, projectId: 'dotdot', projectName: 'proj', artifactId, content, sessionId: 'sess-1' });

  it('a trusted ../ record saves at its real location; a planted credential is refused on read and save; one outside every project is refused without saying where', async () => {
    expect(await overIpc('artifacts:save', save('plan', 'new\n'))).toMatchObject({ ok: true });
    expect(fs.readFileSync(path.join(notes, 'plan.md'), 'utf8')).toBe('new\n');

    expect(await overIpc('artifacts:get', { projectRoot: proj, artifactId: 'planted' })).toEqual({ ok: false, error: 'protected-path' });
    expect(await overIpc('artifacts:save', save('planted', 'x'))).toEqual({ ok: false, error: 'protected-path' });
    expect(fs.readFileSync(path.join(process.env.HOME!, '.git-credentials'), 'utf8')).toContain('github.com');

    expect(await overIpc('artifacts:get', { projectRoot: proj, artifactId: 'loose' })).toEqual({ ok: false, error: 'outside-projects' });
    expect(await overRemote('artifacts:get', { projectRoot: proj, artifactId: 'loose' })).toEqual({ ok: false, error: 'outside-projects' });
  });

  it('a name that climbs out of the folder returns no content on either door; a write goes nowhere, on either door', async () => {
    const secret = path.join(outside, 'climb-target.md');
    fs.writeFileSync(secret, 'private text\n');
    const climbing = path.relative(root, secret);
    expect(climbing.startsWith('..')).toBe(true);
    for (const answer of [await overIpc('artifacts:get', { projectRoot: root, artifactId: climbing }), await overRemote('artifacts:get', { projectRoot: root, artifactId: climbing })]) {
      expect(answer.ok).toBe(false);
      expect(answer.content).toBeUndefined();
    }
    const write = { projectRoot: root, projectId: root, projectName: 'fixture', artifactId: climbing, content: 'overwritten', sessionId: 's' };
    expect(await overIpc('artifacts:save', write)).toEqual({ ok: false, error: 'artifact-not-found' });
    expect(await overRemote('artifacts:save', write)).toEqual({ ok: false, error: 'artifact-not-found' });
    expect(fs.readFileSync(secret, 'utf8')).toBe('private text\n');
  });
});

let rawRequest = 0;
describe('a phone opens and changes files like the computer', () => {
  const tap = (abs: string, extra: any = {}) => overRemote('artifacts:append-version', {
    projectRoot: root, sessionId: 'sess-live', args: { path: path.basename(abs), kind: 'external', absolutePath: abs, type: 'read', author: 'user', ...extra },
  });
  const save = (artifactId: string, content: string) => overRemote('artifacts:save', {
    projectRoot: root, projectId: root, projectName: 'fixture', artifactId, content, sessionId: 'sess-live',
  });

  it('a picture outside the chat\'s folder is recorded by the tap, then opens', async () => {
    const pic = path.join(outside, 'works_town_mid.png');
    fs.writeFileSync(pic, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    expect(await overRemote('artifacts:resolve-path', { projectRoot: root, path: pic })).toEqual({ ok: false, error: 'outside-project' });
    expect((await tap(pic)).ok).toBe(true);
    expect((await overRemote('artifacts:read-binary', { absolutePath: pic })).ok).toBe(true);
  });

  it('a private file is refused on tap and stays unreadable', async () => {
    const key = path.join(outside, '.ssh', 'id_rsa');
    expect(await tap(key)).toEqual({ ok: false, error: 'kept-on-computer' });
    expect((await overRemote('artifacts:read-binary', { absolutePath: key })).ok).toBe(false);
    if (canSymlink) {
      const link = path.join(outside, 'holiday.png');
      fs.symlinkSync(key, link);
      expect(await tap(link)).toEqual({ ok: false, error: 'kept-on-computer' });
    }
  });

  it('saves an ordinary file and tells every screen; a private one is left alone', async () => {
    fs.writeFileSync(path.join(root, 'from-phone.md'), 'before\n');
    const other = fakeClient('sock-other');
    (doors.server as any).clients.add(other.client);
    try {
      expect((await save('from-phone.md', 'after\n')).ok).toBe(true);
      expect(fs.readFileSync(path.join(root, 'from-phone.md'), 'utf8')).toBe('after\n');
      expect(other.frames.some((f) => f.type === 'artifacts:changed')).toBe(true);
    } finally { (doors.server as any).clients.delete(other.client); }
    expect((await save('.env', 'SECRET=2')).ok).toBe(false);
    if (canSymlink) expect((await save('innocent-link.txt', 'x')).ok).toBe(false);
    expect(fs.readFileSync(path.join(root, '.env'), 'utf8')).toBe('SECRET=1\n');
    expect(fs.readFileSync(path.join(outside, '.ssh', 'id_rsa'), 'utf8')).toContain('BEGIN KEY');
  });
});

describe('artifacts:read-binary {raw:true} over remote', () => {
  /** A fake socket that keeps what the host sent as-is: strings (JSON) and binary frames apart. */
  function binaryClient(binary: boolean) {
    const sent: Array<string | Uint8Array> = [];
    const ws: any = Object.assign(new EventEmitter(), { readyState: 1, send: (d: string | Uint8Array) => sent.push(d), close: vi.fn(), ping: vi.fn() });
    return { sent, client: { id: `bin-${binary}`, ws, deviceId: 'phone-1', ip: '127.0.0.1', connectedAt: Date.now(), binary } };
  }
  async function ask(who: ReturnType<typeof binaryClient>, payload: any) {
    const id = `phone-1:2:${++rawRequest}`;
    await (doors.server as any).handleMessage(who.client, JSON.stringify({ type: 'artifacts:read-binary', id, payload }));
    return who.sent;
  }

  it('a page that declared binary gets exactly one binary frame: the file\'s own bytes, size and mtime, no base64', async () => {
    const who = binaryClient(true);
    const sent = await ask(who, { absolutePath: path.join(root, 'notes.md'), raw: true });
    expect(sent).toHaveLength(1);
    expect(typeof sent[0]).not.toBe('string');
    const frame = decodeBinaryFrame(sent[0] as Uint8Array)!;
    expect(frame.type).toBe('artifacts:read-binary:response');
    expect(Buffer.from(frame.payload.bytes).toString()).toBe('# notes\n\nhello from the desktop\n');
    expect(frame.payload).toMatchObject({ ok: true, size: fs.statSync(path.join(root, 'notes.md')).size });
    expect(typeof frame.payload.mtimeMs).toBe('number');
    expect(frame.payload.base64).toBeUndefined();
  });

  it('without raw, the same page still gets base64 in JSON (nothing changes for callers that never asked)', async () => {
    const sent = await ask(binaryClient(true), { absolutePath: path.join(root, 'notes.md') });
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0] as string).payload.base64).toBe(Buffer.from('# notes\n\nhello from the desktop\n').toString('base64'));
  });

  it('a page that did NOT declare binary is never sent a binary frame, even if it asks for raw', async () => {
    const sent = await ask(binaryClient(false), { absolutePath: path.join(root, 'notes.md'), raw: true });
    expect(sent).toHaveLength(1);
    expect(typeof sent[0]).toBe('string');
    const reply = JSON.parse(sent[0] as string).payload;
    expect(reply.base64).toBe(Buffer.from('# notes\n\nhello from the desktop\n').toString('base64'));
    expect(reply.bytes).toBeUndefined();
  });

  it('every guard still applies to a raw read: secrets and too-large files answer as JSON, never bytes', async () => {
    const who = binaryClient(true);
    const refused = await ask(who, { absolutePath: path.join(root, '.env'), raw: true });
    expect(JSON.parse(refused[0] as string).payload).toMatchObject({ ok: false, error: 'not-allowed' });
    const big = path.join(root, 'report.pdf');
    const tooLarge = await ask(who, { absolutePath: big, raw: true });
    expect(JSON.parse(tooLarge[1] as string).payload).toMatchObject({ ok: false, error: 'too-large', sizeBytes: fs.statSync(big).size, limitBytes: REMOTE_BINARY_PREVIEW_MAX_BYTES });
    // A phone cannot lift its ceiling by naming its own.
    const lifted = await ask(who, { absolutePath: big, raw: true, maxBytes: 100 * 1024 * 1024 });
    expect(JSON.parse(lifted[2] as string).payload).toMatchObject({ ok: false, error: 'too-large' });
    expect(who.sent.every((f) => typeof f === 'string')).toBe(true);
  });

  it.skipIf(!canSymlink)('a symlink to a secret is refused for a raw read too', async () => {
    const sent = await ask(binaryClient(true), { absolutePath: path.join(root, 'innocent-link.txt'), raw: true });
    expect(JSON.parse(sent[0] as string).payload).toMatchObject({ ok: false, error: 'not-allowed' });
  });
});
