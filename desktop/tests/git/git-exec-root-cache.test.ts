// A "not a repository" answer must not be cached: git init later must be noticed.
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { resolveRepoRoot, invalidateRepoRootCache } from '../../src/main/git/git-exec';

describe('resolveRepoRoot', () => {
  it('notices a repo created after an earlier not-a-repo answer', async () => {
    invalidateRepoRootCache();
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gitroot-')));
    try {
      expect(await resolveRepoRoot(dir)).toBeNull();
      execFileSync('git', ['init', '-q'], { cwd: dir });
      expect(await resolveRepoRoot(dir)).toBe(dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
