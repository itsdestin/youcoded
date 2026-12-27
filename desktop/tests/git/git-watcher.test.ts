import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  initGitWatchers, watchGit, unwatchGit, dropGitSubscriber, closeAllGitWatchers,
} from '../../src/main/git/git-watcher';
import { gitFileStatus, gitFileReview } from '../../src/main/git/git-service';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Proving an event does NOT arrive needs a bounded wait (the 300ms debounce plus margin); expected events use
// vi.waitFor.
const SETTLE_MS = 800;

function hasGit(): boolean {
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; }
}
function sh(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@t.t',
      GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@t.t',
    },
  });
}

describe('git-watcher', () => {
  let root: string;
  let events: Array<{ repoRoot: string }>;
  beforeEach(async () => {
    root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ycd-git-watch-'));
    await fs.promises.mkdir(path.join(root, '.git', 'refs', 'heads'), { recursive: true });
    await fs.promises.writeFile(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    events = [];
    initGitWatchers((e) => events.push(e));
  });
  afterEach(async () => {
    // Guard: the error-handler teardown (root deleted while still watched)
    // may have already closed and removed this root's entry — tolerate that.
    try { closeAllGitWatchers(); } catch { /* already torn down */ }
    await fs.promises.rm(root, { recursive: true, force: true });
  });

  it('refuses a root without .git', async () => {
    const bare = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ycd-nogit-'));
    try { expect(watchGit(bare, 1).ok).toBe(false); }
    finally { await fs.promises.rm(bare, { recursive: true, force: true }); }
  });

  it('emits one debounced event for a burst of .git changes', async () => {
    expect(watchGit(root, 1).ok).toBe(true);
    await fs.promises.writeFile(path.join(root, '.git', 'index'), 'i1');
    await fs.promises.writeFile(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/other\n');
    await fs.promises.writeFile(path.join(root, '.git', 'index'), 'i2');
    await vi.waitFor(() => expect(events.length).toBe(1));
    expect(events[0]).toEqual({ repoRoot: root });
    // The point of the debounce: a burst is ONE event, so it has to still be
    // one after everything has had time to arrive.
    // settle (negative assertion): no second event may follow the burst.
    await wait(SETTLE_MS);
    expect(events.length).toBe(1);
  });

  // watchGit emits once on subscribe, so the test above passes with a dead watcher. This changes files AFTER
  // that emit, so only a live watch can report it.
  it('reports a change made after the subscribe reconcile has landed', async () => {
    expect(watchGit(root, 1).ok).toBe(true);
    await vi.waitFor(() => expect(events.length).toBe(1));
    events.length = 0;
    await fs.promises.writeFile(path.join(root, '.git', 'index'), 'later');
    await vi.waitFor(() => expect(events).toEqual([{ repoRoot: root }]));
  });

  // What Windows does when git merely reads a file: an event with nothing written.
  it('says nothing for a watch event that changed no file', async () => {
    const watchSpy = vi.spyOn(fs, 'watch');
    expect(watchGit(root, 1).ok).toBe(true);
    await vi.waitFor(() => expect(events.length).toBe(1));
    for (const call of watchSpy.mock.calls as unknown[][]) (call[2] as (e: string, name: null) => void)('change', null);
    // settle (negative assertion): the debounce must pass with no second event.
    await wait(SETTLE_MS);
    expect(events.length).toBe(1);
    watchSpy.mockRestore();
  });

  it('stops emitting after the last subscriber unwatches', async () => {
    watchGit(root, 1);
    watchGit(root, 2);
    unwatchGit(root, 1);
    unwatchGit(root, 2);
    await fs.promises.writeFile(path.join(root, '.git', 'index'), 'x');
    await wait(SETTLE_MS);
    expect(events).toEqual([]);
  });

  it('dropGitSubscriber releases every root a renderer held', async () => {
    watchGit(root, 7);
    dropGitSubscriber(7);
    await fs.promises.writeFile(path.join(root, '.git', 'index'), 'x');
    await wait(SETTLE_MS);
    expect(events).toEqual([]);
  });

  // Windows holds no watch (watch-hub.ts).
  it.skipIf(process.platform === 'win32')('survives the watched root being deleted without unwatching first', async () => {
    // Linux fs.watch does not emit 'error' when a watched directory is deleted, while other platforms do, so
    // capture the real FSWatcher and fire 'error' by hand.
    const watchSpy = vi.spyOn(fs, 'watch');
    expect(watchGit(root, 1).ok).toBe(true);
    await vi.waitFor(() => expect(watchSpy).toHaveBeenCalledTimes(3)); // .git, its branches, and the repo folder for the ignore files
    const watchers = watchSpy.mock.results.map((r) => r.value as fs.FSWatcher);

    // Simulate `git worktree remove` / external surgery: the root (and its
    // .git dir) disappears while we're still subscribed, with no unwatchGit
    // call first.
    await fs.promises.rm(root, { recursive: true, force: true });

    // An unhandled 'error' event would crash the Electron main process.
    expect(() => watchers[0].emit('error', new Error('simulated ENOENT'))).not.toThrow();

    // A fresh subscribe on the now-missing root says so, rather than reusing a stale entry.
    expect(watchGit(root, 9).ok).toBe(false);
    watchSpy.mockRestore();
  });

  it('same subscriber watching the same root twice needs two unwatches before events stop', async () => {
    expect(watchGit(root, 1).ok).toBe(true);
    expect(watchGit(root, 1).ok).toBe(true); // refcount for subscriber 1 is now 2
    unwatchGit(root, 1); // refcount 2 -> 1, entry must still be alive
    await fs.promises.writeFile(path.join(root, '.git', 'index'), 'x1');
    await vi.waitFor(() => expect(events.length).toBe(1));

    unwatchGit(root, 1); // refcount 1 -> 0, last subscriber gone, entry closes
    events = [];
    await fs.promises.writeFile(path.join(root, '.git', 'index'), 'x2');
    await wait(SETTLE_MS);
    expect(events).toEqual([]);
  });

  it('dropGitSubscriber releases multiple roots held by one subscriber at once', async () => {
    const root2 = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ycd-git-watch2-'));
    await fs.promises.mkdir(path.join(root2, '.git', 'refs', 'heads'), { recursive: true });
    await fs.promises.writeFile(path.join(root2, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    try {
      expect(watchGit(root, 5).ok).toBe(true);
      expect(watchGit(root2, 5).ok).toBe(true);
      dropGitSubscriber(5);
      await fs.promises.writeFile(path.join(root, '.git', 'index'), 'x');
      await fs.promises.writeFile(path.join(root2, '.git', 'index'), 'x');
      await wait(SETTLE_MS);
      expect(events).toEqual([]);
    } finally {
      await fs.promises.rm(root2, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!hasGit())('git-watcher (linked worktree, real git)', () => {
  let mainRoot: string;
  let linkedRoot: string;
  let events: Array<{ repoRoot: string }>;

  beforeEach(async () => {
    mainRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ycd-git-watch-main-'));
    sh(mainRoot, ['init', '-b', 'main']);
    await fs.promises.writeFile(path.join(mainRoot, 'a.txt'), 'one\n');
    sh(mainRoot, ['add', '.']);
    sh(mainRoot, ['commit', '-m', 'initial']);
    linkedRoot = path.join(path.dirname(mainRoot), path.basename(mainRoot) + '-linked');
    sh(mainRoot, ['worktree', 'add', linkedRoot, '-b', 'feature']);
    events = [];
    initGitWatchers((e) => events.push(e));
  });

  afterEach(async () => {
    try { closeAllGitWatchers(); } catch { /* already torn down */ }
    try { sh(mainRoot, ['worktree', 'remove', '--force', linkedRoot]); } catch { /* best effort */ }
    await fs.promises.rm(mainRoot, { recursive: true, force: true });
    await fs.promises.rm(linkedRoot, { recursive: true, force: true });
  });

  it('watchGit on a linked worktree root resolves the real gitdir/commondir and reports ok:true', async () => {
    // <linkedRoot>/.git is a FILE (`gitdir: <main>/.git/worktrees/feature`),
    // not a directory — the pre-fix code only handled the directory case and
    // reported {ok:true} on a dead watcher (see resolveGitDirs in git-watcher.ts).
    expect(fs.statSync(path.join(linkedRoot, '.git')).isFile()).toBe(true);
    expect(watchGit(linkedRoot, 1).ok).toBe(true);
  });

  it('emits a debounced event when a commit is made in the linked worktree', async () => {
    expect(watchGit(linkedRoot, 1).ok).toBe(true);
    await fs.promises.writeFile(path.join(linkedRoot, 'a.txt'), 'one\ntwo\n');
    sh(linkedRoot, ['add', '.']);
    sh(linkedRoot, ['commit', '-m', 'change from linked worktree']);
    await vi.waitFor(() => expect(events.length).toBeGreaterThanOrEqual(1));
    expect(events[0]).toEqual({ repoRoot: linkedRoot });
  });
});

// The app answers git:changed by asking git again. If asking writes anything under .git (git status takes
// index.lock to refresh the index), that is another change, and the two feed each other for as long as a file is open.
describe.skipIf(!hasGit())('git-watcher (reading status is not a change, real git)', () => {
  let root: string;
  beforeEach(async () => {
    root = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ycd-git-watch-loop-')));
    sh(root, ['init', '-b', 'main']);
    await fs.promises.writeFile(path.join(root, 'a.txt'), 'one\n');
    sh(root, ['add', '.']);
    sh(root, ['commit', '-m', 'initial']);
    await fs.promises.writeFile(path.join(root, 'a.txt'), 'one\ntwo\n');
  });
  afterEach(async () => {
    closeAllGitWatchers();
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  });

  it('reading the status and review on every event sees only the subscribe event', async () => {
    let events = 0;
    const reads: Promise<unknown>[] = [];
    initGitWatchers(() => {
      events++;
      if (events < 5) reads.push(gitFileStatus(root, 'a.txt').then(() => gitFileReview(root, 'a.txt')));
    });
    expect(watchGit(root, 1).ok).toBe(true);
    await vi.waitFor(() => expect(events).toBe(1));
    // settle (negative assertion): no second event may follow our own reads.
    await wait(SETTLE_MS * 2);
    await Promise.all(reads);
    expect(events).toBe(1);
  });
});
