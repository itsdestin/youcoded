// "report.txt" and "Report.txt" on a device that takes them for one name (Mac, Windows): it keeps the one it has, sets the other aside and
// syncs everything else (plan 2026-12-22-mesh-nothing-stuck). Real git, real carrier; B is told to fold names (this machine does not).
import { describe, expect, it, vi } from 'vitest';
vi.mock('../../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { FilesWorld } from './world';

describe('names that differ only in capitals', () => {
  it('a folding device keeps the one it has, never takes the other\'s words into it, and syncs everything else both ways', async () => {
    const w = new FilesWorld(['A', 'B']); await w.device('A'); await w.device('B', { foldsNames: true });
    w.write('A', 'report.txt', 'small\n'); await w.quiesce();
    w.write('A', 'Report.txt', 'capital\n'); w.write('A', 'other.txt', 'o\n'); await w.quiesce();
    expect(w.files('B')).toEqual(['other.txt', 'report.txt']);
    expect(w.read('B', 'report.txt')).toBe('small\n');
    // a restart forgets nothing: the one set aside is still not a deletion for the other device
    await w.device('B', { foldsNames: true }); w.write('B', 'after.txt', 'r\n'); await w.quiesce();
    expect(w.read('A', 'Report.txt')).toBe('capital\n');
    expect(w.read('A', 'report.txt')).toBe('small\n');
    w.rm('B', 'after.txt'); await w.quiesce();
    w.write('A', 'Report.txt', 'capital, edited\n'); w.write('B', 'mine.txt', 'm\n'); await w.quiesce();
    expect(w.files('B')).toEqual(['mine.txt', 'other.txt', 'report.txt']);
    expect(w.read('B', 'report.txt')).toBe('small\n');
    expect(w.read('A', 'mine.txt')).toBe('m\n');
    expect(w.files('A')).toEqual(['Report.txt', 'mine.txt', 'other.txt', 'report.txt']);
    // removing the set-aside one elsewhere takes nothing from this device
    w.write('A', 'Extra.txt', 'x\n'); w.write('A', 'extra.txt', 'y\n'); await w.quiesce();
    const kept = w.files('B').find((f) => f.toLowerCase() === 'extra.txt')!;
    w.rm('A', kept === 'Extra.txt' ? 'extra.txt' : 'Extra.txt'); await w.quiesce();
    expect(w.read('B', kept)).toBe(w.read('A', kept));
    // and once only one is left, that one is here
    w.rm('A', 'report.txt'); await w.quiesce();
    expect(w.files('B')).toContain('Report.txt');
    expect(w.files('B')).not.toContain('report.txt');
    expect(w.read('B', 'Report.txt')).toBe('capital, edited\n');
  }, 600_000);

  it('deleting the one shown brings the other back at once, so a new file of that name cannot be saved over it unseen', async () => {
    const w = new FilesWorld(['A', 'B']); await w.device('A'); await w.device('B', { foldsNames: true });
    w.write('A', 'notes.md', 'small\n'); w.write('A', 'keep.txt', 'k\n'); await w.quiesce();
    w.write('A', 'Notes.md', 'capital\n'); await w.quiesce();
    w.rm('B', 'notes.md'); await w.quiesce();
    expect(w.read('B', 'Notes.md')).toBe('capital\n');
    expect(w.read('A', 'Notes.md')).toBe('capital\n');
    expect(w.read('A', 'notes.md')).toBeNull();
    w.write('B', 'Notes.md', 'capital, edited on B\n'); await w.quiesce();
    expect(w.read('A', 'Notes.md')).toBe('capital, edited on B\n');
  }, 300_000);

  it('a file saved under the freed name before the hidden one is back is kept too, never written over it', async () => {
    const w = new FilesWorld(['A', 'B']); await w.device('A'); await w.device('B', { foldsNames: true });
    w.write('A', 'notes.md', 'small\n'); w.write('A', 'keep.txt', 'k\n'); await w.quiesce();
    w.write('A', 'Notes.md', 'capital\n'); await w.quiesce();
    // another file still being written holds the bringing-back off, and the person saves the name again meanwhile
    const B = w.devs.get('B')!.project; let busy = ['keep.txt']; B.setUnsettled(async () => busy);
    w.rm('B', 'notes.md'); w.write('B', 'keep.txt', 'k, still being written\n'); await w.step(); await w.step();
    w.write('B', 'Notes.md', 'saved again on B\n'); busy = []; await w.quiesce();
    for (const n of ['A', 'B']) {
      const texts = w.files(n).map((f) => w.read(n, f));
      expect(texts, n).toContain('capital\n'); expect(texts, n).toContain('saved again on B\n');
    }
  }, 300_000);
});
