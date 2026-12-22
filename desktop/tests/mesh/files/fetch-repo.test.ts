// The project's own git history on a first copy (second step of the copy): all-or-nothing, nothing recorded as deleted, and a skipped history is visible.
import { execFileSync } from 'node:child_process';
import fs from 'fs';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
import { CarrierGit } from '../../../src/main/mesh/files/git-run';
import { createHash, randomBytes } from 'crypto';
import { CHAT, jobRig } from './fetch-rig';

const git = (cwd: string, ...a: string[]): string => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' }).trim();
function repoOnA(folder: string): void {
  git(folder, 'init', '-q', '--initial-branch=trunk'); fs.appendFileSync(path.join(folder, '.git', 'info', 'exclude'), '.youcoded/\n');   // as the app does on the sender
  fs.writeFileSync(path.join(folder, 'a.txt'), 'one\n'); fs.writeFileSync(path.join(folder, '.env'), 'KEY=1\n');
  git(folder, 'add', '-A'); git(folder, 'add', '-f', '.env'); git(folder, 'commit', '-qm', 'first');   // the secret file is IN the sender's history (a person committed it)
}
const dest = (r: { homeB: string }): string => path.join(r.homeB, 'A', 'work');

describe('the project\'s own git history on a first copy', () => {
  // WHY (run 3): "about 4 minutes of placing with no visible change" was the history download; its bytes now move the strip
  it('the history download reports its bytes as progress under "placing" (the strip moves)', async () => {
    const r = await jobRig({ homeA: (base) => base }); repoOnA(r.folderA); fs.writeFileSync(path.join(r.folderA, 'big.bin'), Buffer.alloc(900_000, 7)); git(r.folderA, 'add', 'big.bin'); git(r.folderA, 'commit', '-qm', 'big');
    expect((await r.fetcher.start(CHAT)).ok).toBe(true); await r.fetcher.idle();
    const placing = (r.events as Array<{ type: string; phase?: string; bytesDone: number; bytesTotal: number }>).filter((e) => e.type === 'progress' && e.phase === 'placing');
    expect(placing.length).toBeGreaterThan(1);
    expect(placing[placing.length - 1].bytesDone).toBe(placing[placing.length - 1].bytesTotal);
    expect(new Set(placing.map((e) => e.bytesDone)).size).toBeGreaterThan(1);   // the numbers change
  }, 60000);


  it('a fetch that fails leaves NO .git (and no temp folder), so a later attempt starts again', async () => {
    const r = await jobRig({ homeA: (base) => base }); repoOnA(r.folderA);
    const orig = CarrierGit.prototype.run;
    const spy = vi.spyOn(CarrierGit.prototype, 'run').mockImplementation(function (this: CarrierGit, args: string[], o?: Parameters<CarrierGit['run']>[1]) { if (args[0] === 'read-tree' && this.gitDir.includes('.yc-git-')) return Promise.reject(new Error('killed half way')); return orig.call(this, args, o); });
    try {
      expect((await r.fetcher.start(CHAT)).ok).toBe(true); await r.fetcher.idle();
    } finally { spy.mockRestore(); }
    expect(r.events.filter((e) => e.type === 'failed')).toEqual([]); expect(r.events.some((e) => e.type === 'done')).toBe(true);                       // the files and sync are whole
    expect(fs.existsSync(path.join(dest(r), '.git'))).toBe(false);
    expect(fs.readdirSync(path.dirname(dest(r)))).toEqual(['work']);                  // nothing half-built beside it
  }, 60000);

  it('a path the copy did not bring (a committed secret) is not recorded as deleted; the branch name is the sender\'s', async () => {
    const r = await jobRig({ homeA: (base) => base }); repoOnA(r.folderA);
    expect((await r.fetcher.start(CHAT)).ok).toBe(true); await r.fetcher.idle();
    const d = dest(r);
    expect(fs.existsSync(path.join(d, '.env'))).toBe(false);
    expect(git(d, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('trunk');
    expect(git(d, 'log', '--format=%s')).toBe('first');
    expect(git(d, 'status', '--porcelain')).toBe('');                                  // no " D .env"
    git(d, 'add', '-A'); expect(git(d, 'status', '--porcelain')).toBe('');            // and `add -A` does not stage a deletion
  }, 60000);

  // WHY: a stash is work a person put aside (often with keys or half-written things in it). The other device never takes it in, so it must not be sent either.
  it('the whole-history bundle carries branches and tags, never stashes', async () => {
    const r = await jobRig({ homeA: (base) => base }); repoOnA(r.folderA);
    fs.writeFileSync(path.join(r.folderA, 'a.txt'), 'put aside\n'); git(r.folderA, 'stash', '-q');
    const orig = CarrierGit.prototype.run; const sent: string[] = [];
    const spy = vi.spyOn(CarrierGit.prototype, 'run').mockImplementation(async function (this: CarrierGit, args: string[], o?: Parameters<CarrierGit['run']>[1]) {
      if (args[0] === 'rev-list' && args.includes('--objects')) throw new Error('no short history this time');
      const out = await orig.call(this, args, o);
      if (args[0] === 'bundle' && args[1] === 'create' && args.includes('--branches')) sent.push((await orig.call(this, ['bundle', 'list-heads', args[3]])).out);
      return out;
    });
    try { expect((await r.fetcher.start(CHAT)).ok).toBe(true); await r.fetcher.idle(); } finally { spy.mockRestore(); }
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('refs/heads/trunk');
    expect(sent[0]).not.toContain('stash');
    expect(git(dest(r), 'log', '--format=%s')).toBe('first');
  }, 60000);

  // WHY: the arriving history was taken as it came. A branch holding files inside this app's own folder would overwrite that folder when checked out.
  it('a branch that holds files for this app\'s own folder: the history is not copied, and the list says so', async () => {
    const noted: Array<[string, string]> = [];
    const r = await jobRig({ homeA: (base) => base }, { noteProblem: (f, why) => { noted.push([f, why]); } }); repoOnA(r.folderA);
    const put = (args: string[], input?: string): string => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t', ...args], { cwd: r.folderA, encoding: 'utf8', input }).trim();
    const blob = put(['hash-object', '-w', '--stdin'], 'x\n');
    const inner = put(['mktree'], `100644 blob ${blob}\tconfig\n`);
    const top = put(['mktree'], `040000 tree ${inner}\t.youcoded\n`);
    put(['branch', 'other', put(['commit-tree', top, '-m', 'other'])]);
    expect((await r.fetcher.start(CHAT)).ok).toBe(true); await r.fetcher.idle();
    expect(noted).toEqual([[dest(r), 'history-not-copied']]);
    expect(fs.existsSync(path.join(dest(r), '.git'))).toBe(false);
    expect(fs.readdirSync(path.dirname(dest(r)))).toEqual(['work']);
  }, 60000);

  it('a history too large to copy is put on the project\'s sync problems list', async () => {
    const noted: Array<[string, string]> = [];
    const r = await jobRig({ homeA: (base) => base }, { noteProblem: (f, why) => { noted.push([f, why]); } }); repoOnA(r.folderA);
    const orig = r.client.begin.bind(r.client);
    r.client.begin = (async (...a: Parameters<typeof orig>) => (a[4] ? { ok: false as const, reason: 'too-large' as const } : orig(...a))) as typeof r.client.begin;
    expect((await r.fetcher.start(CHAT)).ok).toBe(true); await r.fetcher.idle();
    expect(noted).toEqual([[dest(r), 'history-not-copied']]);
    expect(fs.existsSync(path.join(dest(r), '.git'))).toBe(false);
  }, 60000);

  // WHY (owner: "halve the first copy"): the history leaves out what the files copy already carried; the result must be the same repository
  const sha = (f: string): string => createHash('sha256').update(fs.readFileSync(f)).digest('hex');
  function bigProject(folder: string): void {
    git(folder, 'init', '-q', '--initial-branch=main'); fs.appendFileSync(path.join(folder, '.git', 'info', 'exclude'), '.youcoded/\n');
    fs.writeFileSync(path.join(folder, '.gitignore'), 'ignored.log\n');
    fs.writeFileSync(path.join(folder, 'big1.bin'), randomBytes(1_500_000)); fs.writeFileSync(path.join(folder, 'big2.bin'), randomBytes(1_500_000)); fs.writeFileSync(path.join(folder, 'gone.txt'), 'will be deleted\n');
    fs.writeFileSync(path.join(folder, 'edit.txt'), 'v1\n'); git(folder, 'add', '-A'); git(folder, 'commit', '-qm', 'c1');
    fs.writeFileSync(path.join(folder, 'edit.txt'), 'v2\n'); git(folder, 'commit', '-qam', 'c2'); git(folder, 'tag', 'v1'); git(folder, 'branch', 'side');
    fs.writeFileSync(path.join(folder, 'edit.txt'), 'v3 not committed\n');              // modified
    fs.writeFileSync(path.join(folder, 'new.txt'), 'untracked\n'); fs.writeFileSync(path.join(folder, 'ignored.log'), 'ignored\n');   // untracked, ignored
    fs.rmSync(path.join(folder, 'gone.txt'));                                                                                    // deleted in the worktree
  }
  const snapshotOf = (d: string): Record<string, string> => Object.fromEntries([
    ['log', git(d, 'log', '--all', '--format=%H %D')], ['refs', git(d, 'for-each-ref')], ['head', git(d, 'symbolic-ref', 'HEAD')],
    ['index', git(d, 'ls-files', '-s')], ['status', git(d, 'status', '--porcelain')], ['fsck', git(d, 'fsck', '--full', '--no-dangling')],
    ...['big1.bin', 'big2.bin', 'edit.txt', 'new.txt', '.gitignore'].map((f) => [f, sha(path.join(d, f))]), ['ignored', String(fs.existsSync(path.join(d, 'ignored.log')))], ['gone', String(fs.existsSync(path.join(d, 'gone.txt')))],
  ].map(([k, v]) => [k, v] as [string, string]));
  const placingTotal = (events: unknown[]): number => { const p = (events as Array<{ type: string; phase?: string; bytesTotal: number }>).filter((e) => e.type === 'progress' && e.phase === 'placing'); return p[p.length - 1].bytesTotal; };

  it('the history leaves out what the files carried: far fewer bytes, and the repository is the same as the sender\'s (tracked, modified, untracked, deleted, ignored)', async () => {
    const r = await jobRig({ homeA: (base) => base }); bigProject(r.folderA);
    expect((await r.fetcher.start(CHAT)).ok).toBe(true); await r.fetcher.idle();
    const d = dest(r); const whole = execFileSync('git', ['bundle', 'create', '-', '--all'], { cwd: r.folderA, maxBuffer: 1 << 30 }).length;
    expect(placingTotal(r.events)).toBeLessThan(whole / 4);                       // the two 1.5 MB files are not sent again
    const got = snapshotOf(d); const want = snapshotOf(r.folderA);
    // the secrets and over-limit files do not apply here (none); the working tree and repository must match what the sender has
    expect(got.log).toBe(want.log); expect(got.refs).toBe(want.refs); expect(got.head).toBe(want.head); expect(got.index).toBe(want.index);
    expect(got.status).toBe(want.status.replace(/\n? D gone\.txt/, ''));   // a file deleted on the sender is not brought and is not shown as a deletion here (as before)
    expect(got.fsck).toBe(want.fsck);
    for (const k of ['big1.bin', 'big2.bin', 'new.txt', '.gitignore', 'gone']) expect(got[k], k).toBe(want[k]);
    expect(got.ignored).toBe('false');                                            // ignored files are not copied (the carrier's rule, as before)
    expect(fs.readFileSync(path.join(d, 'edit.txt'), 'utf8')).toBe('v3 not committed\n');
    expect(fs.existsSync(path.join(d, '.git', 'objects', 'info', 'alternates'))).toBe(false);   // it stands alone
  }, 90000);

  it('when the short history does not check out, the whole history is asked for and the result is the same', async () => {
    const r = await jobRig({ homeA: (base) => base }); bigProject(r.folderA);
    const orig = CarrierGit.prototype.run; let failed = 0;
    const spy = vi.spyOn(CarrierGit.prototype, 'run').mockImplementation(function (this: CarrierGit, args: string[], o?: Parameters<CarrierGit['run']>[1]) { if (args[0] === 'repack' && this.gitDir.includes('.yc-git-') && failed++ === 0) return Promise.reject(new Error('the borrowed objects are not all there')); return orig.call(this, args, o); });
    try { expect((await r.fetcher.start(CHAT)).ok).toBe(true); await r.fetcher.idle(); } finally { spy.mockRestore(); }
    const d = dest(r); expect(failed).toBe(1);
    expect(placingTotal(r.events)).toBeGreaterThan(2_500_000);                    // the second try carried everything
    expect(git(d, 'log', '--all', '--format=%H %D')).toBe(git(r.folderA, 'log', '--all', '--format=%H %D'));
    expect(git(d, 'fsck', '--full', '--no-dangling')).toBe('');
    expect(fs.readdirSync(path.dirname(d))).toEqual(['work']);
  }, 90000);

  // WHY (review): a killed app leaves `.<name>.yc-git-*` beside the project for ever; only ours, precisely matched, old and unused, are removed
  it('leftover history folders from a killed app are swept (only ours, old, shaped like a repository, beside the project), before a copy and at start', async () => {
    const r = await jobRig({ homeA: (base) => base }); repoOnA(r.folderA);
    const parent = path.dirname(dest(r)); fs.mkdirSync(path.join(parent, 'work'), { recursive: true });
    const mk = (name: string, o: { head?: boolean; ageMin?: number } = {}): string => {
      const d = path.join(parent, name); fs.mkdirSync(path.join(d, 'objects'), { recursive: true }); if (o.head !== false) fs.writeFileSync(path.join(d, 'HEAD'), 'ref: refs/heads/main\n');
      const t = new Date(Date.now() - (o.ageMin ?? 60) * 60_000); fs.utimesSync(d, t, t); return d;
    };
    const stale = mk('.work.yc-git-0123456789abcdef'); const fresh = mk('.work.yc-git-fedcba9876543210', { ageMin: 1 });
    const noHead = mk('.work.yc-git-aaaaaaaaaaaaaaaa', { head: false }); const noSibling = mk('.other.yc-git-bbbbbbbbbbbbbbbb'); const lookalike = mk('.work.yc-git-notahexname1234567');
    expect(await r.fetcher.sweepRepoTemps(parent)).toBe(1);   // only `stale`: fresh is too new, the others are not shaped like ours
    expect(fs.existsSync(stale)).toBe(false);
    expect([fresh, noHead, noSibling, lookalike].every((d) => fs.existsSync(d))).toBe(true);
    expect(fs.existsSync(path.join(parent, 'work'))).toBe(true);                         // the project itself is never touched
  }, 60000);

  it('a copy sweeps a leftover history folder beside its destination', async () => {
    const r = await jobRig({ homeA: (base) => base }); repoOnA(r.folderA);
    const parent = path.dirname(dest(r)); const left = path.join(parent, '.work.yc-git-0123456789abcdef');
    fs.mkdirSync(path.join(left, 'objects'), { recursive: true }); fs.writeFileSync(path.join(left, 'HEAD'), 'ref: refs/heads/main\n'); const old = new Date(Date.now() - 3_600_000); fs.utimesSync(left, old, old);
    expect((await r.fetcher.start(CHAT)).ok).toBe(true); await r.fetcher.idle();
    expect(fs.existsSync(left)).toBe(false); expect(git(dest(r), 'log', '--format=%s')).toBe('first');
  }, 60000);

  it('a parent folder that cannot be written is put on the sync problems list (the files are still copied)', async () => {
    const noted: Array<[string, string]> = [];
    const r = await jobRig({ homeA: (base) => base }, { noteProblem: (f, why) => { noted.push([f, why]); } }); repoOnA(r.folderA);
    const real = fs.promises.access.bind(fs.promises);
    const spy = vi.spyOn(fs.promises, 'access').mockImplementation(async (p, mode) => { if (String(p) === path.dirname(dest(r))) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }); return real(p, mode); });
    try { expect((await r.fetcher.start(CHAT)).ok).toBe(true); await r.fetcher.idle(); } finally { spy.mockRestore(); }
    expect(r.events.some((e) => e.type === 'done')).toBe(true);
    expect(noted).toEqual([[dest(r), 'history-not-copied']]);
    expect(fs.existsSync(path.join(dest(r), '.git'))).toBe(false);
  }, 60000);
});
