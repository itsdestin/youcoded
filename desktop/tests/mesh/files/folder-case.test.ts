// Two folders that differ only in capitals ("Docs/", "docs/") and a disk that takes them for one. The second device is REAL here (Windows,
// Mac): nothing is simulated, so it skips elsewhere. The first needs a disk that tells the two apart.
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, describe, expect, it, vi } from 'vitest';
vi.mock('../../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { renameNames } from '../../../src/main/mesh/files/rename-names';
import { FilesWorld } from './world';

const folds = (dir: string): boolean => { fs.writeFileSync(path.join(dir, 'probe'), ''); const yes = fs.existsSync(path.join(dir, 'PROBE')); fs.rmSync(path.join(dir, 'probe')); return yes; };
const volume: string[] = [];
/** A folder that keeps "Docs" and "docs" apart; null where this computer cannot make one. */
function apart(): string | null {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apart-'));
  try {
    if (process.env.APART) return fs.mkdtempSync(path.join(process.env.APART, 'a-'));
    if (process.platform === 'win32') execFileSync('fsutil.exe', ['file', 'setCaseSensitiveInfo', dir, 'enable'], { stdio: 'ignore' });
    if (process.platform === 'darwin') {
      execFileSync('hdiutil', ['create', '-size', '300m', '-fs', 'Case-sensitive APFS', '-volname', 'apart', path.join(dir, 'v.dmg')], { stdio: 'ignore' });
      const at = path.join(dir, 'm'); execFileSync('hdiutil', ['attach', path.join(dir, 'v.dmg'), '-mountpoint', at, '-nobrowse'], { stdio: 'ignore' });
      volume.push(at); return at;
    }
    return folds(dir) ? null : dir;
  } catch (e) { process.stdout.write(`no folder that keeps names apart here: ${(e as Error).message}\n`); return null; }
}
const REAL = process.platform === 'win32' || process.platform === 'darwin' || !!process.env.CF;
const APART = REAL ? apart() : null;
if (REAL) process.stdout.write(`folder-case: ${APART ? 'running' : 'SKIPPED, no folder that keeps names apart'}\n`);
afterAll(() => { for (const v of volume) { try { execFileSync('hdiutil', ['detach', v, '-force'], { stdio: 'ignore' }); } catch { /* benign: the runner is thrown away */ } } });

/** A holds both folders; B is this computer's own disk (Windows, Mac), which cannot. */
async function two(): Promise<FilesWorld> {
  const w = new FilesWorld(['A', 'B']); const base = (w as unknown as { base: string }).base;
  const at = path.join(base, 'A', 'work'); fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.symlinkSync(fs.mkdtempSync(path.join(APART!, 'p-')), at, 'junction');
  if (process.env.CF) { const b = path.join(base, 'B', 'work'); fs.mkdirSync(path.dirname(b), { recursive: true }); fs.symlinkSync(fs.mkdtempSync(path.join(process.env.CF, 'b-')), b); }
  await w.device('A', { foldsNames: false }); // (the test world says "does not fold" unless told: left undefined, B decides by its system, as the app does)
  await w.device('B', { foldsNames: process.env.CF ? true : undefined });
  expect(folds(w.devs.get('B')!.root)).toBe(true); expect(folds(w.devs.get('A')!.root)).toBe(false);
  return w;
}
const said = (w: FilesWorld, d: string, reason: string) => w.devs.get(d)!.project.attentionNow().filter((a) => a.reason === reason);

describe.skipIf(!APART)('two folders that differ only in capitals, on a real disk that takes them for one', () => {
  // which folder the second device had first
  it.each([['Docs', 'docs'], ['docs', 'Docs']] as const)('it has %s, then %s arrives: nothing is written, nothing lost; "Rename all" on the other device ends it', async (mine, other) => {
    const w = await two(); const steps: string[] = [];
    const settle = async (name: string): Promise<void> => { try { await w.quiesce({ cap: 80 }); } catch (e) { steps.push(`${name}: ${(e as Error).message.split('\n')[0].slice(0, 200)}`); } };
    w.write('A', `${mine}/x.md`, `${mine} x\n`); await settle('first');
    w.write('A', `${other}/x.md`, `${other} x\n`); w.write('A', `${other}/deep/y.md`, 'y\n'); w.write('A', 'beside.txt', 'b\n'); await settle('the clash arrives');
    w.write('B', `${mine}/x.md`, 'edited on B\n'); w.write('B', 'new on B.txt', 'n\n'); await settle('B saves'); await settle('B saves again');
    expect(steps).toEqual([]);
    // nothing of that update is on B, and what B did reached A, into the right files
    expect(w.files('B')).toEqual([`${mine}/x.md`, 'new on B.txt']);
    expect([w.read('A', `${mine}/x.md`), w.read('A', `${other}/x.md`), w.read('A', 'new on B.txt')]).toEqual(['edited on B\n', `${other} x\n`, 'n\n']);
    expect(said(w, 'B', 'capitals-folders').map((a) => [a.path, a.to].sort())).toEqual([['Docs', 'docs']]);
    expect(said(w, 'B', 'capitals-folders')[0].device).toBeTruthy();
    const changes = said(w, 'A', 'capitals-rename').map((a) => ({ path: a.path!, to: a.to! }));
    expect(changes.map((c) => c.to)).toContain('docs 2/x.md');
    expect(await renameNames(w.devs.get('A')!.root, changes, -60_000)).toEqual({ renamed: changes.length, left: [] });
    await settle('after the rename'); w.write('B', 'later.txt', 'l\n'); await settle('B saves after');
    expect(steps).toEqual([]);
    expect(w.files('B')).toEqual(w.files('A'));
    for (const d of ['A', 'B']) expect(w.files(d).map((f) => w.read(d, f)!).sort()).toEqual(['b\n', 'edited on B\n', 'l\n', 'n\n', `${other} x\n`, 'y\n'].sort());
    for (const d of ['A', 'B']) expect([...said(w, d, 'capitals-folders'), ...said(w, d, 'capitals-name'), ...said(w, d, 'capitals-rename')]).toEqual([]);
  }, 600_000);

  it('both arrive at once: the second device takes nothing until one folder is renamed by hand, then syncs by itself', async () => {
    const w = await two();
    w.write('A', 'start.txt', 's\n'); await w.quiesce({ cap: 80 });
    w.write('A', 'Docs/x.md', 'capital\n'); w.write('A', 'docs/x.md', 'lower\n'); await w.quiesce({ cap: 80 });
    expect(w.files('B')).toEqual(['start.txt']);
    fs.renameSync(path.join(w.devs.get('A')!.root, 'docs'), path.join(w.devs.get('A')!.root, 'docs 2'));
    await w.quiesce({ cap: 80 });
    expect(w.files('B')).toEqual(['Docs/x.md', 'docs 2/x.md', 'start.txt']);
    expect([w.read('B', 'Docs/x.md'), w.read('B', 'docs 2/x.md')]).toEqual(['capital\n', 'lower\n']);
    w.write('B', 'later.txt', 'l\n'); await w.quiesce({ cap: 80 });
    expect(w.read('A', 'later.txt')).toBe('l\n');
    for (const d of ['A', 'B']) expect(said(w, d, 'capitals-folders')).toEqual([]);
  }, 600_000);

  it('the same two folders with no file name in common sync, with every text kept', async () => {
    const w = await two(); const steps: string[] = [];
    const settle = async (name: string): Promise<void> => { try { await w.quiesce({ cap: 80 }); } catch (e) { steps.push(`${name}: ${(e as Error).message.split('\n')[0].slice(0, 200)}`); } };
    w.write('A', 'Docs/a.md', 'a\n'); await settle('first');
    w.write('A', 'docs/b.md', 'b\n'); await settle('the second spelling arrives');
    w.write('B', 'Docs/a.md', 'a on B\n'); await settle('B edits a');
    w.write('B', 'Docs/b.md', 'b on B\n'); await settle('B edits b');
    w.write('B', 'Docs/c.md', 'c\n'); await settle('B adds');
    w.write('A', 'docs/b.md', 'b on A\n'); await settle('A edits b');
    expect(steps).toEqual([]);
    const lower = (d: string): [string, string][] => w.files(d).map((f) => [f.toLowerCase(), w.read(d, f)!] as [string, string]).sort();
    const all = [['docs/a.md', 'a on B\n'], ['docs/b.md', 'b on A\n'], ['docs/c.md', 'c\n']];
    expect(lower('B')).toEqual(all);
    expect(lower('A')).toEqual(all);
  }, 600_000);

  it('two devices that each take them for one, each making one of the folders: both say it', async () => {
    const w = await two(); const base = (w as unknown as { base: string }).base;
    if (process.env.CF) { const c = path.join(base, 'C', 'work'); fs.mkdirSync(path.dirname(c), { recursive: true }); fs.symlinkSync(fs.mkdtempSync(path.join(process.env.CF, 'c-')), c); }
    // (A is left out: two folding devices, B and C)
    w.devs.get('A')!.transport.stop(); w.devs.delete('A');
    (w.names as string[]).push('C'); await w.device('C', { foldsNames: process.env.CF ? true : undefined });
    w.write('B', 'start.txt', 's\n'); await w.quiesce({ cap: 80 });
    w.offline.add('C'); w.write('B', 'Docs/x.md', 'from B\n'); w.write('C', 'docs/x.md', 'from C\n'); await w.quiesce({ cap: 80 });
    w.offline.delete('C'); await w.quiesce({ cap: 80 });
    expect([w.read('B', 'Docs/x.md'), w.read('C', 'docs/x.md')]).toEqual(['from B\n', 'from C\n']);
    for (const d of ['B', 'C']) {
      const other = [...said(w, d, 'capitals-folders'), ...said(w, d, 'capitals-name')];
      expect(other.length, `${d} says it`).toBeGreaterThan(0);
    }
  }, 600_000);
});
