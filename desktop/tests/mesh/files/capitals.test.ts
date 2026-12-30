// "report.txt" and "Report.txt" on a device that takes them for one name (Mac, Windows): it keeps the one it has, sets the other aside and
// syncs everything else (plan 2026-12-22-mesh-nothing-stuck). Real git, real carrier; B is told to fold names (this machine does not).
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
vi.mock('../../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { FilesWorld } from './world';
import { renameNames } from '../../../src/main/mesh/files/rename-names';
import { tmp } from '../helpers';

// The device that holds both names needs a disk that tells them apart. Windows can be told so for one folder; a Mac cannot.
const holdsBoth = ((): ((dir: string) => boolean) => (dir) => {
  fs.mkdirSync(dir, { recursive: true });
  if (process.platform === 'win32') { try { execFileSync('fsutil.exe', ['file', 'setCaseSensitiveInfo', dir, 'enable'], { stdio: 'ignore' }); } catch { return false; } }
  fs.writeFileSync(path.join(dir, 'probe'), ''); const yes = !fs.existsSync(path.join(dir, 'PROBE')); fs.rmSync(path.join(dir, 'probe')); return yes;
})();
const CAN = holdsBoth(path.join(tmp('case'), 'x'));
/** A, on a disk that holds both names, and B, which takes them for one. */
async function two(names: string[] = ['A', 'B']): Promise<FilesWorld> {
  const w = new FilesWorld(names);
  for (const n of names) if (n !== 'B') { holdsBoth(path.join((w as unknown as { base: string }).base, n, 'work')); }
  for (const n of names) await w.device(n, n === 'B' ? { foldsNames: true } : { foldsNames: false });
  return w;
}
const said = (w: FilesWorld, d: string, reason: string): Array<[string, string | undefined]> => w.devs.get(d)!.project.attentionNow().filter((a) => a.reason === reason).map((a) => [a.path!, a.to]);
/** What "Rename all" does on that device, with what it is offering now. */
const press = async (w: FilesWorld, d: string): Promise<void> => {
  const changes = said(w, d, 'capitals-rename').map(([p, to]) => ({ path: p, to: to! }));
  // (no wait for the files to settle: Windows' clock ticks in steps, so a file just written can read as changed "after now")
  expect(await renameNames(w.devs.get(d)!.root, changes, -60_000)).toEqual({ renamed: changes.length, left: [] });
};
const texts = (w: FilesWorld, d: string): string[] => w.files(d).map((f) => w.read(d, f)!).sort();

describe.skipIf(!CAN)('names that differ only in capitals', () => {
  it('a folding device keeps the one it has, never takes the other\'s words into it, and syncs everything else both ways', async () => {
    const w = await two();
    w.write('A', 'report.txt', 'small\n'); await w.quiesce();
    w.write('A', 'Report.txt', 'capital\n'); w.write('A', 'other.txt', 'o\n'); await w.quiesce();
    expect(w.files('B')).toEqual(['other.txt', 'report.txt']);
    expect(w.read('B', 'report.txt')).toBe('small\n');
    // both devices say which two names, so "Waiting" is never without its reason
    for (const d of ['A', 'B']) expect(w.devs.get(d)!.project.attentionNow().filter((a) => a.reason === 'capitals-name').map((a) => [a.path, a.to])).toEqual([['report.txt', 'Report.txt']]);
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

describe.skipIf(!CAN)('"Rename all" for names that differ only in capitals', () => {
  it('is offered only where both are, and the other device is told where', async () => {
    const w = await two();
    w.write('A', 'Notes.md', 'capital\n'); await w.quiesce(); w.write('A', 'notes.md', 'lower\n'); await w.quiesce();
    expect(said(w, 'A', 'capitals-rename')).toEqual([['notes.md', 'notes 2.md']]);
    expect(said(w, 'B', 'capitals-rename')).toEqual([]);
    expect(w.devs.get('B')!.project.attentionNow().find((a) => a.reason === 'capitals-name')?.device).toBeTruthy();
  }, 600_000);

  // B keeps whichever arrived first, so both orders are both cases: the renamed file is the one B lacks, or the one it has
  const ORDERS = [['the second device keeps the other', 'Notes.md', 'notes.md'], ['the second device keeps the renamed one', 'notes.md', 'Notes.md']] as const;
  const EDITS = ['nothing', 'A edits both before pressing', 'B edits its own before hearing', 'B edits its own after A pressed', 'C edits the renamed one before hearing', 'C edits both before hearing'] as const;
  describe.each(ORDERS)('%s', (_o, first, second) => {
    it.each(EDITS)('%s: every newest text is on every device, and nothing is left waiting', async (edit) => {
      const w = await two(['A', 'B', 'C']);
      w.write('A', first, `${first} 1\n`); await w.quiesce(); w.write('A', second, `${second} 1\n`); await w.quiesce();
      const newest = new Map([['Notes.md', 'Notes.md 1\n'], ['notes.md', 'notes.md 1\n']]);
      const change = (d: string, f: string): void => { const t = `${f} by ${d}\n`; w.write(d, f, t); newest.set(f, t); };
      if (edit === 'A edits both before pressing') { change('A', 'Notes.md'); change('A', 'notes.md'); }
      if (edit === 'B edits its own before hearing') change('B', first);
      if (edit === 'C edits the renamed one before hearing') change('C', 'notes.md');
      if (edit === 'C edits both before hearing') { change('C', 'Notes.md'); change('C', 'notes.md'); }
      await press(w, 'A');
      if (edit === 'B edits its own after A pressed') change('B', first);
      expect(await w.quiesce({ cap: 200 })).not.toBeNull();
      // (an edit of the renamed file elsewhere brings the old name back beside the new one; a second press settles it)
      if (said(w, 'A', 'capitals-rename').length) { await press(w, 'A'); expect(await w.quiesce({ cap: 200 })).not.toBeNull(); }
      for (const d of ['A', 'B', 'C']) {
        for (const t of newest.values()) expect(texts(w, d), `${d}: ${w.files(d).join(', ')}`).toContain(t);
        expect(new Set(w.files(d).map((f) => f.toLowerCase())).size).toBe(w.files(d).length);
        expect(w.files(d)).toEqual(w.files('A'));
        expect([...said(w, d, 'capitals-name'), ...said(w, d, 'capitals-rename')]).toEqual([]);
      }
    }, 600_000);
  });

  it('folders: every file of one moves to a new folder name, which is nobody\'s', async () => {
    const w = await two();
    w.write('A', 'Docs/x.md', 'capital x\n'); w.write('A', 'Docs 2/taken.md', 't\n'); await w.quiesce();
    w.write('A', 'docs/x.md', 'lower x\n'); w.write('A', 'docs/deep/y.md', 'y\n'); await w.quiesce();
    expect(said(w, 'A', 'capitals-rename')).toEqual([['docs/deep/y.md', 'docs 3/deep/y.md'], ['docs/x.md', 'docs 3/x.md']]);
    await press(w, 'A'); expect(await w.quiesce({ cap: 200 })).not.toBeNull();
    for (const d of ['A', 'B']) expect(w.files(d)).toEqual(['Docs 2/taken.md', 'Docs/x.md', 'docs 3/deep/y.md', 'docs 3/x.md']);
    for (const d of ['A', 'B']) expect(texts(w, d)).toEqual(['capital x\n', 'lower x\n', 't\n', 'y\n']);
  }, 600_000);
});
