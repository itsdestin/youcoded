// An update bigger than one transfer goes in several steps (plan 2026-12-22-mesh-nothing-stuck). Real git, real carrier, in-process devices.
import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
vi.mock('../../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { FilesWorld } from './world';

const MB = 1024 * 1024;

describe('more new files than one transfer can carry', () => {
  it('all arrive, in several steps, when added to a project that already syncs', async () => {
    const w = new FilesWorld(['A', 'B'], { extra: { maxBundleBytes: MB } }); await w.all();
    w.write('A', 'seed.txt', 's\n'); await w.quiesce();
    const names = Array.from({ length: 12 }, (_, i) => `photos/p${String(i).padStart(2, '0')}.jpg`);
    for (const n of names) w.write('A', n, randomBytes(200 * 1024).toString('base64').slice(0, 250 * 1024));
    await w.quiesce();
    expect(w.files('B')).toEqual([...names, 'seed.txt'].sort());
    for (const n of names) expect(w.read('B', n)).toBe(w.read('A', n));
    expect(w.devs.get('A')!.project.stats.bundlesSent).toBeGreaterThan(2);
  }, 600_000);

  it('arrive even when the other device has changed things of its own meanwhile', async () => {
    const w = new FilesWorld(['A', 'B'], { extra: { maxBundleBytes: MB } }); await w.all();
    w.write('A', 'seed.txt', 's\n'); await w.quiesce();
    for (let i = 0; i < 8; i++) w.write('A', `a${i}.bin`, randomBytes(200 * 1024).toString('base64'));
    w.write('B', 'mine.txt', 'kept\n');
    await w.quiesce();
    for (let i = 0; i < 8; i++) expect(w.read('B', `a${i}.bin`)).toBe(w.read('A', `a${i}.bin`));
    expect(w.read('A', 'mine.txt')).toBe('kept\n');
  }, 600_000);

  it('never take along a file that grew over the size limit in the same save', async () => {
    const w = new FilesWorld(['A', 'B'], { extra: { maxBundleBytes: MB }, maxFileBytes: 300 * 1024 }); await w.all();
    w.write('A', 'grow.bin', 'small\n'); await w.quiesce();
    w.write('A', 'grow.bin', randomBytes(400 * 1024).toString('base64'));
    for (let i = 0; i < 6; i++) w.write('A', `z${i}.bin`, randomBytes(150 * 1024).toString('base64'));
    await w.quiesce();
    for (let i = 0; i < 6; i++) expect(w.read('B', `z${i}.bin`)).toBe(w.read('A', `z${i}.bin`));
    expect([null, 'small\n']).toContain(w.read('B', 'grow.bin'));
  }, 600_000);

  it('lose nothing when either device restarts half way, renames included', async () => {
    const w = new FilesWorld(['A', 'B'], { extra: { maxBundleBytes: MB } }); await w.all();
    w.write('A', 'old', 'was a file\n'); w.write('A', 'z-last.txt', 'renamed later\n'); await w.quiesce();
    w.rm('A', 'old'); w.rm('A', 'z-last.txt');
    w.write('A', 'old/inside.txt', 'now a folder\n'); w.write('A', 'zz-new-name.txt', 'renamed later\n');
    const names = Array.from({ length: 10 }, (_, i) => `p${i}.bin`);
    for (const n of names) w.write('A', n, randomBytes(200 * 1024).toString('base64'));
    const have = (): number => names.filter((n) => w.read('B', n) !== null).length;
    for (let i = 0; i < 200 && !have(); i++) {
      await w.step();
      // the old name never leaves before the new one is there
      expect(w.read('B', 'z-last.txt') ?? w.read('B', 'zz-new-name.txt')).toBe('renamed later\n');
    }
    expect(have()).toBeGreaterThan(0);
    expect(have()).toBeLessThan(names.length);
    await w.device('B'); await w.quiesce({ cap: 3 }); await w.device('A'); await w.quiesce(); await w.quiesce();
    expect(w.files('A')).toEqual([...names, 'old/inside.txt', 'zz-new-name.txt'].sort());
    expect(w.files('B')).toEqual(w.files('A'));
    for (const n of names) expect(w.read('B', n)).toBe(w.read('A', n));
  }, 600_000);
});
