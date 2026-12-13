// Watching for comment changes: a change under a project's .youcoded/comments folder, a loose file's own sidecar, or a
// Word/Excel file's own bytes is reported once, as the SOURCE file's path with its project; the assistant's pending
// queue is never reported; watches are shared by reference and capped; a watch that missed its first moments recovers.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { makeRoot, writeUntilSeen } from './helpers/doc-comments-rig';
import {
  watchComments, unwatchComments, initDocCommentsWatcher, dropDocCommentsSubscriber,
  __resetDocCommentsWatcherForTest, reconcileMissedChanges,
} from '../src/main/doc-comments/doc-comments-watcher';
import type { CommentsWatchTarget } from '../src/main/doc-comments/doc-comments-store';

describe('the comments watch', () => {
  let root: string;
  let done: () => Promise<void>;
  let commentsDir: string;
  let changes: string[];
  let withRoot: Array<{ path: string; projectRoot: string | undefined }>;
  const sidecar = (dir: string, name: string) => async (n: number) => {
    const file = path.join(dir, name);
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.writeFile(file, JSON.stringify({ version: 1, comments: [], n }));
  };
  const heard = (p: string) => () => changes.includes(p);
  // settle: longer than the 500ms write-stability window plus the 300ms debounce, for "nothing more arrived" checks.
  const settle = () => new Promise((r) => setTimeout(r, 1200));
  const projectTarget = (): CommentsWatchTarget => ({ kind: 'project', commentsDir, projectRoot: root });
  const docTarget = (name: string): CommentsWatchTarget => ({ kind: 'document', absolutePath: path.join(root, name), sourcePath: name, projectRoot: root });

  beforeEach(async () => {
    ({ root, done } = await makeRoot('ycd-comments-watch-'));
    commentsDir = path.join(root, '.youcoded', 'comments');
    await fs.promises.mkdir(commentsDir, { recursive: true });
    changes = []; withRoot = [];
    initDocCommentsWatcher((sourcePath, projectRoot) => { changes.push(sourcePath); withRoot.push({ path: sourcePath, projectRoot }); });
  });
  afterEach(async () => { __resetDocCommentsWatcherForTest(); await done(); });

  it('a project change is reported as the source file\'s relative path with its project, one push per burst, and never for the .pending queue', async () => {
    const target = projectTarget();
    expect((await watchComments(target, 1)).ok).toBe(true);
    await writeUntilSeen(sidecar(commentsDir, 'docs/plan.md.json'), heard('docs/plan.md'));
    await vi.waitFor(() => expect(withRoot.find((c) => c.path === 'docs/plan.md')?.projectRoot).toBe(root)); // the renderer keys by (root, path)
    // A separate probe: untilLive may rewrite its file several times, and a LATER rewrite's push must not count as the burst's.
    await writeUntilSeen(sidecar(commentsDir, 'burst-probe.md.json'), heard('burst-probe.md'));
    changes = [];
    for (let i = 0; i < 4; i++) await sidecar(commentsDir, 'burst.md.json')(i); // inside one debounce window
    await vi.waitFor(() => expect(changes).toContain('burst.md'));
    // Churn under .pending/ (the assistant's queued requests) must never fire.
    const pending = path.join(commentsDir, '.pending', 'req-1.json');
    await fs.promises.mkdir(path.dirname(pending), { recursive: true });
    await fs.promises.writeFile(pending, '{}');
    await fs.promises.rm(pending, { force: true });
    // settle (negative assertion): exactly one push for the burst, none for the queue file.
    await settle();
    expect(changes.filter((p) => p === 'burst.md')).toHaveLength(1);
    expect(changes.filter((p) => p.includes('req-1'))).toHaveLength(0);
    unwatchComments(target, 1);
  });

  it('a queued assistant request that stays on disk is never reported as a comment change', async () => {
    const target = projectTarget();
    expect((await watchComments(target, 1)).ok).toBe(true);
    // A request file that LINGERS (the assistant's reply not yet consumed) outlives the write-stability
    // window, so it is the case a quick create-then-delete cannot exercise.
    const pending = path.join(commentsDir, '.pending', 'lingering-request.json');
    await fs.promises.mkdir(path.dirname(pending), { recursive: true });
    await fs.promises.writeFile(pending, '{}');
    // Positive signal first: a real comment change proves the watch is live and past the settle window.
    await writeUntilSeen(sidecar(commentsDir, 'real.md.json'), heard('real.md'));
    // settle (negative assertion): the queue file's own event would have landed by now.
    await settle();
    expect(changes.filter((p) => p.includes('lingering-request'))).toHaveLength(0);
    unwatchComments(target, 1);
  });

  it('a watch is shared by reference: it survives one unsubscribe and closes after the last (an explicit unwatch or a crashed window)', async () => {
    const target = projectTarget();
    await watchComments(target, 1); await watchComments(target, 2);
    unwatchComments(target, 1);
    await writeUntilSeen(sidecar(commentsDir, 'still-watched.md.json'), heard('still-watched.md'));
    changes = [];
    dropDocCommentsSubscriber(2); // a crashed window never sends unwatch
    await sidecar(commentsDir, 'nobody-watching.md.json')(0);
    // settle (negative assertion): with no subscriber left nothing may be reported.
    await settle();
    expect(changes).toEqual([]);
  });

  it('a loose file\'s watch reports the caller-given source path with no project', async () => {
    const sidecarPath = path.join(root, 'loose.json');
    const target: CommentsWatchTarget = { kind: 'fallback', sidecarPath, sourcePath: '/abs/path/to/loose-file.md' };
    expect((await watchComments(target, 1)).ok).toBe(true);
    await writeUntilSeen((n) => fs.promises.writeFile(sidecarPath, JSON.stringify({ version: 1, comments: [], n })), heard('/abs/path/to/loose-file.md'));
    expect(withRoot.find((c) => c.path === '/abs/path/to/loose-file.md')?.projectRoot).toBeUndefined();
    unwatchComments(target, 1);
  });

  // A Word/Excel file has no sidecar, so its OWN bytes are watched. Whoever writes them — this app's atomic rename, the
  // assistant's queued write (same rename, with a backup), or a colleague saving in place — settles into ONE push.
  it.each([
    ['this app\'s own atomic write', 'direct-write.xlsx', async (p: string) => { await fs.promises.writeFile(`${p}.tmp`, 'mutated'); await fs.promises.rename(`${p}.tmp`, p); }],
    ['the assistant\'s queued write (backup, then atomic write)', 'queue-applied.docx', async (p: string) => { await fs.promises.copyFile(p, `${p}.bak`); await fs.promises.writeFile(`${p}.tmp`, 'mutated'); await fs.promises.rename(`${p}.tmp`, p); }],
    ['a colleague\'s save in place', 'external-save.docx', async (p: string) => { await fs.promises.writeFile(p, 'mutated bytes (external save)'); }],
  ])('a Word/Excel file changed by %s settles into exactly one push, carrying its project', async (_who, name, write) => {
    const target = docTarget(name);
    await fs.promises.writeFile(path.join(root, name), 'original bytes');
    expect((await watchComments(target, 1)).ok).toBe(true);
    await writeUntilSeen((n) => fs.promises.writeFile(path.join(root, name), `attempt ${n}`), heard(name));
    expect(withRoot.find((c) => c.path === name)?.projectRoot).toBe(root);
    changes = [];
    await write(path.join(root, name));
    await vi.waitFor(() => expect(changes).toContain(name));
    // settle (negative assertion): the write must not echo as a second push.
    await settle();
    expect(changes.filter((p) => p === name)).toHaveLength(1);
    unwatchComments(target, 1);
  });

  it('document watches are shared by reference and capped at 32 distinct files, without disturbing an existing one', async () => {
    const shared = docTarget('shared.xlsx');
    await fs.promises.writeFile(path.join(root, 'shared.xlsx'), 'original bytes');
    await watchComments(shared, 1); await watchComments(shared, 2);
    unwatchComments(shared, 1);
    await writeUntilSeen((n) => fs.promises.writeFile(path.join(root, 'shared.xlsx'), `attempt ${n}`), heard('shared.xlsx')); // one subscriber left: still alive
    changes = [];
    unwatchComments(shared, 2);
    await fs.promises.writeFile(path.join(root, 'shared.xlsx'), 'nobody watching anymore');
    // settle (negative assertion)
    await settle();
    expect(changes).toEqual([]);

    // The cap: many distinct paths would otherwise pile up OS file-watch handles. A refused one degrades to {ok:false}.
    const targets = Array.from({ length: 32 }, (_, i) => docTarget(`cap-${i}.docx`));
    for (const t of targets) {
      await fs.promises.writeFile(path.join(root, t.kind === 'document' ? t.sourcePath : ''), 'original bytes');
      expect((await watchComments(t, 1)).ok).toBe(true);
    }
    await fs.promises.writeFile(path.join(root, 'cap-overflow.docx'), 'original bytes');
    expect(await watchComments(docTarget('cap-overflow.docx'), 1)).toEqual({ ok: false });
    expect((await watchComments(targets[0], 2)).ok).toBe(true); // a resubscribe is not a new watcher
    for (const t of targets) unwatchComments(t, 1);
    unwatchComments(targets[0], 2);
  });
});

// The macOS start gap: FSEvents starts delivering only after chokidar's 'ready', so a folder created in that window is
// never watched. A fake watcher that saw NOTHING stands in for that exact miss, so this is deterministic everywhere.
describe('reconcileMissedChanges — what a watch that missed its first moments recovers', () => {
  let commentsDir: string;
  let done: () => Promise<void>;
  beforeEach(async () => {
    let rootDir: string;
    ({ root: rootDir, done } = await makeRoot('ycd-comments-reconcile-'));
    commentsDir = path.join(rootDir, '.youcoded', 'comments');
    await fs.promises.mkdir(commentsDir, { recursive: true });
  });
  afterEach(() => done());

  const blind = (...known: string[]) => { const watched: Record<string, string[]> = { [commentsDir]: [], ...Object.fromEntries(known.map((k) => [path.join(commentsDir, k), []])) }; return { add: vi.fn((p: string) => { watched[p] = []; }), getWatched: () => watched }; };
  const put = (rel: string) => fs.promises.mkdir(path.dirname(path.join(commentsDir, rel)), { recursive: true }).then(() => fs.promises.writeFile(path.join(commentsDir, rel), '{}'));

  it('starts watching a folder created before the watch could see it, pushes its file once, and ignores seen, still-settling, older and queued files', async () => {
    const startedAt = Date.now() - 2_000;
    const later = Date.now() + 5_000;
    await put('docs/live.md.json');
    const w = blind();
    const pushed: string[] = [];
    const seenMtimes = new Map<string, number>();
    await reconcileMissedChanges(w, commentsDir, startedAt, seenMtimes, new Set(), (p) => pushed.push(p), later);
    await reconcileMissedChanges(w, commentsDir, startedAt, seenMtimes, new Set(), (p) => pushed.push(p), later); // unchanged: not again
    expect(w.add).toHaveBeenCalledWith(path.join(commentsDir, 'docs'));
    expect(pushed).toEqual(['docs/live.md']);

    pushed.length = 0;
    await put('seen.md.json'); await put('fresh.md.json');
    await reconcileMissedChanges(blind(), commentsDir, startedAt, new Map(), new Set(['seen.md', 'docs/live.md']), (p) => pushed.push(p), Date.now()); // 'fresh' is inside the settle window
    expect(pushed).toEqual([]);

    const old = path.join(commentsDir, 'old.md.json');
    await put('old.md.json'); await put('.pending/req-1.json');
    const past = new Date(Date.now() - 60_000);
    await fs.promises.utimes(old, past, past);
    const w2 = blind('docs');
    await reconcileMissedChanges(w2, commentsDir, Date.now() - 2_000, new Map(), new Set(['seen.md', 'fresh.md', 'docs/live.md']), (p) => pushed.push(p), later);
    expect(pushed).toEqual([]);
    expect(w2.add).not.toHaveBeenCalled();
  });
});
