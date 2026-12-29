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
    // both devices say which two names, so "Waiting" is never without its reason
    for (const d of ['A', 'B']) expect(w.devs.get(d)!.project.attentionNow().filter((a) => a.reason === 'capitals-name').map((a) => [a.path, a.to])).toEqual([['Report.txt', 'report.txt']]);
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
});
