// Two folders that differ only in capitals ("Docs/", "docs/") arriving on a disk that takes them for one. The second device is REAL here (Windows,
// Mac): nothing is simulated, so it skips elsewhere. The first needs a disk that tells the two apart.
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, describe, expect, it, vi } from 'vitest';
vi.mock('../../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { FilesWorld } from './world';
import { renameNames } from '../../../src/main/mesh/files/rename-names';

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

describe.skipIf(!APART)('two folders that differ only in capitals, on a real disk that takes them for one', () => {
  it.each([1, 2, 3, 4, 5, 6])('round %i: the rest of the project still syncs, both ways', async (round) => {
    const w = new FilesWorld(['A', 'B']); const base = (w as unknown as { base: string }).base;
    const at = path.join(base, 'A', 'work'); fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.symlinkSync(fs.mkdtempSync(path.join(APART!, 'p-')), at, 'junction');
    if (process.env.CF) { const b = path.join(base, 'B', 'work'); fs.mkdirSync(path.dirname(b), { recursive: true }); fs.symlinkSync(fs.mkdtempSync(path.join(process.env.CF, 'b-')), b); }
    await w.device('A', { foldsNames: false }); await w.device('B', process.env.CF ? { foldsNames: true } : {});
    expect(folds(w.devs.get('B')!.root)).toBe(true); expect(folds(w.devs.get('A')!.root)).toBe(false);
    const steps: string[] = []; const kept = round % 2 ? 'Docs' : 'docs';
    const settle = async (name: string): Promise<void> => { try { await w.quiesce({ cap: 80 }); } catch (e) { steps.push(`${name}: ${(e as Error).message.split('\n')[0].slice(0, 200)}`); } };
    const capital = (): void => { w.write('A', 'Docs/x.md', `capital ${round}\n`); };
    const lower = (): void => { w.write('A', 'docs/x.md', `lower ${round}\n`); w.write('A', 'docs/deep/y.md', 'y\n'); };
    w.write('A', 'Docs 2/taken.md', 't\n'); (round % 2 ? capital : lower)(); await settle('first');
    (round % 2 ? lower : capital)(); await settle('the pair arrives');
    w.write('B', 'mine.txt', `mine ${round}\n`); await settle('B saves');
    w.write('A', 'theirs.txt', `theirs ${round}\n`); await settle('A saves');
    if (steps.length) { const b = w.devs.get('B')!; const g = async (x: string[]) => (await (b.project as any).sgit.run(x, { workTree: b.root, ok: true })).out.replace(/[\n\0]/g, ' | ');
      process.stdout.write(`DUMP state ${JSON.stringify({ aside: (b.project as any).state.aside, two: (b.project as any).state.twoFolders })}\nDUMP index ${await g(['ls-files', '-t'])}\nDUMP status ${await g(['status', '--porcelain', '-uall'])}\nDUMP git ${await g(['--version'])} ignorecase=${await g(['config', 'core.ignorecase'])}\n`); }
    expect({ steps, onA: w.read('A', 'mine.txt'), onB: w.read('B', 'theirs.txt'), B: w.files('B') }).toMatchObject({ steps: [], onA: `mine ${round}\n`, onB: `theirs ${round}\n` });
    // nothing of either folder was lost on the device that holds both
    expect([w.read('A', 'Docs/x.md'), w.read('A', 'docs/x.md'), w.read('A', 'docs/deep/y.md')]).toEqual([`capital ${round}\n`, `lower ${round}\n`, 'y\n']);
    // the second device goes on working in the folder it has, and only there
    w.write('B', `${kept}/x.md`, `edited on B ${round}\n`); w.write('B', `${kept}/new.md`, 'new\n'); await settle('B edits inside');
    expect({ steps, x: w.read('A', `${kept}/x.md`), neu: w.read('A', `${kept}/new.md`) }).toEqual({ steps: [], x: `edited on B ${round}\n`, neu: 'new\n' });
    // "Rename all" on the first device brings the other folder over
    const changes = w.devs.get('A')!.project.attentionNow().filter((a) => a.reason === 'capitals-rename').map((a) => ({ path: a.path!, to: a.to! }));
    expect(changes.length).toBeGreaterThan(0);
    expect(await renameNames(w.devs.get('A')!.root, changes, -60_000)).toEqual({ renamed: changes.length, left: [] });
    await settle('after the rename'); w.write('B', 'later.txt', 'l\n'); await settle('B saves again');
    expect(steps).toEqual([]);
    expect(w.files('B')).toEqual(w.files('A'));
    for (const d of ['A', 'B']) expect(w.files(d).map((f) => w.read(d, f)!).sort()).toEqual([`edited on B ${round}\n`, 'l\n', `${round % 2 ? 'lower' : 'capital'} ${round}\n`, `mine ${round}\n`, 'new\n', 't\n', `theirs ${round}\n`, 'y\n'].sort());
  }, 600_000);

  it('two devices that fold names making one new folder two ways, with different files: merged, and both go on syncing', async () => {
    const w = new FilesWorld(['A', 'B']); const base = (w as unknown as { base: string }).base;
    if (process.env.CF) for (const n of ['A', 'B']) { const at = path.join(base, n, 'work'); fs.mkdirSync(path.dirname(at), { recursive: true }); fs.symlinkSync(fs.mkdtempSync(path.join(process.env.CF, 'm-')), at); }
    const extra = process.env.CF ? { foldsNames: true } : {};
    await w.device('A', extra); await w.device('B', extra);
    w.write('A', 'start.txt', 's\n'); await w.quiesce({ cap: 80 });
    w.write('A', 'Trip/plan.md', 'plan\n'); w.write('B', 'trip/photos.md', 'photos\n'); await w.quiesce({ cap: 80 });
    w.write('A', 'Trip/more.md', 'more\n'); w.write('B', 'trip/plan.md', 'plan, edited\n'); await w.quiesce({ cap: 80 });
    for (const d of ['A', 'B']) expect(['more', 'photos', 'plan'].map((n) => w.read(d, `trip/${n}.md`))).toEqual(['more\n', 'photos\n', 'plan, edited\n']);
  }, 600_000);

  it('a clash arriving in a folder already merged: nothing is lost and saving goes on', async () => {
    const w = new FilesWorld(['A', 'B']); const base = (w as unknown as { base: string }).base;
    const at = path.join(base, 'A', 'work'); fs.mkdirSync(path.dirname(at), { recursive: true }); fs.symlinkSync(fs.mkdtempSync(path.join(APART!, 'p-')), at, 'junction');
    if (process.env.CF) { const b = path.join(base, 'B', 'work'); fs.mkdirSync(path.dirname(b), { recursive: true }); fs.symlinkSync(fs.mkdtempSync(path.join(process.env.CF, 'b-')), b); }
    await w.device('A', { foldsNames: false }); await w.device('B', process.env.CF ? { foldsNames: true } : {});
    w.write('A', 'Docs/x.md', 'capital\n'); w.write('A', 'docs/y.md', 'y\n'); await w.quiesce({ cap: 80 });
    w.write('A', 'docs/x.md', 'lower\n'); await w.quiesce({ cap: 80 });
    w.write('B', 'mine.txt', 'mine\n'); await w.quiesce({ cap: 80 }); await w.quiesce({ cap: 80 });
    expect([w.read('A', 'mine.txt'), w.read('A', 'Docs/x.md'), w.read('A', 'docs/x.md'), w.read('A', 'docs/y.md')]).toEqual(['mine\n', 'capital\n', 'lower\n', 'y\n']);
    expect(w.files('A').length).toBeLessThanOrEqual(5);
  }, 600_000);
});
