// @vitest-environment node
import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { findTranscriptSlug } from '../src/main/ipc/session';

describe('findTranscriptSlug', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  // The caller's folder hint is probed first; the directory is listed only on a miss.
  it('lists the projects directory only when the hint misses, and never follows a path-shaped hint', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-slug-'));
    try {
      const slugDir = path.join(home, '.claude', 'projects', 'my-project');
      fs.mkdirSync(slugDir, { recursive: true });
      fs.writeFileSync(path.join(slugDir, 'abc-123.jsonl'), '');
      vi.spyOn(os, 'homedir').mockReturnValue(home);
      const readdirSpy = vi.spyOn(fs.promises, 'readdir');

      expect((await findTranscriptSlug('abc-123', 'my-project')).slug).toBe('my-project');
      expect(readdirSpy).not.toHaveBeenCalled();

      expect((await findTranscriptSlug('abc-123', 'old-folder')).slug).toBe('my-project');
      expect((await findTranscriptSlug('abc-123', '../my-project')).slug).toBe('my-project');
      expect(readdirSpy).toHaveBeenCalledTimes(2);

      expect((await findTranscriptSlug('nope', 'my-project')).slug).toBe('');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
