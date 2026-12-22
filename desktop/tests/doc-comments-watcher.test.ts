// The chokidar relay behind docComments:watch/unwatch (design §1.5, §1.6):
// - a change under .youcoded/comments/ is reported as the SOURCE file's relative path, debounced
// - the pending-mutation queue's .pending/ never fires
// - refcounting: closes after the last unsubscribe
// - the no-project-root target watches one file directly
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  watchComments,
  unwatchComments,
  initDocCommentsWatcher,
  dropDocCommentsSubscriber,
  __resetDocCommentsWatcherForTest,
  reconcileMissedChanges,
} from '../src/main/doc-comments/doc-comments-watcher';
import type { CommentsWatchTarget } from '../src/main/doc-comments/doc-comments-store';

describe('doc-comments watcher', () => {
  let root: string;
  let commentsDir: string;
  let changes: string[];
  let changesWithRoot: Array<{ path: string; projectRoot: string | undefined }>;
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  // Rewrite spacing must exceed the 500ms awaitWriteFinish stability window
  // (same reasoning as project-watcher.test.ts's PROBE_REWRITE_MS), or a
  // rewrite restarts the pending write and it never stabilises.
  const PROBE_REWRITE_MS = 2500;
  const PROBE_DEADLINE_MS = 12_500;

  /** Resolve once a write under `dir` is actually reported for `name` — the
   *  watch is live. A write into the macOS startup gap is lost, so it is
   *  rewritten until one lands (project-watcher.test.ts's own precedent). */
  async function untilLive(dir: string, name: string): Promise<void> {
    const file = path.join(dir, name);
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    const landed = () => changes.includes(name.replace(/\.json$/, ''));
    const deadline = Date.now() + PROBE_DEADLINE_MS;
    for (let attempt = 0; Date.now() < deadline; attempt++) {
      await fs.promises.writeFile(file, JSON.stringify({ version: 1, comments: [], attempt }));
      const rewriteAt = Date.now() + PROBE_REWRITE_MS;
      while (Date.now() < rewriteAt) {
        if (landed()) return;
        await wait(25);
      }
    }
    throw new Error(`no event from a watch on ${dir} within ${PROBE_DEADLINE_MS}ms`);
  }

  const seen = (check: () => void) => vi.waitFor(check);
  const settle = () => wait(1200); // > the 500ms stability window + the 300ms debounce

  beforeEach(async () => {
    root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ycd-comments-watch-'));
    commentsDir = path.join(root, '.youcoded', 'comments');
    await fs.promises.mkdir(commentsDir, { recursive: true });
    changes = [];
    changesWithRoot = [];
    initDocCommentsWatcher((sourcePath, projectRoot) => {
      changes.push(sourcePath);
      changesWithRoot.push({ path: sourcePath, projectRoot });
    });
  });
  afterEach(async () => {
    __resetDocCommentsWatcherForTest();
    await fs.promises.rm(root, { recursive: true, force: true });
  });

  it('reports a project-scoped change as the SOURCE file relative path', async () => {
    const target: CommentsWatchTarget = { kind: 'project', commentsDir, projectRoot: root };
    const res = await watchComments(target, 1);
    expect(res.ok).toBe(true);
    await untilLive(commentsDir, 'docs/plan.md.json');
    unwatchComments(target, 1);
  });

  // The renderer keys its store by (projectRoot, path), so the push must carry the root.
  it('carries the target\'s own project root on the push (F3, T5 review)', async () => {
    const target: CommentsWatchTarget = { kind: 'project', commentsDir, projectRoot: root };
    await watchComments(target, 1);
    await untilLive(commentsDir, 'rooted.md.json');
    await seen(() => expect(changesWithRoot.some((c) => c.path === 'rooted.md')).toBe(true));
    const entry = changesWithRoot.find((c) => c.path === 'rooted.md');
    expect(entry?.projectRoot).toBe(root);
    unwatchComments(target, 1);
  });

  it('coalesces a burst of writes to the SAME file into one push', async () => {
    const target: CommentsWatchTarget = { kind: 'project', commentsDir, projectRoot: root };
    await watchComments(target, 1);
    // WHY a separate probe file: untilLive may rewrite it several times, and a late debounced push would
    // count as a second burst push.
    await untilLive(commentsDir, 'burst-probe.md.json');
    changes = [];
    const file = path.join(commentsDir, 'burst.md.json');
    // Several rapid rewrites inside the SAME debounce window must collapse to
    // one entry in `changes`, not one per write (rule 4).
    for (let i = 0; i < 4; i++) {
      await fs.promises.writeFile(file, JSON.stringify({ version: 1, comments: [], i }));
    }
    await seen(() => expect(changes).toContain('burst.md'));
    await settle();
    expect(changes.filter((p) => p === 'burst.md').length).toBe(1);
    unwatchComments(target, 1);
  });

  it('never fires a change for churn under .pending/ (review 2, F20)', async () => {
    const target: CommentsWatchTarget = { kind: 'project', commentsDir, projectRoot: root };
    await watchComments(target, 1);
    // Prove the watch is live via an ordinary file first — a negative
    // assertion before a positive signal would be indistinguishable from "not
    // watching yet" (project-watcher.test.ts's own untilLive discipline).
    await untilLive(commentsDir, 'live-check.md.json');
    changes = [];
    const pendingDir = path.join(commentsDir, '.pending');
    await fs.promises.mkdir(pendingDir, { recursive: true });
    const pendingFile = path.join(pendingDir, 'req-1.json');
    await fs.promises.writeFile(pendingFile, '{}');
    await wait(300);
    await fs.promises.rm(pendingFile, { force: true });
    await settle();
    expect(changes).toEqual([]);
    unwatchComments(target, 1);
  });

  it('refcounts: the watcher survives one unsubscribe and closes after the last', async () => {
    const target: CommentsWatchTarget = { kind: 'project', commentsDir, projectRoot: root };
    await watchComments(target, 1);
    await watchComments(target, 2);
    unwatchComments(target, 1);
    await untilLive(commentsDir, 'still-watched.md.json');
    changes = [];
    unwatchComments(target, 2);
    await wait(50);
    await fs.promises.writeFile(path.join(commentsDir, 'nobody-watching.md.json'), '{}');
    await settle();
    expect(changes).toEqual([]);
  });

  it('a crashed subscriber (dropDocCommentsSubscriber) releases its ref like an explicit unwatch', async () => {
    const target: CommentsWatchTarget = { kind: 'project', commentsDir, projectRoot: root };
    await watchComments(target, 1);
    dropDocCommentsSubscriber(1);
    await wait(50);
    await fs.promises.writeFile(path.join(commentsDir, 'after-drop.md.json'), '{}');
    await settle();
    expect(changes).toEqual([]);
  });

  it('a fallback target watches a single file and reports the caller-given source path', async () => {
    const sidecarPath = path.join(root, 'loose.json');
    const target: CommentsWatchTarget = { kind: 'fallback', sidecarPath, sourcePath: '/abs/path/to/loose-file.md' };
    const res = await watchComments(target, 1);
    expect(res.ok).toBe(true);
    const landed = () => changes.includes(target.kind === 'fallback' ? target.sourcePath : '');
    const deadline = Date.now() + PROBE_DEADLINE_MS;
    for (let attempt = 0; Date.now() < deadline; attempt++) {
      await fs.promises.writeFile(sidecarPath, JSON.stringify({ version: 1, comments: [], attempt }));
      const rewriteAt = Date.now() + PROBE_REWRITE_MS;
      let ok = false;
      while (Date.now() < rewriteAt) {
        if (landed()) { ok = true; break; }
        await wait(25);
      }
      if (ok) break;
    }
    expect(changes).toContain('/abs/path/to/loose-file.md');
    const entry = changesWithRoot.find((c) => c.path === '/abs/path/to/loose-file.md');
    expect(entry?.projectRoot).toBeUndefined(); // F3: the fallback (loose-file) scheme has no project root
    unwatchComments(target, 1);
  });

  // A native-format target watches the file's own bytes (no sidecar). Every writer of those bytes (direct
  // write, queue applier, external save) must settle into ONE push, and subscribers refcount as above.
  describe('a document target (native-format .docx/.xlsx own-file watch)', () => {
    // `changes` records the target's `sourcePath`, not the absolute path written, so this polls for that and
    // keeps rewriting until the watch proves live.
    async function untilDocumentLive(file: string, sourcePath: string): Promise<void> {
      const landed = () => changes.includes(sourcePath);
      const deadline = Date.now() + PROBE_DEADLINE_MS;
      for (let attempt = 0; Date.now() < deadline; attempt++) {
        await fs.promises.writeFile(file, `attempt ${attempt}`);
        const rewriteAt = Date.now() + PROBE_REWRITE_MS;
        while (Date.now() < rewriteAt) {
          if (landed()) return;
          await wait(25);
        }
      }
      throw new Error(`no event from a document watch on ${file} within ${PROBE_DEADLINE_MS}ms`);
    }

    it('reports a change to the document\'s OWN bytes as its own sourcePath, carrying projectRoot', async () => {
      const docPath = path.join(root, 'report.docx');
      await fs.promises.writeFile(docPath, 'original bytes');
      const target: CommentsWatchTarget = {
        kind: 'document',
        absolutePath: docPath,
        sourcePath: 'report.docx',
        projectRoot: root,
      };
      const res = await watchComments(target, 1);
      expect(res.ok).toBe(true);
      await untilDocumentLive(docPath, 'report.docx');
      await seen(() => expect(changesWithRoot.some((c) => c.path === 'report.docx')).toBe(true));
      const entry = changesWithRoot.find((c) => c.path === 'report.docx');
      expect(entry?.projectRoot).toBe(root);
      unwatchComments(target, 1);
    });

    it('this app\'s own direct write settles into exactly ONE docComments:changed', async () => {
      const docPath = path.join(root, 'direct-write.xlsx');
      await fs.promises.writeFile(docPath, 'original bytes');
      const target: CommentsWatchTarget = {
        kind: 'document', absolutePath: docPath, sourcePath: 'direct-write.xlsx', projectRoot: root,
      };
      await watchComments(target, 1);
      await untilDocumentLive(docPath, 'direct-write.xlsx');
      changes = [];
      // This app's own atomic write: temp file then rename (an in-place write would let the watcher see a
      // transient state).
      const tmp = `${docPath}.tmp`;
      await fs.promises.writeFile(tmp, 'mutated bytes (direct write)');
      await fs.promises.rename(tmp, docPath);
      await seen(() => expect(changes).toContain('direct-write.xlsx'));
      await settle();
      expect(changes.filter((p) => p === 'direct-write.xlsx').length).toBe(1);
      unwatchComments(target, 1);
    });

    it('a pending-mutation-queue-style applied write (also atomic rename) settles into exactly ONE push', async () => {
      const docPath = path.join(root, 'queue-applied.docx');
      await fs.promises.writeFile(docPath, 'original bytes');
      const target: CommentsWatchTarget = {
        kind: 'document', absolutePath: docPath, sourcePath: 'queue-applied.docx', projectRoot: root,
      };
      await watchComments(target, 1);
      await untilDocumentLive(docPath, 'queue-applied.docx');
      changes = [];
      // The queue's applier: backup plus atomic rename, the same write-pipeline.ts sequence.
      const backup = `${docPath}.bak`;
      await fs.promises.copyFile(docPath, backup);
      const tmp = `${docPath}.tmp`;
      await fs.promises.writeFile(tmp, 'mutated bytes (queue-applied)');
      await fs.promises.rename(tmp, docPath);
      await seen(() => expect(changes).toContain('queue-applied.docx'));
      await settle();
      expect(changes.filter((p) => p === 'queue-applied.docx').length).toBe(1);
      unwatchComments(target, 1);
    });

    it('a raw external overwrite (a colleague\'s save in real Word/Excel) settles into exactly ONE push', async () => {
      const docPath = path.join(root, 'external-save.docx');
      await fs.promises.writeFile(docPath, 'original bytes');
      const target: CommentsWatchTarget = {
        kind: 'document', absolutePath: docPath, sourcePath: 'external-save.docx', projectRoot: root,
      };
      await watchComments(target, 1);
      await untilDocumentLive(docPath, 'external-save.docx');
      changes = [];
      // A real external app is not obligated to write atomically at all —
      // this exercises a plain in-place overwrite, the case
      // `awaitWriteFinish`'s stability window exists to absorb.
      await fs.promises.writeFile(docPath, 'mutated bytes (external save)');
      await seen(() => expect(changes).toContain('external-save.docx'));
      await settle();
      expect(changes.filter((p) => p === 'external-save.docx').length).toBe(1);
      unwatchComments(target, 1);
    });

    it('refcounts two simultaneous watchers on the SAME document correctly', async () => {
      const docPath = path.join(root, 'shared.xlsx');
      await fs.promises.writeFile(docPath, 'original bytes');
      const target: CommentsWatchTarget = {
        kind: 'document', absolutePath: docPath, sourcePath: 'shared.xlsx', projectRoot: root,
      };
      await watchComments(target, 1);
      await watchComments(target, 2);
      unwatchComments(target, 1);
      // One subscriber left — the watcher must survive.
      await untilDocumentLive(docPath, 'shared.xlsx');
      changes = [];
      unwatchComments(target, 2);
      await wait(50);
      await fs.promises.writeFile(docPath, 'nobody watching anymore');
      await settle();
      expect(changes).toEqual([]);
    });

    // A 'document' target has no root scoping, so distinct watchers are capped at 32: a 33rd returns
    // `{ok:false}`, and resubscribing a watched one is unaffected.
    it('caps the number of distinct document watchers, degrading a NEW one past the cap without disturbing existing ones', async () => {
      const targets: CommentsWatchTarget[] = [];
      for (let i = 0; i < 32; i++) {
        const docPath = path.join(root, `cap-${i}.docx`);
        await fs.promises.writeFile(docPath, 'original bytes');
        targets.push({ kind: 'document', absolutePath: docPath, sourcePath: `cap-${i}.docx`, projectRoot: root });
      }
      for (const target of targets) {
        const res = await watchComments(target, 1);
        expect(res.ok).toBe(true);
      }
      // The 33rd distinct target is refused — the cap is full.
      const overflowPath = path.join(root, 'cap-overflow.docx');
      await fs.promises.writeFile(overflowPath, 'original bytes');
      const overflow: CommentsWatchTarget = {
        kind: 'document', absolutePath: overflowPath, sourcePath: 'cap-overflow.docx', projectRoot: root,
      };
      const overflowRes = await watchComments(overflow, 1);
      expect(overflowRes).toEqual({ ok: false });

      // Re-subscribing (a SECOND subscriber) to an ALREADY-watched target is
      // NOT a new watcher, so it is unaffected by being at capacity.
      const resubscribe = await watchComments(targets[0], 2);
      expect(resubscribe.ok).toBe(true);

      for (const target of targets) unwatchComments(target, 1);
      unwatchComments(targets[0], 2);
    });
  });
});

// The macOS start gap: FSEvents delivers only after chokidar's 'ready', so a folder created in that window is
// never watched. A fake watcher that saw nothing stands in for the miss.
describe('reconcileMissedChanges — what a watch that missed its first moments recovers', () => {
  let commentsDir: string;
  let rootDir: string;
  beforeEach(async () => {
    rootDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ycd-comments-reconcile-'));
    commentsDir = path.join(rootDir, '.youcoded', 'comments');
    await fs.promises.mkdir(commentsDir, { recursive: true });
  });
  afterEach(async () => { await fs.promises.rm(rootDir, { recursive: true, force: true, maxRetries: 5 }); });

  function blindWatcher() {
    const watched: Record<string, string[]> = { [commentsDir]: [] };
    return {
      add: vi.fn((p: string) => { watched[p as string] = []; }),
      getWatched: () => watched,
    };
  }

  it('starts watching a folder created before the watch could see it, and pushes its comment file', async () => {
    const startedAt = Date.now() - 2_000;
    await fs.promises.mkdir(path.join(commentsDir, 'docs'), { recursive: true });
    await fs.promises.writeFile(path.join(commentsDir, 'docs', 'live.md.json'), '{}');
    const watcher = blindWatcher();
    const pushed: string[] = [];
    await reconcileMissedChanges(watcher, commentsDir, startedAt, new Map(), new Set(), (p) => pushed.push(p), Date.now() + 5_000);
    expect(watcher.add).toHaveBeenCalledWith(path.join(commentsDir, 'docs'));
    expect(pushed).toEqual(['docs/live.md']);
  });

  it('pushes a missed file once, not again on the next pass while it is unchanged', async () => {
    const startedAt = Date.now() - 2_000;
    await fs.promises.writeFile(path.join(commentsDir, 'plan.md.json'), '{}');
    const watcher = blindWatcher();
    const seenMtimes = new Map<string, number>();
    const pushed: string[] = [];
    await reconcileMissedChanges(watcher, commentsDir, startedAt, seenMtimes, new Set(), (p) => pushed.push(p), Date.now() + 5_000);
    await reconcileMissedChanges(watcher, commentsDir, startedAt, seenMtimes, new Set(), (p) => pushed.push(p), Date.now() + 5_000);
    expect(pushed).toEqual(['plan.md']);
  });

  it('never re-pushes a change the watcher already delivered, or one it is still settling', async () => {
    const startedAt = Date.now() - 2_000;
    await fs.promises.writeFile(path.join(commentsDir, 'seen.md.json'), '{}');
    await fs.promises.writeFile(path.join(commentsDir, 'fresh.md.json'), '{}');
    const watcher = blindWatcher();
    const pushed: string[] = [];
    // 'seen' was delivered by chokidar; 'fresh' is checked "now", inside the settle window.
    await reconcileMissedChanges(watcher, commentsDir, startedAt, new Map(), new Set(['seen.md']), (p) => pushed.push(p), Date.now());
    expect(pushed).toEqual([]);
  });

  it('leaves files from before the watch began and the .pending queue alone', async () => {
    const old = path.join(commentsDir, 'old.md.json');
    await fs.promises.writeFile(old, '{}');
    const past = new Date(Date.now() - 60_000);
    await fs.promises.utimes(old, past, past);
    await fs.promises.mkdir(path.join(commentsDir, '.pending'), { recursive: true });
    await fs.promises.writeFile(path.join(commentsDir, '.pending', 'req-1.json'), '{}');
    const watcher = blindWatcher();
    const pushed: string[] = [];
    await reconcileMissedChanges(watcher, commentsDir, Date.now() - 2_000, new Map(), new Set(), (p) => pushed.push(p), Date.now() + 5_000);
    expect(pushed).toEqual([]);
    expect(watcher.add).not.toHaveBeenCalled();
  });
});
