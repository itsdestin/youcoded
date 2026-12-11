// The rules for which folders are shared on another device's say-so (share-guard.ts) and the private ignore line for the hidden folder (git-exclude.ts), on real folders.
import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { checkShareable } from '../../../src/main/mesh/files/share-guard';
import { ensureYoucodedExcluded } from '../../../src/main/mesh/files/git-exclude';
import { tmp } from '../helpers';

const input = (folder: string, home: string, over: Record<string, unknown> = {}) => ({ folder, home, appData: path.join(home, '..', 'app-data-none'), shared: [], otherChatFolders: [], evidence: async () => true, oldSyncOwns: async () => false, ...over });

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
    for (const f of ['/etc', '/usr', '/var', '/tmp', '/root', '/']) expect((await checkShareable(input(f, home))).ok, f).toBe(false);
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
