// Small things that now fix themselves (plan 2026-12-22-mesh-nothing-stuck).
import fs from 'fs';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
vi.mock('../../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { findStays } from '../../../src/main/mesh/files/fetch-place';
import { tmp } from '../helpers';
import { FilesWorld } from './world';

describe('a file deleted elsewhere that cannot be moved to the trash', () => {
  it('does not come back on the other devices, survives a restart, and is moved once it can be', async () => {
    const w = new FilesWorld(['A', 'B'], { extra: { trash: async () => { throw new Error('no trash'); } } }); await w.all();
    w.write('A', 'doc.txt', 'one\n'); w.write('A', 'other.txt', 'o\n'); await w.quiesce();
    // a plain file where the holding place would be: nothing can be moved there
    const blocker = path.join(w.devs.get('B')!.root, '.youcoded', 'deleted');
    fs.writeFileSync(blocker, '');
    w.rm('A', 'doc.txt'); await w.quiesce(); await w.quiesce();
    expect(w.read('B', 'doc.txt')).toBe('one\n');
    w.write('B', 'more.txt', 'm\n'); await w.quiesce();
    await w.device('B'); await w.quiesce();
    expect(w.read('A', 'doc.txt')).toBeNull();
    fs.rmSync(blocker);
    w.write('B', 'last.txt', 'l\n'); await w.quiesce(); await w.quiesce();
    expect(w.read('B', 'doc.txt')).toBeNull();
    expect(w.read('A', 'doc.txt')).toBeNull();
  }, 600_000);
});

describe('looking through a big project', () => {
  it('is given longer than fifteen seconds', async () => {
    const root = tmp('look-'); fs.writeFileSync(path.join(root, 'a.txt'), 'a');
    let t = 0;
    expect(await findStays(root, { oversize: [], count: true, now: () => (t += 20_000) - 20_000 })).toMatchObject({ cut: false, files: 1 });
  });
});
