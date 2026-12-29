// Two names that differ only in capitals ("report.txt" and "Report.txt") cannot both be on a Mac or Windows. There, one is renamed, on every
// device, and nothing is lost. Real git, real carrier; B is told to fold names (this machine does not).
import fs from 'fs';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
vi.mock('../../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { FilesWorld } from './world';
import { caseRenames } from '../../../src/main/mesh/files/inbound';

describe('names that differ only in capitals', () => {
  it('get new names from the list alone: the same on every computer, folders too, never one already in use', () => {
    expect([...caseRenames(['Notes 2.md', 'Notes.md', 'notes.md'])]).toEqual([['notes.md', 'notes 3.md']]);
    expect([...caseRenames(['Docs/a.txt', 'docs/A.txt', 'docs/b.txt'])]).toEqual([['docs/A.txt', 'docs 2/A.txt'], ['docs/b.txt', 'docs 2/b.txt']]);
    expect([...caseRenames(['A', 'a/x'])]).toEqual([['a/x', 'a 2/x']]);
    expect([...caseRenames(['caf\u00e9.txt', 'cafe\u0301.txt', 'plain'])]).toHaveLength(1);
    expect([...caseRenames(['a/b.txt', 'a/c.txt'])]).toEqual([]);
  });

  it('one is renamed on every device, both texts are kept, and an edit of the old name never loses either', async () => {
    const w = new FilesWorld(['A', 'B']); await w.device('A'); await w.device('B', { foldsNames: true });
    w.write('A', 'report.txt', 'small\n'); await w.quiesce();
    w.write('A', 'Report.txt', 'capital\n'); w.write('A', 'Docs/one.txt', '1\n'); w.write('A', 'docs/two.txt', '2\n');
    expect(await w.quiesce({ cap: 80 })).not.toBeNull();
    for (const d of ['A', 'B']) {
      expect(w.files(d)).toEqual(['Docs/one.txt', 'Report.txt', 'docs 2/two.txt', 'report 2.txt']);
      expect([w.read(d, 'Report.txt'), w.read(d, 'report 2.txt'), w.read(d, 'docs 2/two.txt')]).toEqual(['capital\n', 'small\n', '2\n']);
    }
    // A, which tells them apart, writes the old name again while B is away: renamed once more, an extra file
    w.offline.add('B');
    w.write('A', 'report.txt', 'written again\n'); w.write('B', 'report 2.txt', 'edited on b\n'); await w.quiesce({ cap: 40 });
    w.offline.delete('B');
    expect(await w.quiesce({ cap: 80 })).not.toBeNull();
    for (const d of ['A', 'B']) {
      const all = w.files(d).map((f) => w.read(d, f));
      for (const text of ['capital\n', 'written again\n', 'edited on b\n', '1\n', '2\n']) expect(all).toContain(text);
    }
    expect(w.files('A')).toEqual(w.files('B'));
    expect(w.devs.get('B')!.project.attentionNow()).toEqual([]);
  }, 600_000);
});

// Sync set up again on a folder that holds the SECOND of two names: made here by letting B hold both, leaving only the second, and then folding.
describe('a history holding a pair, taken over where the folder has the second name', () => {
  it.each([['as it was', 'lower\n'], ['edited', 'lower, edited\n']])('%s: the second moves to its new name, the first is written, nothing is lost or repeated', async (_how, onDisk) => {
    const w = new FilesWorld(['A', 'B']); await w.device('A'); await w.device('B');
    w.write('A', 'Notes.md', 'capital\n'); w.write('A', 'notes.md', 'lower\n'); w.write('A', 'Docs/x.md', 'x\n'); w.write('A', 'docs/y.md', 'y\n');
    expect(await w.quiesce({ cap: 80 })).not.toBeNull();
    w.rm('B', 'Notes.md'); fs.rmSync(path.join(w.devs.get('B')!.root, 'Docs'), { recursive: true });
    fs.writeFileSync(path.join(w.devs.get('B')!.root, 'notes.md'), onDisk);
    await w.device('B', { foldsNames: true });
    expect(await w.quiesce({ cap: 80 })).not.toBeNull();
    for (const d of ['A', 'B']) {
      expect(w.files(d)).toEqual(['Docs/x.md', 'Notes.md', 'docs 2/y.md', 'notes 2.md']);
      expect([w.read(d, 'Notes.md'), w.read(d, 'notes 2.md'), w.read(d, 'Docs/x.md'), w.read(d, 'docs 2/y.md')]).toEqual(['capital\n', onDisk, 'x\n', 'y\n']);
    }
  }, 600_000);
});
