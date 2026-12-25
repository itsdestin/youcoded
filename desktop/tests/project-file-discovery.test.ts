import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { discoverProjectFiles, invalidateDiscoveryCache } from '../src/main/artifacts/project-file-discovery';

let root: string;

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'disco-'));
  // Documents at various depths
  fs.writeFileSync(path.join(root, 'README.md'), '# hi');
  fs.writeFileSync(path.join(root, 'notes.txt'), 'note');
  fs.mkdirSync(path.join(root, 'docs'));
  fs.writeFileSync(path.join(root, 'docs', 'spec.md'), '# spec');
  fs.writeFileSync(path.join(root, 'data.xlsx'), 'binary');
  // Source code IS discovered now — "All files" is a full browser (every type).
  fs.writeFileSync(path.join(root, 'index.ts'), 'code');
  fs.writeFileSync(path.join(root, 'app.py'), 'code');
  // High-noise byproducts that must NOT be discovered (lockfiles, maps, minified).
  fs.writeFileSync(path.join(root, 'package-lock.json'), '{}');
  fs.writeFileSync(path.join(root, 'bundle.js.map'), '{}');
  // Excluded directories must be skipped entirely
  fs.mkdirSync(path.join(root, 'node_modules', 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(root, 'node_modules', 'pkg', 'README.md'), 'dep');
  fs.mkdirSync(path.join(root, '.git'));
  fs.writeFileSync(path.join(root, '.git', 'NOTES.md'), 'git');
  fs.mkdirSync(path.join(root, '.hidden'));
  fs.writeFileSync(path.join(root, '.hidden', 'secret.md'), 'hidden');
});

afterAll(() => {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
});

describe('discoverProjectFiles', () => {
  it('finds ALL file types (incl. code, incl. nested) but skips noise byproducts', async () => {
    invalidateDiscoveryCache(root);
    const { files, truncated } = await discoverProjectFiles(root);
    const rels = files.map((f) => f.path).sort();
    // Code (index.ts, app.py) IS included now; lockfile + .map are NOT.
    expect(rels).toEqual(['README.md', 'app.py', 'data.xlsx', 'docs/spec.md', 'index.ts', 'notes.txt']);
    expect(rels).not.toContain('package-lock.json');
    expect(rels).not.toContain('bundle.js.map');
    expect(truncated).toBe(false);
  });

  it('skips node_modules, .git, and dot-directories', async () => {
    invalidateDiscoveryCache(root);
    const { files } = await discoverProjectFiles(root);
    const rels = files.map((f) => f.path);
    expect(rels.some((r) => r.includes('node_modules'))).toBe(false);
    expect(rels.some((r) => r.includes('.git'))).toBe(false);
    expect(rels.some((r) => r.includes('.hidden'))).toBe(false);
  });

  it('marks every discovered record as discovered with id == relative path', async () => {
    invalidateDiscoveryCache(root);
    const { files } = await discoverProjectFiles(root);
    for (const f of files) {
      expect(f.discovered).toBe(true);
      expect(f.id).toBe(f.path);     // id is the canonical relative path
      expect(f.kind).toBe('internal');
      expect(f.status).toBe('active');
    }
  });

  it('does NOT descend into nested git repos (deterministic, bounded scan)', async () => {
    // A nested repo's documents belong to that repo, so the crawl stops at its .git.
    const sub = path.join(root, 'subrepo');
    fs.mkdirSync(path.join(sub, '.git'), { recursive: true });
    fs.writeFileSync(path.join(sub, 'INNER.md'), 'inner repo doc');
    // A nested git WORKTREE marks its root with a .git FILE (not a dir).
    const wt = path.join(root, 'worktree');
    fs.mkdirSync(wt, { recursive: true });
    fs.writeFileSync(path.join(wt, '.git'), 'gitdir: /elsewhere');
    fs.writeFileSync(path.join(wt, 'WT.md'), 'worktree doc');
    try {
      invalidateDiscoveryCache(root);
      const { files } = await discoverProjectFiles(root);
      const rels = files.map((f) => f.path);
      expect(rels.some((r) => r.includes('subrepo'))).toBe(false);
      expect(rels.some((r) => r.includes('worktree'))).toBe(false);
    } finally {
      fs.rmSync(sub, { recursive: true, force: true });
      fs.rmSync(wt, { recursive: true, force: true });
      invalidateDiscoveryCache(root);
    }
  });

  it('caches within the TTL (same array instance) until invalidated', async () => {
    invalidateDiscoveryCache(root);
    const a = await discoverProjectFiles(root);
    const b = await discoverProjectFiles(root);
    expect(b).toBe(a); // cached result reused
    invalidateDiscoveryCache(root);
    const c = await discoverProjectFiles(root);
    expect(c).not.toBe(a); // fresh scan after invalidation
  });

  // import-file.ts copies to a `.youcoded-import-*.part` temp in the destination and renames; a crash
  // strands it, and the dot-prefix skip covers only directories.
  it('skips abandoned import temp files (.youcoded-import-*.part)', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'disco-part-'));
    try {
      fs.writeFileSync(path.join(tmpRoot, 'keep.md'), 'real');
      fs.writeFileSync(path.join(tmpRoot, '.youcoded-import-123-456-budget.xlsx.part'), 'debris');
      // A user file that merely ENDS in .part is not ours and must survive.
      fs.writeFileSync(path.join(tmpRoot, 'chapter.part'), 'user file');
      invalidateDiscoveryCache(tmpRoot);
      const { files } = await discoverProjectFiles(tmpRoot);
      const rels = files.map((f) => f.path).sort();
      expect(rels).toEqual(['chapter.part', 'keep.md']);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('discoverProjectFiles asked twice at once', () => {
  it('walks the folder once, and again after it is invalidated mid-walk', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-discovery-twice-'));
    fs.writeFileSync(path.join(dir, 'a.md'), 'a');
    const readdir = vi.spyOn(fs.promises, 'readdir');
    try {
      const [a, b] = await Promise.all([discoverProjectFiles(dir), discoverProjectFiles(dir)]);
      expect(b).toBe(a);
      expect(readdir).toHaveBeenCalledTimes(1);
      expect(a.files[0].lastModified).not.toBe('');

      invalidateDiscoveryCache(dir);
      const stale = discoverProjectFiles(dir);
      fs.writeFileSync(path.join(dir, 'b.md'), 'b');
      invalidateDiscoveryCache(dir);
      const fresh = await discoverProjectFiles(dir);
      expect(fresh).not.toBe(await stale);
      expect(fresh.files.map((f) => f.path).sort()).toEqual(['a.md', 'b.md']);
    } finally { readdir.mockRestore(); fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('discoverProjectFiles cost', () => {
  it('counts without reading file dates, and never hands that dateless walk to a list', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'disco-count-'));
    try {
      fs.writeFileSync(path.join(tmp, 'a.md'), 'x');
      fs.writeFileSync(path.join(tmp, 'b.md'), 'x');
      const stat = vi.spyOn(fs.promises, 'stat');
      expect((await discoverProjectFiles(tmp, { countOnly: true })).files).toHaveLength(2);
      expect(stat).not.toHaveBeenCalled();
      const listed = await discoverProjectFiles(tmp);
      expect(listed.files.every((f) => f.lastModified !== '')).toBe(true);
      // The list walk is good enough for a count, so it is reused.
      expect(await discoverProjectFiles(tmp, { countOnly: true })).toBe(listed);
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(tmp, { recursive: true, force: true });
      invalidateDiscoveryCache(tmp);
    }
  });

  it('reads dates together and keeps listing order', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'disco-once-'));
    let inFlight = 0;
    let most = 0;
    const real = fs.promises.stat.bind(fs.promises);
    try {
      for (let i = 0; i < 40; i++) fs.writeFileSync(path.join(tmp, `f${String(i).padStart(2, '0')}.md`), 'x');
      const stat = vi.spyOn(fs.promises, 'stat').mockImplementation((async (p: fs.PathLike) => {
        most = Math.max(most, ++inFlight);
        try { return await real(p); } finally { inFlight--; }
      }) as typeof fs.promises.stat);
      const a = await discoverProjectFiles(tmp);
      expect(stat).toHaveBeenCalledTimes(40);
      expect(most).toBeGreaterThan(1);
      expect(most).toBeLessThanOrEqual(32);
      expect(a.files.map((f) => f.path)).toEqual(fs.readdirSync(tmp));
      expect(a.files.every((f) => f.lastModified !== '')).toBe(true);
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(tmp, { recursive: true, force: true });
      invalidateDiscoveryCache(tmp);
    }
  });
});
