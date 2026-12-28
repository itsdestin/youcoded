// The rules for which folders are shared on another device's say-so (share-guard.ts) and the private ignore line for the hidden folder (git-exclude.ts), on real folders.
import fs from 'fs';
import { execFileSync } from 'child_process';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { checkShareable, cannotShareWhy, outsideHomeRefusal } from '../../../src/main/mesh/files/share-guard';
import { CANNOT_SHARE_WHY, headBody, infoBody, parseHeadBody, parseInfoBody } from '../../../src/main/mesh/files/fetch-wire';
import { encode, decode } from '../../../src/main/mesh/crypto/cbor';
import { hasMeshMarker, hasOriginRemote, overlapsMeshRoot, setMeshRoot, writeMeshMarker } from '../../../src/main/mesh/files/mesh-roots';
import { ManagedRoots } from '../../../src/main/sync-spaces/managed-roots';
import { surveyFolder } from '../../../src/main/mesh/files/survey';
import { ensureYoucodedExcluded } from '../../../src/main/mesh/files/git-exclude';
import { tmp } from '../helpers';

const input = (folder: string, home: string, over: Record<string, unknown> = {}) => ({ folder, home, appData: path.join(home, '..', 'app-data-none'), shared: [], otherChatFolders: [], evidence: async () => true, oldSyncOwns: async () => false, ...over });

describe('places outside the home folder (a table for every system)', () => {
  const allowed: Array<[string, NodeJS.Platform]> = [
    ['/mnt/data/proj', 'linux'], ['/media/anna/disk/proj', 'linux'], ['/run/media/anna/disk/proj', 'linux'], ['/Volumes/Disk/proj', 'darwin'],
    ['D:\\proj', 'win32'], ['\\\\srv\\share\\proj', 'win32'], ['/srv/work/app', 'linux'], ['/opt/proj', 'linux'], ['/data/work/app', 'linux'], ['E:\\work\\app', 'win32'],
  ];
  const refused: Array<[string, NodeJS.Platform, string]> = [
    ['/etc', 'linux', 'system'], ['/etc/nginx', 'linux', 'system'], ['/usr/local/x', 'linux', 'system'], ['/var/lib/x', 'linux', 'system'], ['/bin', 'linux', 'system'], ['/sbin/x', 'linux', 'system'],
    ['/lib64/x', 'linux', 'system'], ['/boot/x', 'linux', 'system'], ['/dev/x', 'linux', 'system'], ['/proc/1', 'linux', 'system'], ['/sys/x', 'linux', 'system'], ['/root/x', 'linux', 'system'],
    ['/tmp/proj', 'linux', 'system'], ['/run', 'linux', 'system'], ['/run/user/1000/x', 'linux', 'system'],
    ['/home/other/proj', 'linux', 'users'], ['/Users/other/proj', 'darwin', 'users'],
    ['/System/x', 'darwin', 'system'], ['/Library/x', 'darwin', 'system'], ['/Applications/x', 'darwin', 'system'],
    ['/mnt/data', 'linux', 'too-close-to-root'], ['/mnt', 'linux', 'too-close-to-root'], ['/media/anna/disk', 'linux', 'too-close-to-root'], ['/run/media/anna/disk', 'linux', 'too-close-to-root'],
    ['/Volumes/Disk', 'darwin', 'too-close-to-root'], ['/srv', 'linux', 'too-close-to-root'], ['/opt', 'linux', 'too-close-to-root'], ['/data', 'linux', 'too-close-to-root'],
    ['C:\\Windows\\x', 'win32', 'system'], ['C:\\Program Files\\x', 'win32', 'system'], ['C:\\Program Files (x86)\\x', 'win32', 'system'], ['C:\\ProgramData\\x', 'win32', 'system'], ['C:\\Users\\other\\x', 'win32', 'users'],
  ];
  it.each(allowed)('%s is a place a project may be', (p, platform) => { expect(outsideHomeRefusal(p, platform)).toBeNull(); });
  it.each(refused)('%s is refused (%s)', (p, platform, why) => { expect(outsideHomeRefusal(p, platform)).toBe(why); });
  it('every refusal word maps to a word from the closed list the other device is told, and an unknown word maps to the general one', () => {
    for (const w of ['not-absolute', 'no-home', 'missing', 'link', 'not-a-folder', 'root', 'home', 'app-data', 'hidden', 'container', 'system', 'users', 'too-close-to-root', 'overlap', 'holds-other-projects', 'old-sync', 'no-local-chat', 'something-new'])
      expect(CANNOT_SHARE_WHY).toContain(cannotShareWhy(w));
    expect(cannotShareWhy('system')).toBe('system-location'); expect(cannotShareWhy('too-close-to-root')).toBe('top-of-drive'); expect(cannotShareWhy('link')).toBe('linked-folder');
    expect(cannotShareWhy('holds-other-projects')).toBe('contains-other-projects'); expect(cannotShareWhy('hidden')).toBe('hidden-location');
  });
  it('the reason travels on the wire in an answer and in a head, and an unknown word is refused', () => {
    const info = parseInfoBody(decode(encode(infoBody({ id: 'a'.repeat(16), ok: false, reason: 'cannot-share', why: 'system-location' }))));
    expect(info).toMatchObject({ ok: false, reason: 'cannot-share', why: 'system-location' });
    const head = parseHeadBody(decode(encode(headBody({ id: 'a'.repeat(16), ok: false, reason: 'cannot-share', why: 'top-of-drive' }))));
    expect(head).toMatchObject({ ok: false, reason: 'cannot-share', why: 'top-of-drive' });
    expect(() => parseInfoBody(decode(encode({ id: 'a'.repeat(16), ok: false, reason: 'cannot-share', why: '/etc/passwd' })))).toThrow();
  });
});

describe('which folders a holder will share', () => {
  it('needs an absolute path, a real folder (never a link), and local evidence last', async () => {
    const home = fs.realpathSync(tmp('sg-')); const p = path.join(home, 'proj'); fs.mkdirSync(p);
    expect(await checkShareable(input('proj', home))).toEqual({ ok: false, why: 'not-absolute' });
    expect(await checkShareable(input(path.join(home, 'nope'), home))).toEqual({ ok: false, why: 'missing' });
    const l = path.join(home, 'l'); fs.symlinkSync(p, l); expect(await checkShareable(input(l, home))).toEqual({ ok: false, why: 'link' });
    expect(await checkShareable(input(p, home, { evidence: async () => false }))).toEqual({ ok: false, why: 'no-local-chat' });
    expect(await checkShareable(input(p, home))).toEqual({ ok: true, real: p });
    expect(await checkShareable({ ...input(p, home), home: null })).toEqual({ ok: false, why: 'no-home' });
  });
  it('outside the home folder: system places, other users\' homes, and anything near a drive or mount root are refused; a deeper plain folder is fine only with evidence', async () => {
    const home = fs.realpathSync(tmp('sg-'));
    const places = process.platform === 'win32' ? ['C:\\Windows', 'C:\\Program Files', 'C:\\ProgramData', 'C:\\Users', 'C:\\'] : ['/etc', '/usr', '/var', '/tmp', '/root', '/'];
    for (const f of places) expect((await checkShareable(input(f, home))).ok, f).toBe(false);
    const base = fs.realpathSync(tmp('sg-out-')); const deep = path.join(base, 'a', 'proj'); fs.mkdirSync(deep, { recursive: true });
    expect((await checkShareable(input(deep, home))).ok).toBe(false);                    // under /tmp: a system place
  });
  it('under the home folder: hidden folders and the container folders themselves are refused, their subfolders are fine', async () => {
    const home = fs.realpathSync(tmp('sg-')); const mk = (...p: string[]) => { const d = path.join(home, ...p); fs.mkdirSync(d, { recursive: true }); return d; };
    expect(await checkShareable(input(mk('.config', 'x'), home))).toEqual({ ok: false, why: 'hidden' });
    expect(await checkShareable(input(mk('Documents'), home))).toEqual({ ok: false, why: 'container' });
    expect(await checkShareable(input(mk('OneDrive - Work'), home))).toEqual({ ok: false, why: 'container' });
    expect(await checkShareable(input(home, home))).toEqual({ ok: false, why: 'home' });
    expect((await checkShareable(input(mk('Documents', 'Thesis'), home))).ok).toBe(true);
  });
  it('this app\'s own data and a project already shared (or one inside it) are refused', async () => {
    const home = fs.realpathSync(tmp('sg-')); const app = path.join(home, 'appdata'); fs.mkdirSync(path.join(app, 'x'), { recursive: true }); const sh = path.join(home, 'shared'); fs.mkdirSync(path.join(sh, 'in'), { recursive: true });
    expect(await checkShareable(input(path.join(app, 'x'), home, { appData: app }))).toEqual({ ok: false, why: 'app-data' });
    expect(await checkShareable(input(path.join(sh, 'in'), home, { shared: [sh] }))).toEqual({ ok: false, why: 'overlap' });
    expect((await checkShareable(input(sh, home, { shared: [sh] }))).ok).toBe(true);     // the same folder again is not an overlap (it is registered once)
  });
});

describe('the hidden folder is kept out of the project\'s own git', () => {
  const git = (root: string): string => { fs.mkdirSync(path.join(root, '.git', 'info'), { recursive: true }); return path.join(root, '.git', 'info', 'exclude'); };
  it('adds one private line, once, and never touches the tracked ignore file', async () => {
    const root = tmp('ex-'); const ex = git(root); fs.writeFileSync(path.join(root, '.gitignore'), 'dist/\n'); fs.writeFileSync(ex, '# mine');
    await ensureYoucodedExcluded(root); await ensureYoucodedExcluded(root);
    expect(fs.readFileSync(ex, 'utf8')).toBe('# mine\n.youcoded/\n'); expect(fs.readFileSync(path.join(root, '.gitignore'), 'utf8')).toBe('dist/\n');
  });
  it('does nothing when it is already ignored, when there is no repository, or when .git is a file (a linked work tree)', async () => {
    const a = tmp('ex-'); const exA = git(a); fs.writeFileSync(path.join(a, '.gitignore'), '/.youcoded\n'); await ensureYoucodedExcluded(a); expect(fs.existsSync(exA)).toBe(false);
    const b = tmp('ex-'); await ensureYoucodedExcluded(b); expect(fs.existsSync(path.join(b, '.git'))).toBe(false);
    const c = tmp('ex-'); fs.writeFileSync(path.join(c, '.git'), 'gitdir: /elsewhere\n'); await ensureYoucodedExcluded(c); expect(fs.readFileSync(path.join(c, '.git'), 'utf8')).toBe('gitdir: /elsewhere\n');
  });
  it('a failure to write is logged and never thrown', async () => {
    const root = tmp('ex-'); const ex = git(root); fs.mkdirSync(ex); const notes: string[] = [];
    await ensureYoucodedExcluded(root, (n) => notes.push(n)); expect(notes).toHaveLength(1);
  });
});

describe('mesh\'s own hidden history is told from the older sync\'s by a positive mark', () => {
  it('the mark is written by mesh; a history with an origin remote is the older sync\'s; overlap is equal, inside or above', async () => {
    const root = fs.realpathSync(tmp('mk-'));
    expect(await hasMeshMarker(root)).toBe(false); await writeMeshMarker(root); expect(await hasMeshMarker(root)).toBe(true);
    expect(fs.readdirSync(path.join(root, '.youcoded'))).toEqual(['mesh-files']);                      // only mesh's own part of the hidden folder
    expect(await hasOriginRemote(root)).toBe(false);
    fs.mkdirSync(path.join(root, '.youcoded', 'sync.git'), { recursive: true });
    fs.writeFileSync(path.join(root, '.youcoded', 'sync.git', 'config'), '[core]\n\tbare = false\n[remote "origin"]\n\turl = https://example.invalid/x.git\n');
    expect(await hasOriginRemote(root)).toBe(true);
    const a = path.join(root, 'a'); setMeshRoot(a, true);
    try { expect([a, path.join(a, 'in'), root, path.join(root, 'b')].map(overlapsMeshRoot)).toEqual([true, true, true, false]); } finally { setMeshRoot(a, false); }
    expect(overlapsMeshRoot(a)).toBe(false);
  });
  it('the older sync does not list a folder the project-files sharing syncs, and lists it again when that stops', () => {
    const base = fs.realpathSync(tmp('mr-')); const roots = new ManagedRoots(base); roots.ensure();
    const keep = path.join(roots.projectsRoot, 'keep'); const mine = path.join(roots.projectsRoot, 'mine'); fs.mkdirSync(keep); fs.mkdirSync(mine);
    expect(roots.spaces().map((x) => x.id)).toContain('project:mine');
    setMeshRoot(mine, true);
    try { const ids = roots.spaces().map((x) => x.id); expect(ids).toContain('project:keep'); expect(ids).not.toContain('project:mine'); } finally { setMeshRoot(mine, false); }
    expect(roots.spaces().map((x) => x.id)).toContain('project:mine');
  });
});

describe('the private ignore line is never written through a link', () => {
  it('a link for .git/info or for the exclude file is left alone (nothing is written where it points)', async () => {
    const outside = fs.realpathSync(tmp('ex-out-')); const a = tmp('ex-'); fs.mkdirSync(path.join(a, '.git'), { recursive: true }); fs.symlinkSync(outside, path.join(a, '.git', 'info'));
    const notes: string[] = []; await ensureYoucodedExcluded(a, (n) => notes.push(n));
    expect(fs.readdirSync(outside)).toEqual([]); expect(notes).toHaveLength(1);
    const b = tmp('ex-'); fs.mkdirSync(path.join(b, '.git', 'info'), { recursive: true }); const target = path.join(outside, 'target.txt'); fs.writeFileSync(target, 'theirs\n');
    fs.symlinkSync(target, path.join(b, '.git', 'info', 'exclude')); await ensureYoucodedExcluded(b);
    expect(fs.readFileSync(target, 'utf8')).toBe('theirs\n');
  });
});

describe('the look at a folder agrees with the real first snapshot about a repository inside the project', () => {
  it('a folder that is a git repository of its own inside the project does not stand in the way: the look leaves it out, like the snapshot', async () => {
    const root = fs.realpathSync(tmp('sv-')); fs.writeFileSync(path.join(root, 'a.txt'), 'a\n'); fs.symlinkSync('a.txt', path.join(root, 'ln'));
    const nested = path.join(root, 'vendor', 'lib'); fs.mkdirSync(nested, { recursive: true }); execFileSync('git', ['init', '-q', nested]); fs.writeFileSync(path.join(nested, 'x.txt'), 'x\n');
    const look = await surveyFolder(root, { workDir: fs.realpathSync(tmp('sv-work-')) });
    expect(look.cut).toBe(false); expect(look.issues).toEqual([]); expect(look.files).toBe(1);
  });
});
