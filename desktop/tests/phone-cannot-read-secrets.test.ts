// Every file read a PHONE can reach refuses the phone deny list (a project's .git, saved logins, private keys, the
// app's own secrets), judged on the resolved path, and the computer's own window is unchanged. Also: a phone's
// fs:read-head is held to the folders the computer shows (plus the upload folder), and file:upload has a size cap
// and a sweep of old files. Real files, a real symlink, both doors driven end to end. SAFETY: never drop a refusal.
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// WHY a HOME of its own: the folder gate reads the saved-folders file under HOME and the deny list is anchored to HOME.
const ownHome = vi.hoisted(() => {
  const fsx = require('node:fs'); const osx = require('node:os'); const pathx = require('node:path');
  const dir: string = fsx.realpathSync(fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'yc-deny-home-')));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = dir; process.env.USERPROFILE = dir;
  return { dir, saved };
});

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

import { __resetProjectWatchersForTest } from '../src/main/artifacts/project-watcher';
import { isPhoneDeniedPath, isCredentialPath } from '../src/main/harness/tools/credential-paths';
import { normalizeTypedPath, isPhoneDeniedFile } from '../src/main/phone-read-deny';
import { MAX_UPLOAD_BYTES, UPLOAD_TOO_LARGE_SENTENCE, UPLOAD_FOLDER_FULL_SENTENCE, MAX_UPLOAD_FOLDER_BYTES, sweepOldUploads, uploadDir } from '../src/main/upload-store';
import { canSymlink } from './helpers/remote-download-host';
import { openDoors } from './helpers/phone-door';

const KEPT = 'kept-on-computer';
let project: string;      // a saved folder in the temp dir
let stranger: string;     // a folder the computer does not show
const home = ownHome.dir; // also a saved folder, so the home-anchored files are inside a known root
let doors: ReturnType<typeof openDoors>;
const phone = (type: string, payload?: any) => doors.overRemote(type, payload);
const computer = (channel: string, payload?: any) => doors.overIpc(channel, payload);
const b64 = (s: string) => Buffer.from(s).toString('base64');

beforeAll(() => {
  const tmp = (p: string) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
  project = tmp('yc-deny-project-'); stranger = tmp('yc-deny-stranger-');
  fs.writeFileSync(path.join(project, 'notes.md'), 'ordinary project file TOKEN-ORDINARY\n');
  fs.mkdirSync(path.join(project, '.git'));
  fs.writeFileSync(path.join(project, '.git', 'config'), '[remote "origin"]\n\turl = https://me:ghp_SECRET@github.com/me/repo.git\n');
  fs.writeFileSync(path.join(project, '.git-credentials'), 'https://me:ghp_SECRET@github.com\n');
  fs.writeFileSync(path.join(project, 'id_rsa'), 'PRIVATE-KEY-MATERIAL\n');
  fs.writeFileSync(path.join(project, 'deploy.pem'), 'PEM-MATERIAL\n');
  fs.writeFileSync(path.join(stranger, 'plain.txt'), 'outside every known folder\n');
  // The app's own secrets and a saved login in the (known) home folder.
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'youcoded-remote.json'), '{"passwordHash":"HASH"}');
  fs.writeFileSync(path.join(home, '.git-credentials'), 'https://me:ghp_HOME@github.com\n');
  if (canSymlink) {
    fs.symlinkSync(path.join(home, '.git-credentials'), path.join(project, 'innocent-link.txt'));
    fs.symlinkSync(path.join(home, '.git-credentials'), path.join(project, 'CLAUDE.md'));
  }
  fs.mkdirSync(path.join(project, '.ssh'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'youcoded-folders.json'), JSON.stringify([
    { path: project, nickname: 'p', addedAt: Date.now() }, { path: home, nickname: 'home', addedAt: Date.now() },
    // Saved on purpose: a person can save a .ssh or .git folder as a folder, so the search-root refusal is reachable.
    { path: path.join(project, '.ssh'), nickname: 'ssh', addedAt: Date.now() }, { path: path.join(project, '.git'), nickname: 'git', addedAt: Date.now() },
  ]));
  doors = openDoors();
});
afterAll(async () => {
  __resetProjectWatchersForTest();
  await doors?.cleanup();
  for (const dir of [project, stranger, home]) await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  for (const [k, v] of Object.entries(ownHome.saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

describe('the deny list itself', () => {
  it('the phone list extends the assistant\'s list; they share the app-secret and key-file names', () => {
    // Phone-only: a project's git config (the assistant needs it to help with git).
    expect(isCredentialPath('/home/u/proj/.git/config', '/home/u')).toBe(false);
    // Refused to the assistant too: private keys and the app's password files.
    expect(isCredentialPath('/home/u/proj/id_rsa', '/home/u')).toBe(true);
    expect(isCredentialPath('/home/u/.claude/youcoded-remote.json', '/home/u')).toBe(true);
  });

  it('every secret location is refused, and ordinary look-alikes are served', () => {
    for (const p of [
      '/home/u/p/.git/config', '/home/u/p/.GIT/hooks/pre-commit', '/home/u/p/.git-credentials', '/home/u/.netrc', '/home/u/p/.npmrc',
      '/home/u/p/id_rsa', '/home/u/p/id_ed25519', '/home/u/p/id_ecdsa', '/home/u/p/id_dsa', '/home/u/p/a.pem', '/home/u/p/A.KEY', '/home/u/p/a.p12',
      '/home/u/p/a.pfx', '/home/u/p/.ssh/config', '/home/u/.claude/youcoded-remote.json', '/home/u/.claude/youcoded-remote.dev.json',
      '/home/u/.claude/.remote-devices.json', '/home/u/.config/youcoded/native-secrets.json', '/home/u/.claude.json', '/home/u/.claude/.credentials.json',
      '/home/u/.config/youcoded/github-token.json', '/home/u/.config/youcoded/marketplace-auth.json', '/home/u/.config/youcoded/search-providers.json',
      '/home/u/.config/youcoded/page-connections.json', '/home/u/.config/rclone/rclone.conf', '/home/u/.gitconfig', '/home/u/.bash_history',
      '/home/u/.zsh_history', '/home/u/.local/share/fish/fish_history', '/home/u/.python_history', '/home/u/.node_repl_history', '/home/u/vault.kdbx',
      '/home/u/.vault-token', '/home/u/.aws/credentials', '/home/u/.config/gh/hosts.yml', '/home/u/p/.docker/config.json', '/home/u/.kube/config',
      '/home/u/p/id_rsa_work', '/home/u/p/id_ed25519.bak', '/home/u/p/ID_RSA',
    ]) expect(isPhoneDeniedPath(p, '/home/u'), p).toBe(true);
    // .env stays readable by design: artifacts:get serves it as the editing escape hatch.
    for (const p of ['/home/u/p/notes.md', '/home/u/p/.env', '/home/u/p/src/keys.ts', '/home/u/p/id_rsa.pub', '/home/u/p/id_ed25519_work.pub', '/home/u/p/.github/workflows/a.yml', '/home/u/p/gitconfig.md']) {
      expect(isPhoneDeniedPath(p, '/home/u'), p).toBe(false);
    }
  });

  it('Windows typed names (trailing dots, spaces, :stream suffixes) are stripped before matching, even for a file that does not exist', async () => {
    expect(normalizeTypedPath('c:/u/p/id_rsa.')).toBe('c:/u/p/id_rsa');
    expect(normalizeTypedPath('c:/u/p/id_rsa ')).toBe('c:/u/p/id_rsa');
    expect(normalizeTypedPath('c:/u/p/id_rsa::$DATA')).toBe('c:/u/p/id_rsa');
    expect(normalizeTypedPath('c:/u/p/.git./config')).toBe('c:/u/p/.git/config');
    expect(normalizeTypedPath('/home/u/p/notes.md')).toBe('/home/u/p/notes.md');
    expect(await isPhoneDeniedFile(path.join(project, 'nope', 'id_rsa.'))).toBe(true);
    expect(await isPhoneDeniedFile(path.join(project, 'nope', 'id_rsa::$DATA'))).toBe(true);
    expect(await isPhoneDeniedFile(path.join(project, 'nope', 'notes.md'))).toBe(false);
  });
});

describe('a phone asking for a secret file by every route', () => {
  // [label, absolute path, id relative to its folder, that folder]
  const inProject = () => ([
    ['.git/config', path.join(project, '.git', 'config'), '.git/config', project],
    ['.git-credentials in a project', path.join(project, '.git-credentials'), '.git-credentials', project],
    ['id_rsa in a project', path.join(project, 'id_rsa'), 'id_rsa', project],
    ['a .pem key', path.join(project, 'deploy.pem'), 'deploy.pem', project],
  ] as Array<[string, string, string, string]>);
  const inHome = () => ([
    ['the remote password file', path.join(home, '.claude', 'youcoded-remote.json'), '.claude/youcoded-remote.json', home],
    ['a saved login in home', path.join(home, '.git-credentials'), '.git-credentials', home],
  ] as Array<[string, string, string, string]>);

  it('is refused (and never sees the bytes) on get, read-binary, download and fs:read-head; the computer still reads it', async () => {
    for (const [label, abs, rel, folder] of [...inProject(), ...inHome()]) {
      const viaPhone = await phone('artifacts:get', { projectRoot: folder, artifactId: rel });
      expect(viaPhone, label).toMatchObject({ ok: false, error: KEPT });
      expect(JSON.stringify(viaPhone), label).not.toMatch(/SECRET|PRIVATE-KEY|PEM-MATERIAL|ghp_HOME|HASH/);
      const viaComputer = await computer('artifacts:get', { projectRoot: folder, artifactId: rel });
      expect(viaComputer.ok, label).toBe(true);
      expect(typeof viaComputer.content, label).toBe('string');

      expect(await phone('artifacts:read-binary', { absolutePath: abs }), label).toMatchObject({ ok: false, error: KEPT });
      expect((await computer('artifacts:read-binary', { absolutePath: abs })).ok, label).toBe(true);
      expect(await phone('artifacts:download', { absolutePath: abs }), label).toMatchObject({ ok: false, error: KEPT });
      // A phone's head-read is refused for EVERY file in a known folder (only its own uploads preview); a secret says why.
      const head = await phone('fs:read-head', { filePath: abs });
      expect(head.ok, label).toBe(false);
      expect((await computer('fs:read-head', { filePath: abs })).ok, label).toBe(true);
    }
    expect(await phone('fs:read-head', { filePath: path.join(project, '.git', 'config') })).toMatchObject({ error: KEPT });
    expect(await phone('fs:read-head', { filePath: path.join(home, '.claude', 'youcoded-remote.json') })).toMatchObject({ ok: false, error: KEPT });
    expect((await computer('artifacts:get', { projectRoot: home, artifactId: '.git-credentials' })).content).toContain('ghp_HOME');
  });

  it.skipIf(!canSymlink)('a link inside a project that points at a secret is refused by its resolved path, on every route', async () => {
    const link = path.join(project, 'innocent-link.txt');
    const viaGet = await phone('artifacts:get', { projectRoot: project, artifactId: 'innocent-link.txt' });
    expect(JSON.stringify(viaGet)).not.toContain('ghp_HOME');
    expect(viaGet.ok).toBe(false);
    for (const [type, payload] of [
      ['artifacts:read-binary', { absolutePath: link }], ['artifacts:download', { absolutePath: link }], ['fs:read-head', { filePath: link }],
    ] as const) expect(await phone(type, payload), type).toMatchObject({ ok: false, error: KEPT });

    // An instruction file that is a link to a secret: refused to a phone, read by the computer.
    const ctx = path.join(project, 'CLAUDE.md');
    expect(await phone('project:read-context-file', { projectPath: project, absolutePath: ctx })).toMatchObject({ ok: false, error: KEPT });
    expect((await computer('project:read-context-file', { projectPath: project, absolutePath: ctx })).content).toContain('ghp_HOME');
    // …and the listing gives a phone no description or size for it.
    const viaPhone = await phone('project:list-context', { projectPath: project });
    const row = (viaPhone.groups as any[]).flatMap((g) => g.files).find((f) => f.absolutePath?.endsWith('CLAUDE.md'));
    expect(row).toBeDefined();
    expect(row.description).toBeUndefined();
    expect(JSON.stringify(viaPhone)).not.toMatch(/ghp_?HOME/);
    expect(JSON.stringify(await computer('project:list-context', { projectPath: project }))).toContain('ghpHOME'); // the description drops underscores
  });

  it('an ordinary file is still served on every route, and .env stays readable by design', async () => {
    const r = await phone('artifacts:get', { projectRoot: project, artifactId: 'notes.md' });
    expect(r.ok).toBe(true);
    expect(r.content).toContain('TOKEN-ORDINARY');
    fs.writeFileSync(path.join(project, '.env'), 'A=1\n');
    expect((await phone('artifacts:get', { projectRoot: project, artifactId: '.env' })).ok).toBe(true);
    expect((await phone('artifacts:read-binary', { absolutePath: path.join(project, 'notes.md') })).ok).toBe(true);
    const dl = await phone('artifacts:download', { absolutePath: path.join(project, 'notes.md') });
    expect(dl.ok).toBe(true);
    expect(typeof dl.url).toBe('string');
  });

  it('path lookup, folder listing and search give a phone no record, listing or line of a denied file; the computer gets them', async () => {
    expect(await phone('artifacts:resolve-path', { projectRoot: project, path: 'id_rsa' })).toMatchObject({ ok: false, error: KEPT });
    expect((await computer('artifacts:resolve-path', { projectRoot: project, path: 'id_rsa' })).ok).toBe(true);
    expect((await phone('artifacts:resolve-path', { projectRoot: project, path: 'notes.md' })).ok).toBe(true);

    const git = { projectId: project, relDir: '.git', opts: { offset: 0 } };
    expect(await phone('artifacts:list-folder', git)).toMatchObject({ ok: false, error: KEPT });
    expect((await computer('artifacts:list-folder', git)).ok).toBe(true);
    expect((await phone('artifacts:list-folder', { ...git, relDir: '' })).ok).toBe(true);

    expect((await phone('artifacts:search-content', { projectRoot: project, query: 'ghp_SECRET' })).hits ?? []).toEqual([]);
    expect(((await computer('artifacts:search-content', { projectRoot: project, query: 'ghp_SECRET' })).hits ?? []).length).toBeGreaterThan(0);
    expect(((await phone('artifacts:search-content', { projectRoot: project, query: 'TOKEN-ORDINARY' })).hits ?? []).length).toBeGreaterThan(0);

    // Upper-case key names are skipped for a phone but found by the computer.
    fs.writeFileSync(path.join(project, 'ID_RSA'), 'UPPER-KEY-MARKER\n');
    fs.writeFileSync(path.join(project, 'X.KEY'), 'UPPER-KEY-MARKER\n');
    expect((await phone('artifacts:search-content', { projectRoot: project, query: 'UPPER-KEY-MARKER' })).hits ?? []).toEqual([]);
    expect(((await computer('artifacts:search-content', { projectRoot: project, query: 'UPPER-KEY-MARKER' })).hits ?? []).length).toBeGreaterThan(0);

    // A search root that is itself a .ssh or .git folder is refused to a phone.
    fs.writeFileSync(path.join(project, '.ssh', 'config'), 'Host SSH-HOST-MARKER\n');
    for (const searchRoot of [path.join(project, '.ssh'), path.join(project, '.git')]) {
      const r = await phone('artifacts:search-content', { projectRoot: searchRoot, query: 'SSH-HOST-MARKER' });
      expect(r.ok).toBe(false);
      expect(JSON.stringify(r)).not.toContain('SSH-HOST-MARKER');
    }
  });

  it('repo-info gives a phone the repository without the login in its address; the computer gets it as written', async () => {
    const viaPhone = await phone('project:repo-info', { projectPath: project });
    expect(viaPhone.ok).toBe(true);
    expect(viaPhone.remoteUrl).toBe('https://github.com/me/repo.git');
    expect(JSON.stringify(viaPhone)).not.toContain('ghp_SECRET');
    expect((await computer('project:repo-info', { projectPath: project })).remoteUrl).toContain('ghp_SECRET');
  });
});

describe('a phone reading the head of a file (fs:read-head)', () => {
  it('outside every folder the computer shows is not-allowed, existing or not (no existence oracle); the computer is not held', async () => {
    const f = path.join(stranger, 'plain.txt');
    expect(await phone('fs:read-head', { filePath: f })).toMatchObject({ ok: false, error: 'not-allowed' });
    expect((await computer('fs:read-head', { filePath: f })).ok).toBe(true);
    expect(await phone('fs:read-head', { filePath: path.join(stranger, 'nope.txt') })).toMatchObject({ ok: false, error: 'not-allowed' });
    // An ordinary file in a known folder is refused too: only the phone's own uploads preview.
    expect((await phone('fs:read-head', { filePath: path.join(project, 'notes.md') })).ok).toBe(false);
    expect((await computer('fs:read-head', { filePath: path.join(project, 'notes.md') })).ok).toBe(true);
  });

  it('a request with a relative path, an empty path or no path is refused before any file is opened', async () => {
    // 'package.json' exists relative to where the tests run, so a phone that got past the check would be handed it.
    for (const filePath of ['package.json', '../package.json', '', undefined, 42]) {
      const answer = await phone('fs:read-head', { filePath });
      expect(answer.ok).toBe(false);
      expect(answer.content ?? answer.data ?? answer.head).toBeUndefined();
    }
  });

  it.skipIf(!canSymlink)('a link placed in the upload folder that points at a project file is refused', async () => {
    fs.mkdirSync(uploadDir(), { recursive: true });
    const link = path.join(uploadDir(), `deny-test-link-${process.pid}.txt`);
    fs.symlinkSync(path.join(project, 'notes.md'), link);
    try { expect(await phone('fs:read-head', { filePath: link })).toMatchObject({ ok: false, error: 'not-allowed' }); }
    finally { fs.rmSync(link, { force: true }); }
  });
});

describe('a phone uploading a file', () => {
  it('its own upload previews (the one folder outside the known roots it may read); a name with separators and control characters stays inside the upload folder', async () => {
    const up = await phone('file:upload', { name: 'photo-notes.md', data: b64('# attached\n') });
    expect(typeof up.path).toBe('string');
    const head = await phone('fs:read-head', { filePath: up.path });
    expect(head).toMatchObject({ ok: true });
    expect(head.text).toContain('# attached');
    await fs.promises.rm(up.path, { force: true });

    const odd = await phone('file:upload', { name: '../../x\u0000y\n.txt', data: b64('a') });
    expect(path.dirname(odd.path)).toBe(uploadDir());
    expect(path.basename(odd.path)).not.toMatch(/[\u0000\n/\\]/);
    await fs.promises.rm(odd.path, { force: true });
  });

  it('a file over the cap is refused and nothing is written; one under the cap is accepted', async () => {
    // WHY by name, not by the folder's file count: the upload folder is one shared place and other test files upload into
    // it at the same time, so a count moved under this test on a busy machine (13 became 12) without any bug.
    const bigName = `refused-big-${process.pid}.bin`;
    const refused = await phone('file:upload', { name: bigName, data: Buffer.alloc(MAX_UPLOAD_BYTES + 1024, 1).toString('base64') });
    expect(refused).toEqual({ error: UPLOAD_TOO_LARGE_SENTENCE });
    expect(fs.existsSync(uploadDir()) ? fs.readdirSync(uploadDir()).filter((f) => f.includes(bigName)) : []).toEqual([]);
    const ok = await phone('file:upload', { name: 'ok.bin', data: Buffer.alloc(1024 * 1024, 1).toString('base64') });
    expect(typeof ok.path).toBe('string');
    await fs.promises.rm(ok.path, { force: true });
  });

  it('when the upload folder is over its total ceiling a new upload is refused with its own message (not the size one); it works again once there is room', async () => {
    fs.mkdirSync(uploadDir(), { recursive: true });
    const filler = path.join(uploadDir(), `deny-test-filler-${process.pid}`);
    const fd = fs.openSync(filler, 'w'); fs.ftruncateSync(fd, MAX_UPLOAD_FOLDER_BYTES); fs.closeSync(fd);
    try {
      expect(await phone('file:upload', { name: 'x.txt', data: b64('hello') })).toEqual({ error: UPLOAD_FOLDER_FULL_SENTENCE });
      expect(UPLOAD_FOLDER_FULL_SENTENCE).not.toBe(UPLOAD_TOO_LARGE_SENTENCE);
    } finally { fs.rmSync(filler, { force: true }); }
    const ok = await phone('file:upload', { name: 'x.txt', data: b64('hello') });
    expect(typeof ok.path).toBe('string');
    fs.rmSync(ok.path, { force: true });
  });

  it('the sweep removes only old regular files directly inside the folder it is given, and nothing outside', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-sweep-'));
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-sweep-else-'));
    try {
      const old = path.join(dir, 'old.txt'); const fresh = path.join(dir, 'fresh.txt');
      fs.writeFileSync(old, 'o'); fs.writeFileSync(fresh, 'f');
      fs.mkdirSync(path.join(dir, 'sub')); fs.writeFileSync(path.join(dir, 'sub', 'inner.txt'), 'i');
      const outsideFile = path.join(elsewhere, 'precious.txt'); fs.writeFileSync(outsideFile, 'p');
      if (canSymlink) fs.symlinkSync(outsideFile, path.join(dir, 'link-out.txt'));
      const now = Date.now();
      const longAgo = new Date(now - 2 * 3600_000);
      fs.utimesSync(old, longAgo, longAgo);
      fs.utimesSync(path.join(dir, 'sub', 'inner.txt'), longAgo, longAgo);
      if (canSymlink) fs.lutimesSync(path.join(dir, 'link-out.txt'), longAgo, longAgo);
      expect(await sweepOldUploads(dir, 3600_000, now)).toBe(1);
      expect(fs.existsSync(old)).toBe(false);
      expect(fs.existsSync(fresh)).toBe(true);
      expect(fs.existsSync(path.join(dir, 'sub', 'inner.txt'))).toBe(true);
      expect(fs.existsSync(outsideFile)).toBe(true);
      expect(await sweepOldUploads(path.join(dir, 'missing'), 1, now)).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(elsewhere, { recursive: true, force: true });
    }
  });
});
