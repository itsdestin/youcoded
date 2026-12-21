// Tests for the one-time legacy symlink sweep (Plan 2c demolition list).
// The legacy SyncService.aggregateConversations() symlinked every conversation
// .jsonl into the home-dir project slug, and rewriteProjectSlugs() junctioned
// foreign-device slug DIRECTORIES into the current slug. Deleting the creators
// does NOT remove the ~687 links already on disk — this sweep does. It MUST use
// lstat (never stat) so it never follows a link, and remove ONLY symlinks/
// junctions, never real files/dirs.
//
// Uses REAL temp dirs (fs.mkdtempSync) — the whole point is real on-disk link
// behavior. Windows dir junctions (fs.symlinkSync(target, path, 'junction'))
// always work without privilege; genuine FILE symlinks may need admin, so that
// one case is guarded with a try/skip (junction cases always run).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sweepProjectSymlinks } from '../src/main/conversations/symlink-sweep';

let tmp: string;
let projectsDir: string; // stands in for ~/.claude/projects
let targetsDir: string;  // real files/dirs the links point AT (outside projectsDir)

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-sweep-'));
  projectsDir = path.join(tmp, 'projects');
  targetsDir = path.join(tmp, 'targets');
  fs.mkdirSync(projectsDir, { recursive: true });
  fs.mkdirSync(targetsDir, { recursive: true });
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const read = (p: string) => fs.readFileSync(p, 'utf8');

// Create a real slug dir under projects and return its path.
function slugDir(name: string): string {
  const p = path.join(projectsDir, name);
  fs.mkdirSync(p, { recursive: true });
  return p;
}

// Try to make a genuine file symlink; return false (so the test can self-skip)
// if the platform refuses (EPERM without admin on Windows).
function tryFileSymlink(target: string, link: string): boolean {
  try {
    fs.symlinkSync(target, link, 'file');
    return true;
  } catch {
    return false;
  }
}

describe('sweepProjectSymlinks', () => {
  // aggregateConversations artifact: a .jsonl symlink INSIDE a slug dir pointing
  // at the real transcript in another slug dir. The link is removed; the real
  // target file is untouched (still present with original content).
  it('removes a file symlink inside a slug dir; leaves the real target intact', () => {
    const homeSlug = slugDir('C--Users-desti');
    const realTarget = path.join(targetsDir, 'sess-1.jsonl');
    fs.writeFileSync(realTarget, 'real-transcript-content\n');
    const link = path.join(homeSlug, 'sess-1.jsonl');

    const madeSymlink = tryFileSymlink(realTarget, link);
    if (!madeSymlink) {
      // Windows without admin: fall back to a junction so we still exercise the
      // inside-slug-dir removal path (a junction to a DIR beside the slug).
      const dirTarget = path.join(targetsDir, 'sess-1-dir');
      fs.mkdirSync(dirTarget, { recursive: true });
      fs.writeFileSync(path.join(dirTarget, 'keep.txt'), 'keep\n');
      fs.symlinkSync(dirTarget, link, 'junction');

      const res = sweepProjectSymlinks(projectsDir);
      expect(res.removed).toBe(1);
      expect(res.failed).toBe(0);
      expect(fs.existsSync(link)).toBe(false);        // link gone
      expect(fs.existsSync(dirTarget)).toBe(true);    // target dir survives
      expect(read(path.join(dirTarget, 'keep.txt'))).toBe('keep\n');
      return;
    }

    const res = sweepProjectSymlinks(projectsDir);
    expect(res).toEqual({ removed: 1, failed: 0 });
    expect(fs.existsSync(link)).toBe(false);          // symlink removed
    expect(fs.existsSync(realTarget)).toBe(true);     // real file untouched
    expect(read(realTarget)).toBe('real-transcript-content\n');
  });

  // rewriteProjectSlugs artifact: a whole slug DIR that is itself a junction to a
  // foreign-device slug dir. The junction (at the slug level) is removed; the
  // target dir and its files survive.
  it('removes a dir junction at the slug level; target dir contents survive', () => {
    const realSlug = path.join(targetsDir, 'foreign-device-slug');
    fs.mkdirSync(realSlug, { recursive: true });
    fs.writeFileSync(path.join(realSlug, 'a.jsonl'), 'foreign-a\n');
    fs.writeFileSync(path.join(realSlug, 'b.jsonl'), 'foreign-b\n');

    const junctionSlug = path.join(projectsDir, 'C--Users-desti-foreign');
    fs.symlinkSync(realSlug, junctionSlug, 'junction');

    const res = sweepProjectSymlinks(projectsDir);

    expect(res).toEqual({ removed: 1, failed: 0 });
    expect(fs.existsSync(junctionSlug)).toBe(false);          // junction gone
    expect(fs.existsSync(realSlug)).toBe(true);               // target dir survives
    expect(read(path.join(realSlug, 'a.jsonl'))).toBe('foreign-a\n');
    expect(read(path.join(realSlug, 'b.jsonl'))).toBe('foreign-b\n');
  });

  // Never touches real files/dirs: a real .jsonl sits beside a junction inside a
  // slug dir — only the link is removed.
  it('leaves real files beside a symlinked one untouched', () => {
    const homeSlug = slugDir('C--Users-desti');
    const realFile = path.join(homeSlug, 'real.jsonl');
    fs.writeFileSync(realFile, 'i-am-real\n');

    // Symlinked entry beside it (junction to a dir — always creatable on Windows).
    const dirTarget = path.join(targetsDir, 'linked-dir');
    fs.mkdirSync(dirTarget, { recursive: true });
    fs.writeFileSync(path.join(dirTarget, 'inside.txt'), 'inside\n');
    const link = path.join(homeSlug, 'linked.jsonl');
    fs.symlinkSync(dirTarget, link, 'junction');

    const res = sweepProjectSymlinks(projectsDir);

    expect(res.removed).toBe(1);
    expect(res.failed).toBe(0);
    expect(fs.existsSync(link)).toBe(false);       // link removed
    expect(fs.existsSync(realFile)).toBe(true);    // real file kept
    expect(read(realFile)).toBe('i-am-real\n');
    expect(fs.existsSync(dirTarget)).toBe(true);   // link target kept
  });

  // Idempotent: a second run finds nothing to remove and does not throw.
  it('is idempotent — a second run removes 0 and does not throw', () => {
    const realSlug = path.join(targetsDir, 'foreign');
    fs.mkdirSync(realSlug, { recursive: true });
    fs.writeFileSync(path.join(realSlug, 'x.jsonl'), 'x\n');
    fs.symlinkSync(realSlug, path.join(projectsDir, 'junctioned'), 'junction');

    const first = sweepProjectSymlinks(projectsDir);
    expect(first.removed).toBe(1);

    const second = sweepProjectSymlinks(projectsDir);
    expect(second).toEqual({ removed: 0, failed: 0 });
  });

  // A user's own non-.jsonl link inside a slug dir (memory -> synced folder) survives.
  it('leaves a non-.jsonl link inside a slug dir alone', () => {
    const homeSlug = slugDir('home-mem');
    const memTarget = path.join(targetsDir, 'shared-memory');
    fs.mkdirSync(memTarget, { recursive: true });
    const memLink = path.join(homeSlug, 'memory');
    fs.symlinkSync(memTarget, memLink, 'junction');
    const jl = path.join(homeSlug, 's.jsonl');
    fs.symlinkSync(memTarget, jl, 'junction');
    const res = sweepProjectSymlinks(projectsDir);
    expect(res).toEqual({ removed: 1, failed: 0 });
    expect(fs.existsSync(memLink)).toBe(true);
    expect(fs.existsSync(jl)).toBe(false);
  });

  // Missing projectsDir is a benign no-op (never-fetched machine / fresh install).
  it('returns zero counts when the projects dir does not exist', () => {
    const res = sweepProjectSymlinks(path.join(tmp, 'does-not-exist'));
    expect(res).toEqual({ removed: 0, failed: 0 });
  });

  // Asserts the loop continues past a broken/dangling link and still removes
  // every sibling link, while leaving a real file in the same slug dir intact.
  it('processes every link even when siblings are broken/dangling', () => {
    const homeSlug = slugDir('C--Users-desti');

    // Two valid junctions (removable).
    const t1 = path.join(targetsDir, 'd1');
    const t2 = path.join(targetsDir, 'd2');
    fs.mkdirSync(t1, { recursive: true });
    fs.mkdirSync(t2, { recursive: true });
    fs.symlinkSync(t1, path.join(homeSlug, 'l1.jsonl'), 'junction');
    fs.symlinkSync(t2, path.join(homeSlug, 'l2.jsonl'), 'junction');

    // A dangling symlink (target removed): lstat still reports symbolic link.
    const danglingTarget = path.join(targetsDir, 'gone');
    fs.mkdirSync(danglingTarget, { recursive: true });
    fs.symlinkSync(danglingTarget, path.join(homeSlug, 'l3.jsonl'), 'junction');
    fs.rmSync(danglingTarget, { recursive: true, force: true });

    // A real file that must survive.
    fs.writeFileSync(path.join(homeSlug, 'real.jsonl'), 'real\n');

    const res = sweepProjectSymlinks(projectsDir);

    // All three links removed regardless of order; real file kept.
    expect(res.removed).toBe(3);
    expect(res.failed).toBe(0);
    expect(fs.existsSync(path.join(homeSlug, 'real.jsonl'))).toBe(true);
    expect(fs.existsSync(path.join(homeSlug, 'l1.jsonl'))).toBe(false);
    expect(fs.existsSync(path.join(homeSlug, 'l2.jsonl'))).toBe(false);
    expect(fs.existsSync(path.join(homeSlug, 'l3.jsonl'))).toBe(false);
  });

  // Failure accounting: force removal to throw for ONE specific link (both the
  // unlink AND the rmdir fallback fail), then assert (a) `failed` >= 1 and (b) a
  // SIBLING link in the SAME slug dir is still removed — proving the per-entry
  // try/catch keeps the loop going past a throw.
  it('counts a failed removal and still sweeps siblings in the same slug dir', () => {
    const homeSlug = slugDir('C--Users-desti');
    const t1 = path.join(targetsDir, 'boom');
    const t2 = path.join(targetsDir, 'sibling');
    fs.mkdirSync(t1, { recursive: true });
    fs.mkdirSync(t2, { recursive: true });
    const doomedLink = path.join(homeSlug, 'boom.jsonl');
    const siblingLink = path.join(homeSlug, 'sibling.jsonl');
    fs.symlinkSync(t1, doomedLink, 'junction');
    fs.symlinkSync(t2, siblingLink, 'junction');

    const realUnlink = fs.unlinkSync;
    const realRmdir = fs.rmdirSync;
    // Both removal calls throw for the doomed path only; everything else falls
    // through to the real implementation so the sibling link truly gets removed.
    const unlinkSpy = vi.spyOn(fs, 'unlinkSync').mockImplementation(((p: fs.PathLike) => {
      if (String(p) === doomedLink) throw new Error('EPERM: simulated unlink failure');
      return (realUnlink as typeof fs.unlinkSync)(p);
    }) as typeof fs.unlinkSync);
    const rmdirSpy = vi.spyOn(fs, 'rmdirSync').mockImplementation(((p: fs.PathLike, opts?: fs.RmDirOptions) => {
      if (String(p) === doomedLink) throw new Error('EPERM: simulated rmdir failure');
      return (realRmdir as (p: fs.PathLike, o?: fs.RmDirOptions) => void)(p, opts);
    }) as typeof fs.rmdirSync);

    try {
      const res = sweepProjectSymlinks(projectsDir);
      expect(res.failed).toBeGreaterThanOrEqual(1);       // doomed link counted as failed
      expect(res.removed).toBeGreaterThanOrEqual(1);       // sibling still removed
      expect(fs.existsSync(siblingLink)).toBe(false);      // loop continued past the throw
      expect(fs.existsSync(doomedLink)).toBe(true);        // doomed link survived (both calls threw)
    } finally {
      unlinkSpy.mockRestore();
      rmdirSpy.mockRestore();
    }
  });

  // Non-directory entries at the top level (a stray file directly under projects)
  // are neither symlinks nor dirs — skipped without counting as removed or failed.
  it('skips a plain file sitting directly under the projects dir', () => {
    fs.writeFileSync(path.join(projectsDir, 'stray.txt'), 'stray\n');
    slugDir('C--Users-desti'); // empty real slug dir alongside

    const res = sweepProjectSymlinks(projectsDir);

    expect(res).toEqual({ removed: 0, failed: 0 });
    expect(fs.existsSync(path.join(projectsDir, 'stray.txt'))).toBe(true);
  });
});

import { sweepProjectSymlinksOnce } from '../src/main/conversations/symlink-sweep';

describe('sweepProjectSymlinksOnce', () => {
  it('runs once; a link made after the first run survives later launches', async () => {
    const homeSlug = path.join(projectsDir, 'home');
    fs.mkdirSync(homeSlug, { recursive: true });
    const memTarget = path.join(targetsDir, 'shared-memory');
    fs.mkdirSync(memTarget, { recursive: true });
    const legacy = path.join(homeSlug, 's.jsonl');
    fs.symlinkSync(memTarget, legacy, 'junction');
    const marker = path.join(tmp, 'sweep.done');

    const first = await sweepProjectSymlinksOnce(projectsDir, marker);
    expect(first).toEqual({ removed: 1, failed: 0, skipped: false });
    expect(fs.existsSync(marker)).toBe(true);

    // User later links an old slug at a renamed project's slug, and a memory folder.
    const slugLink = path.join(projectsDir, 'old-slug');
    fs.symlinkSync(memTarget, slugLink, 'junction');
    const memLink = path.join(homeSlug, 'memory');
    fs.symlinkSync(memTarget, memLink, 'junction');

    const second = await sweepProjectSymlinksOnce(projectsDir, marker);
    expect(second.skipped).toBe(true);
    expect(fs.existsSync(slugLink)).toBe(true);
    expect(fs.existsSync(memLink)).toBe(true);
  });

  it('does not stamp the marker when the sweep failed, so it retries', async () => {
    const marker = path.join(tmp, 'sub', 'missing-dir', 'sweep.done');
    const res = await sweepProjectSymlinksOnce(projectsDir, marker);
    expect(res.skipped).toBe(false); // marker write fails benignly (no parent dir)
    expect(fs.existsSync(marker)).toBe(false);
  });
});
