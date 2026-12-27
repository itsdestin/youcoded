// A file that cannot be written here yet is remembered across a restart: forgotten, the next save reads its absence as a deletion and removes it everywhere.
import fs from 'fs';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
vi.mock('../../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { FilesWorld } from './world';

describe.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('a file still waiting to be written', () => {
  it('survives a restart: it is never recorded as deleted, and arrives once the way is clear', async () => {
    const w = new FilesWorld(['A', 'B']); await w.all(); w.write('A', 'sub/seed.txt', 's\n'); await w.quiesce();
    const sub = path.join(w.devs.get('B')!.root, 'sub');
    fs.chmodSync(sub, 0o555);
    try {
      w.write('A', 'sub/new.txt', 'n\n'); await w.quiesce();
      expect(fs.existsSync(path.join(sub, 'new.txt'))).toBe(false);
      await w.device('B'); await w.quiesce(); await w.quiesce();
      expect(w.read('A', 'sub/new.txt')).toBe('n\n');
    } finally { fs.chmodSync(sub, 0o755); }
    await w.quiesce(); await w.quiesce();
    expect(w.read('A', 'sub/new.txt')).toBe('n\n');
    expect(w.read('B', 'sub/new.txt')).toBe('n\n');
  }, 600_000);
});
