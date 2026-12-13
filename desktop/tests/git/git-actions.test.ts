// The app's git actions (what the file footer, the review card and the stage/commit/discard buttons do),
// run against REAL git repositories, including file names Git has to quote.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { shell } from 'electron'; // vitest alias -> tests/__mocks__/electron.ts
import {
  gitFileStatus, gitFileReview, gitCommitFileDiff,
  gitStage, gitUnstage, gitCommit, gitDiscard, LOG_PAGE,
} from '../../src/main/git/git-service';
import { execGit, invalidateRepoRootCache } from '../../src/main/git/git-exec';
import { parseNumstat, parsePorcelainV2 } from '../../src/main/git/porcelain';

const hasGit = (() => { try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
const RM = { recursive: true, force: true, maxRetries: 10, retryDelay: 25 } as const;
const ID = { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@t.t', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@t.t' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...ID } });
const put = (dir: string, name: string, text: string) => fs.writeFileSync(path.join(dir, name), text);
const commitAll = (dir: string, msg: string) => { git(dir, 'add', '.'); git(dir, 'commit', '-m', msg); };

describe.skipIf(!hasGit)('git actions on real repositories', () => {
  const made: string[] = [];
  // WHY realpath: macOS tmpdir is a /var -> /private/var alias while git reports the canonical path.
  const tmp = async (prefix: string) => { const d = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), prefix))); made.push(d); return d; };
  /** A repo on `main`; with commit:true it holds a.txt = "one\ntwo\n" in one commit, otherwise it has a staged f.txt and no commits (unborn HEAD). */
  const newRepo = async (commit = true) => {
    const dir = await tmp('ycd-git-');
    invalidateRepoRootCache();
    git(dir, 'init', '-b', 'main');
    // WHY: Windows runners default core.autocrlf=true, which would break byte-exact checks.
    git(dir, 'config', 'core.autocrlf', 'false');
    if (commit) { put(dir, 'a.txt', 'one\ntwo\n'); commitAll(dir, 'initial'); } else { put(dir, 'f.txt', 'hello\n'); git(dir, 'add', 'f.txt'); }
    return dir;
  };
  afterEach(async () => { for (const d of made.splice(0)) await fs.promises.rm(d, RM); });

  it('a person edits a file, reviews it, stages it, commits it and sees it in the history', async () => {
    const root = await newRepo();
    expect(await gitFileStatus(root, 'a.txt')).toMatchObject({ ok: true, isRepo: true, branch: 'main', counts: null, hasHistory: true, staged: false });

    put(root, 'a.txt', 'one\nTWO\n');
    expect((await gitFileStatus(root, 'a.txt')).counts).toEqual({ added: 1, removed: 1 });
    const r = await gitFileReview(root, 'a.txt');
    expect(r.uncommitted).toMatchObject({ untracked: false, inHead: true, counts: { added: 1, removed: 1 } });
    expect(r.uncommitted?.hunks[0].lines).toContain('-two');
    expect(r).toMatchObject({ hasMore: false, stagedCount: 0 });
    expect(r.log.map((e) => e.subject)).toEqual(['initial']);

    // Stage and unstage flip the index state the footer and the commit button read.
    expect((await gitStage(root, 'a.txt')).ok).toBe(true);
    expect((await gitFileStatus(root, 'a.txt')).staged).toBe(true);
    expect((await gitFileReview(root, 'a.txt')).stagedCount).toBe(1);
    expect((await gitUnstage(root, 'a.txt')).ok).toBe(true);
    expect((await gitFileStatus(root, 'a.txt')).staged).toBe(false);

    await gitStage(root, 'a.txt');
    expect((await gitCommit(root, 'from the drawer')).ok).toBe(true);
    const after = await gitFileReview(root, 'a.txt');
    expect(after.uncommitted).toBeNull();
    expect(after.log[0].subject).toBe('from the drawer');
    // A past commit's own diff is available, and a malformed id never reaches git.
    const sha = git(root, 'rev-parse', 'HEAD').trim();
    expect((await gitCommitFileDiff(root, sha, 'a.txt')).hunks[0].lines).toContain('+TWO');
    expect(await gitCommitFileDiff(root, 'not-a-sha!', 'a.txt')).toMatchObject({ ok: false, error: 'invalid-sha' });
  });

  it('committing nothing, or with no message, fails with a reason and changes no history', async () => {
    const root = await newRepo();
    const empty = await gitCommit(root, 'nothing to commit');
    expect(empty.ok).toBe(false);
    expect(empty.error!.length).toBeGreaterThan(0); // git's own message, passed through
    const noMessage = await gitCommit(root, '   ');
    expect(noMessage.ok).toBe(false);
    expect(noMessage.error).not.toBe(empty.error); // a different failure, told apart
    expect(git(root, 'rev-list', '--count', 'HEAD').trim()).toBe('1');
  });

  // One answer costs three git processes and starting a process blocks the main thread: a burst of change events
  // must not queue a full run each. Requests during a run share ONE follow-up run that still sees their change.
  it('a burst of status requests costs one follow-up run that sees the latest edit', async () => {
    const root = await newRepo();
    const first = gitFileStatus(root, 'a.txt');
    put(root, 'a.txt', 'one\nTWO\nthree\n');
    const second = gitFileStatus(root, 'a.txt');
    const third = gitFileStatus(root, 'a.txt');
    expect(third).toBe(second);
    expect(second).not.toBe(first);
    expect((await second).counts).toEqual({ added: 2, removed: 1 });
    await first;
    const later = gitFileStatus(root, 'a.txt'); // everything settled: a fresh run
    expect(later).not.toBe(second);
    expect((await later).counts).toEqual({ added: 2, removed: 1 });
  });

  it('refuses paths outside the project and tells a non-repository folder apart from them', async () => {
    const root = await newRepo();
    expect(await gitFileStatus(root, '../outside.txt')).toMatchObject({ ok: false, error: 'path-outside-project' });
    expect(await gitStage(root, '../outside.txt')).toMatchObject({ ok: false, error: 'path-outside-project' });
    expect(await gitFileReview(root, '../outside.txt')).toMatchObject({ ok: false, error: 'path-outside-project' });
    const bare = await tmp('ycd-norepo-');
    expect(await gitFileStatus(bare, 'x.txt')).toMatchObject({ ok: true, isRepo: false, counts: null, hasHistory: false });
    expect(await gitStage(bare, 'x.txt')).toMatchObject({ ok: false, error: 'not-a-git-repository' });
  });

  it('new files, big files, links to files elsewhere and files in new folders are summarised without following links', async () => {
    const root = await newRepo();
    put(root, 'new.txt', 'alpha\nbeta\n');
    const fresh = await gitFileReview(root, 'new.txt');
    expect(fresh.uncommitted).toMatchObject({ untracked: true, inHead: false });
    expect(fresh.uncommitted?.hunks).toEqual([{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 2, lines: ['+alpha', '+beta'] }]);
    expect(fresh.log).toEqual([]);

    put(root, 'huge.txt', 'x'.repeat(1024 * 1024 + 1));
    expect((await gitFileReview(root, 'huge.txt')).uncommitted).toMatchObject({ untracked: true, binary: true, hunks: [] });

    // WHY: an untracked link pointing outside the repo must never have its TARGET read (lstat, not stat).
    const outside = await tmp('ycd-link-target-');
    put(outside, 'secret.txt', 'TOP SECRET CONTENT\n');
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'link.txt'));
    const linked = await gitFileReview(root, 'link.txt');
    expect(linked.uncommitted).toMatchObject({ untracked: true, binary: true, hunks: [] });
    expect(JSON.stringify(linked)).not.toContain('TOP SECRET');
    expect((await gitFileStatus(root, 'link.txt')).counts).toEqual({ added: 0, removed: 0 });

    fs.mkdirSync(path.join(root, 'newdir'));
    put(path.join(root, 'newdir'), 'inner.txt', 'a\nb\n');
    expect((await gitFileStatus(root, 'newdir/inner.txt')).counts).toEqual({ added: 2, removed: 0 });
  });

  it('discarding restores tracked files, and sends new or staged-new files to the trash instead of deleting them', async () => {
    const root = await newRepo();
    put(root, 'a.txt', 'garbage\n');
    expect((await gitDiscard(root, 'a.txt')).ok).toBe(true);
    expect(fs.readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('one\ntwo\n');

    put(root, 'junk.txt', 'x\n');
    expect((await gitDiscard(root, 'junk.txt')).ok).toBe(true);
    expect(shell.trashItem).toHaveBeenCalledWith(path.join(root, 'junk.txt'));

    put(root, 'staged-new.txt', 'x\n');
    git(root, 'add', 'staged-new.txt');
    expect((await gitDiscard(root, 'staged-new.txt')).ok).toBe(true);
    expect(shell.trashItem).toHaveBeenCalledWith(path.join(root, 'staged-new.txt'));
    // The mocked trash leaves the file on disk, so git sees it as plain untracked: proves it was un-staged first.
    expect(git(root, 'status', '--porcelain').trim()).toBe('?? junk.txt\n?? staged-new.txt');
  });

  it('discarding a staged rename brings back the old file and trashes the new one', async () => {
    const root = await newRepo();
    git(root, 'mv', 'a.txt', 'moved.txt');
    expect((await gitDiscard(root, 'moved.txt')).ok).toBe(true);
    expect(shell.trashItem).toHaveBeenCalledWith(path.join(root, 'moved.txt'));
    expect(fs.readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('one\ntwo\n');
    expect(git(root, 'status', '--porcelain').trim()).toBe('?? moved.txt');
  });

  // WHY: a project can contain an independent nested repo (e.g. a worktree folder). Staging goes to the file's own repo,
  // so the commit must too.
  it('committing a file inside a nested repository commits there, not in the outer one', async () => {
    const root = await newRepo();
    const nested = path.join(root, 'inner');
    fs.mkdirSync(nested);
    git(nested, 'init', '-b', 'main');
    git(nested, 'config', 'core.autocrlf', 'false');
    put(nested, 'n.txt', 'x\n');
    commitAll(nested, 'nested initial');
    put(nested, 'n.txt', 'y\n');
    invalidateRepoRootCache();
    expect((await gitStage(root, 'inner/n.txt')).ok).toBe(true);
    expect(await gitCommit(root, 'nested change', 'inner/n.txt')).toEqual({ ok: true });
    expect(git(nested, 'log', '-1', '--format=%s').trim()).toBe('nested change');
    expect(git(root, 'log', '-1', '--format=%s').trim()).toBe('initial');
  });

  it('a repository with no commits yet can be reviewed, unstaged and discarded', async () => {
    const review = await newRepo(false);
    const r = await gitFileReview(review, 'f.txt');
    expect(r.ok).toBe(true);
    expect(r.uncommitted?.inHead).toBe(false);
    expect(r.uncommitted?.hunks[0].lines).toEqual(['+hello']);
    expect(r.log).toEqual([]);

    const unstage = await newRepo(false);
    expect((await gitUnstage(unstage, 'f.txt')).ok).toBe(true);
    expect(git(unstage, 'status', '--porcelain').trim()).toBe('?? f.txt');

    const discard = await newRepo(false);
    expect((await gitDiscard(discard, 'f.txt')).ok).toBe(true);
    expect(shell.trashItem).toHaveBeenCalledWith(path.join(discard, 'f.txt'));
    expect(git(discard, 'status', '--porcelain').trim()).toBe('?? f.txt');
  });

  it('the history is paged, and a file that was moved keeps its old names and diffs', async () => {
    const root = await newRepo();
    for (let i = 0; i < LOG_PAGE + 2; i++) { put(root, 'a.txt', `rev ${i}\n`); commitAll(root, `rev ${i}`); }
    const page1 = await gitFileReview(root, 'a.txt');
    expect(page1.log).toHaveLength(LOG_PAGE);
    expect(page1.hasMore).toBe(true);
    expect((await gitFileReview(root, 'a.txt', { logSkip: LOG_PAGE })).log.length).toBeGreaterThan(0);

    // WHY this content: rename detection is content-based; keep old.md disjoint from a.txt's.
    put(root, 'old.md', 'alpha\n'); commitAll(root, 'add old.md');
    put(root, 'old.md', 'alpha\nbeta\n'); commitAll(root, 'edit old.md');
    fs.mkdirSync(path.join(root, 'docs'));
    git(root, 'mv', 'old.md', 'docs/new.md');
    git(root, 'commit', '-m', 'move to docs/new.md');
    put(root, 'docs/new.md', 'alpha\nbeta\ngamma\n'); commitAll(root, 'edit docs/new.md');

    const r = await gitFileReview(root, 'docs/new.md');
    expect(r.log.map((e) => [e.subject, e.pathAtCommit, e.renamedFrom])).toEqual([
      ['edit docs/new.md', 'docs/new.md', undefined],
      ['move to docs/new.md', 'docs/new.md', 'old.md'],
      ['edit old.md', 'old.md', undefined],
      ['add old.md', 'old.md', undefined],
    ]);
    const [, move, editOld] = r.log;
    expect(move.counts).toEqual({ added: 0, removed: 0 }); // a pure move changed no content
    // The CURRENT path for a pre-move commit shows nothing; its HISTORICAL path shows the real change.
    expect((await gitCommitFileDiff(root, editOld.sha, 'docs/new.md')).hunks).toEqual([]);
    expect((await gitCommitFileDiff(root, editOld.sha, editOld.pathAtCommit!)).hunks[0].lines).toContain('+beta');
    // The move commit, paired with its old path, is rename-only rather than a wall of '+'.
    expect((await gitCommitFileDiff(root, move.sha, move.pathAtCommit!, move.renamedFrom)).hunks).toEqual([]);
  });

  it('works through a symlinked project folder and inside a gitignored linked worktree of another repo', async () => {
    const root = await newRepo();
    // WHY: git reports the canonical root; an alias (macOS /var, Windows short names, a link) used to fail "outside".
    const parent = await tmp('ycd-alias-');
    const alias = path.join(parent, 'alias-repo');
    fs.symlinkSync(root, alias);
    put(root, 'a.txt', 'one\nTWO\nthree\n');
    expect(await gitFileStatus(alias, 'a.txt')).toMatchObject({ ok: true, isRepo: true, counts: { added: 2, removed: 1 } });
    expect((await gitFileReview(alias, 'a.txt')).uncommitted?.inHead).toBe(true);

    // WHY: worktrees/<name> is ignored by the outer repo yet is a worktree of ANOTHER repo; status must use that one.
    put(root, '.gitignore', 'worktrees/\n');
    git(root, 'add', '.gitignore'); git(root, 'commit', '-m', 'ignore worktrees');
    const other = await newRepo();
    git(other, 'branch', 'feature');
    fs.mkdirSync(path.join(root, 'worktrees'));
    const wt = path.join(root, 'worktrees', 'feature');
    git(other, 'worktree', 'add', wt, 'feature');
    put(wt, 'a.txt', 'one\nTWO\nthree\n');
    expect(await gitFileStatus(root, 'worktrees/feature/a.txt')).toMatchObject({ ok: true, isRepo: true, counts: { added: 2, removed: 1 }, hasHistory: true });
  });

  // WHY: the parser once skipped unmerged lines, so a mid-merge repo reported conflicted files as CLEAN.
  it('a file in the middle of a conflicted merge is reported as conflicted, never clean', async () => {
    const root = await newRepo();
    git(root, 'checkout', '-b', 'side');
    put(root, 'a.txt', 'side\ntwo\n'); commitAll(root, 'side change');
    git(root, 'checkout', 'main');
    put(root, 'a.txt', 'main\ntwo\n'); commitAll(root, 'main change');
    try { git(root, 'merge', 'side'); } catch { /* the conflict is the fixture */ }

    const s = await gitFileStatus(root, 'a.txt');
    expect(s).toMatchObject({ ok: true, conflicted: true, staged: false }); // an unmerged entry cannot read as staged
    expect(s.counts).not.toBeNull();
    const r = await gitFileReview(root, 'a.txt');
    expect(r.uncommitted?.conflicted).toBe(true);
    expect(r.uncommitted?.hunks.flatMap((h) => h.lines).some((l) => l.includes('<<<<<<<'))).toBe(true);
    expect(r.stagedCount).toBe(0);
  });

  // WHY real repos: hand-written line fixtures hid Git's quoting and rename framing. Windows cannot create
  // quotes, backslashes, control characters or '>' in names.
  const names = ['café.txt', ...(process.platform === 'win32' ? [] : [
    'quo"te.txt', 'back\\slash.txt', 'tab\tname.txt', 'line\nname.txt',
    'literal => name.txt', 'literal {old => new}.txt', ' space.txt ', 'record\x1eseparator.txt',
  ])];
  describe.each(names)('file name %j', (name) => {
    let root: string;
    beforeEach(async () => { root = await newRepo(false); git(root, 'config', 'core.quotePath', 'true'); git(root, 'rm', '--cached', '-q', 'f.txt'); fs.unlinkSync(path.join(root, 'f.txt')); put(root, 'seed.txt', 'seed\n'); commitAll(root, 'seed'); });

    it('goes through untracked, added, modified, staged, discarded and deleted with the right counts', async () => {
      put(root, name, 'one\ntwo\n');
      expect((await gitFileStatus(root, name)).counts).toEqual({ added: 2, removed: 0 });
      expect((await gitFileReview(root, name)).uncommitted?.untracked).toBe(true);
      git(root, 'add', '--', name);
      expect(await gitFileStatus(root, name)).toMatchObject({ staged: true, counts: { added: 2, removed: 0 } });
      commitAll(root, 'add');
      put(root, name, 'one\nTHREE\nfour\n');
      expect((await gitFileStatus(root, name)).counts).toEqual({ added: 2, removed: 1 });
      git(root, 'add', '--', name);
      expect((await gitFileReview(root, name)).stagedCount).toBe(1);
      expect(await gitDiscard(root, name)).toEqual({ ok: true });
      expect(fs.readFileSync(path.join(root, name), 'utf8')).toBe('one\ntwo\n');
      fs.unlinkSync(path.join(root, name));
      expect((await gitFileStatus(root, name)).counts).toEqual({ added: 0, removed: 2 });
    });

    it('keeps its history names and counts across a rename and tells it from literal arrows in the name', async () => {
      put(root, name, 'one\ntwo\n'); commitAll(root, 'add\x1fsubject');
      put(root, name, 'one\nTHREE\nfour\n'); commitAll(root, 'edit');
      const dest = `renamed-${name}`;
      git(root, 'mv', '--', name, dest);
      const raw = await execGit(root, ['status', '--porcelain=v2', '-z', '--branch']);
      expect(raw.stdout.endsWith('\0')).toBe(true);
      expect(parsePorcelainV2(raw.stdout).files).toEqual([{ path: dest, kind: 'renamed', staged: true, unstaged: false, untracked: false, origPath: name }]);
      const num = await execGit(root, ['diff', '--cached', '--numstat', '-z']);
      expect([...parseNumstat(num.stdout)]).toEqual([[dest, { added: 0, removed: 0, binary: false }]]);
      git(root, 'commit', '-m', 'rename');
      const review = await gitFileReview(root, dest);
      expect(review.log.map((e) => ({ subject: e.subject, path: e.pathAtCommit, from: e.renamedFrom, counts: e.counts }))).toEqual([
        { subject: 'rename', path: dest, from: name, counts: { added: 0, removed: 0 } },
        { subject: 'edit', path: name, from: undefined, counts: { added: 2, removed: 1 } },
        { subject: 'add\x1fsubject', path: name, from: undefined, counts: { added: 2, removed: 0 } },
      ]);
      expect((await gitCommitFileDiff(root, review.log[1].sha, review.log[1].pathAtCommit!)).hunks[0].lines).toContain('+THREE');
    });
  });
});
