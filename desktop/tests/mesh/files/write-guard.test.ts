// WHY: every write into a project folder must refuse to go through a link. The apply step checked its paths first, but writing back a copy that stops
// being a duplicate did not, so the check now sits in the one function that writes.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
import { FilesWorld } from './world';

vi.setConfig({ testTimeout: 120_000 });

describe('writing a file into the project folder', () => {
  it('never goes through a linked folder', async () => {
    const w = new FilesWorld(['A']);
    const a = await w.device('A');
    w.write('A', 'note.txt', 'hello');
    await w.step();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-outside-'));
    fs.symlinkSync(outside, path.join(a.root, 'sub'));
    const oid = w.git('A', ['rev-parse', 'refs/heads/main:note.txt']);
    await expect((a.project as any).writeBlob('sub/x.txt', oid, '100644')).rejects.toThrow(/not a plain folder/);
    expect(fs.readdirSync(outside)).toEqual([]);
    fs.rmSync(outside, { recursive: true, force: true });
  });
});
