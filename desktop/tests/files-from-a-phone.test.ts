// The file channels answer over remote from the SAME code the desktop uses. One fixture, both doors driven end to
// end (the registered `ipcMain.handle` and `RemoteServer.handleMessage` with a fake socket) against real files, a
// real symlink and a real watcher. Every channel answers the same, except the one divergence the design names:
// the phone's smaller preview ceiling (remote-file-limits.ts) answers `too-large` with the real size instead of a
// prefix. What a phone may NOT reach is the point of most rows here; never drop one.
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
import { __resetProjectWatchersForTest, __setWatchGraceMsForTest, __watchersStartedForTest } from '../src/main/artifacts/project-watcher';
import { REMOTE_TEXT_PREVIEW_MAX_BYTES, REMOTE_BINARY_PREVIEW_MAX_BYTES } from '../src/shared/remote-file-limits';
import { SIDECAR_SCHEMA_VERSION } from '../src/shared/artifacts/types';
import { canSymlink } from './helpers/remote-download-host';
import { openDoors, fakeClient } from './helpers/phone-door';

// chokidar's awaitWriteFinish is 500 ms + 100 ms polling; a created file surfaces ~700 ms after the write.
const WATCH_EVENT_MS = 8_000;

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
  __resetProjectWatchersForTest();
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
      ['artifacts:watch-project', { projectRoot: outside }],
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
  it('a folder known only because a chat runs there opens that chat\'s recorded files and nothing else', async () => {
    const listed = await overRemote('artifacts:list-session', { sessionId: 'sess-live', projectRoot: sessionRoot });
    expect((listed.artifacts as any[]).map((a) => a.id)).toEqual(['rec-todo']);
    expect((await overRemote('artifacts:get', { projectRoot: sessionRoot, artifactId: 'rec-todo' })).content).toBe('- ship it\n');
    expect((await overRemote('artifacts:check-existence', { projectRoot: sessionRoot, artifactIds: ['rec-todo'] })).ok).toBe(true);
    expect(await overRemote('artifacts:resolve-path', { projectRoot: sessionRoot, path: path.join(sessionRoot, 'todo.md') })).toMatchObject({ ok: true, artifact: { id: 'rec-todo' } });
    for (const [type, payload] of [
      ['artifacts:get', { projectRoot: sessionRoot, artifactId: 'untracked.txt' }],
      ['artifacts:list-all-files', { projectId: sessionRoot }],
      ['artifacts:list-folder', { projectId: sessionRoot, relDir: '' }],
      ['artifacts:search-content', { projectRoot: sessionRoot, query: 'ship' }],
      ['artifacts:read-binary', { absolutePath: path.join(sessionRoot, 'untracked.txt') }],
      ['artifacts:watch-project', { projectRoot: sessionRoot }],
      ['project:list-context', { projectPath: sessionRoot }],
    ] as const) {
      expect(await overRemote(type, payload), type).toMatchObject({ ok: false, error: 'not-allowed' });
    }
    // An untracked file and a missing one answer alike (no existence oracle), with their own code: not
    // not-allowed, which means the folder is not shared at all, so the phone can say recorded files DO open here.
    for (const name of ['untracked.txt', 'nope.md']) {
      expect(await overRemote('artifacts:resolve-path', { projectRoot: sessionRoot, path: path.join(sessionRoot, name) }), name).toEqual({ ok: false, error: 'not-tracked' });
    }
  });

  it('a malformed request answers bad-request, and the path lookup never runs', async () => {
    for (const [type, payload] of [
      ['artifacts:get', { projectRoot: root }], ['artifacts:list-all-files', {}], ['artifacts:list-folder', { projectId: root }],
      ['artifacts:watch-project', { projectRoot: 42 }],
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

    resolveSpy().mockClear();
    await overRemote('artifacts:resolve-path', { projectRoot: root, path: 'nope/x.md', sessionId: 'sess-1' });
    const phoneOpts = resolveSpy().mock.calls[0][2] as Record<string, unknown> | undefined;
    expect(phoneOpts?.nearSession).toBeUndefined();
    expect(phoneOpts?.refusePrivate).toBe(true);
    resolveSpy().mockClear();
    await overIpc('artifacts:resolve-path', { projectRoot: root, path: 'nope/x.md', sessionId: 'sess-1' });
    expect((resolveSpy().mock.calls[0][2] as any)?.nearSession).toMatchObject({ sessionId: 'sess-1' });
  });

  it('one socket may watch four folders; the fifth is too-many, re-watching is not a fifth, letting one go frees a slot', async () => {
    const who = fakeClient('sock-cap');
    (doors.server as any).clients.add(who.client);
    try {
      for (const cwd of capRoots.slice(0, 4)) expect((await overRemote('artifacts:watch-project', { projectRoot: cwd }, who)).ok).toBe(true);
      expect(await overRemote('artifacts:watch-project', { projectRoot: capRoots[4] }, who)).toMatchObject({ ok: false, error: 'too-many' });
      expect((await overRemote('artifacts:watch-project', { projectRoot: capRoots[0] }, who)).ok).toBe(true);
      await overRemote('artifacts:unwatch-project', { projectRoot: capRoots[0] }, who);
      expect((await overRemote('artifacts:watch-project', { projectRoot: capRoots[4] }, who)).ok).toBe(true);
    } finally {
      who.ws.emit('close');
      (doors.server as any).clients.delete(who.client);
    }
  });
});

describe('live refresh over remote', () => {
  it('a change on disk reaches the phone that watches, and a phone that disconnected is dropped from the watch', async () => {
    const a = fakeClient('sock-watch-a');
    const b = fakeClient('sock-watch-b');
    (doors.server as any).clients.add(a.client);
    (doors.server as any).clients.add(b.client);
    // The shipped grace is 60 s; short here so a dropped socket's watcher is CLOSED before the next subscriber arrives,
    // making the proof a watcher count rather than a frame count (a closed socket gets nothing either way).
    __setWatchGraceMsForTest(50);
    const started = __watchersStartedForTest();

    expect((await overRemote('artifacts:watch-project', { projectRoot: root }, a))?.ok).toBe(true);
    expect(__watchersStartedForTest()).toBe(started + 1);
    // A drops (the phone lost its connection): its subscription must go with it, or a phone that never returns pins the watcher forever.
    a.ws.emit('close');
    (doors.server as any).clients.delete(a.client);
    // With A's ref gone the watcher parks and closes after the grace; B's subscribe then starts a NEW one. Had A's ref
    // stayed, B would reuse the old one and no second start would be counted.
    // Each try subscribes B; if the old watcher is still parked (not yet closed) B is let go again so it can close.
    await vi.waitFor(async () => {
      await overRemote('artifacts:watch-project', { projectRoot: root }, b);
      if (__watchersStartedForTest() !== started + 2) {
        await overRemote('artifacts:unwatch-project', { projectRoot: root }, b);
        throw new Error('the first watcher has not closed yet');
      }
    });

    fs.writeFileSync(path.join(root, 'made-by-the-assistant.md'), '# new\n');
    await vi.waitFor(() => {
      expect(b.frames.some((f) => f.type === 'artifacts:changed' && f.payload?.kind === 'add')).toBe(true);
    }, { timeout: WATCH_EVENT_MS });
    const evt = b.frames.find((f) => f.type === 'artifacts:changed' && f.payload?.kind === 'add');
    expect(evt.payload).toMatchObject({ projectRoot: root, artifactId: 'made-by-the-assistant.md', by: 'external' });
    expect(a.frames.filter((f) => f.type === 'artifacts:changed')).toHaveLength(0);

    (doors.server as any).clients.delete(b.client);
    await overRemote('artifacts:unwatch-project', { projectRoot: root }, b);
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

  it('a name that climbs out of the folder returns no content on either door; a write goes nowhere, and a phone cannot save at all', async () => {
    const secret = path.join(outside, 'climb-target.md');
    fs.writeFileSync(secret, 'private text\n');
    const climbing = path.relative(root, secret);
    expect(climbing.startsWith('..')).toBe(true);
    for (const answer of [await overIpc('artifacts:get', { projectRoot: root, artifactId: climbing }), await overRemote('artifacts:get', { projectRoot: root, artifactId: climbing })]) {
      expect(answer.ok).toBe(false);
      expect(answer.content).toBeUndefined();
    }
    const write = (artifactId: string) => ({ projectRoot: root, projectId: root, projectName: 'fixture', artifactId, content: 'overwritten', sessionId: 's' });
    expect(await overIpc('artifacts:save', write(climbing))).toEqual({ ok: false, error: 'artifact-not-found' });
    expect(await overRemote('artifacts:save', write(climbing))).toMatchObject({ ok: false, unsupported: true });
    expect(fs.readFileSync(secret, 'utf8')).toBe('private text\n');

    const before = fs.readFileSync(path.join(root, 'notes.md'), 'utf8');
    expect(await overRemote('artifacts:save', write('notes.md'))).toMatchObject({ ok: false, unsupported: true });
    expect(fs.readFileSync(path.join(root, 'notes.md'), 'utf8')).toBe(before);
  });
});
