// THE rule of a save (files/here.ts): no file disappears anywhere unless a person deleted it. Random runs over two or three devices with files blocked for each reason, restarts, lost state and stops half way.
import fs from 'fs';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
vi.mock('../../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { HereRecord } from '../../../src/main/mesh/files/here';
import { tmp } from '../helpers';
import { FilesWorld, listFiles } from './world';

const rng = (seed: number) => (): number => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const root = (w: FilesWorld, n: string): string => w.devs.get(n)!.root;
const unprivileged = process.platform !== 'win32' && process.getuid?.() !== 0;
const POINTS = ['apply:after-journal', 'apply:after-files', 'apply:after-index', 'apply:after-ref'];
const DIRS = ['', 'a/', 'b/', 'a/c/'];

// WHY padded files and a small transfer: a save is then split into one commit per file or so (git-transport.ts commitInSteps), and every rule above must hold between them
const SPLIT = { maxBundleBytes: 64 * 1024 }; const PAD = 'x'.repeat(10_000);
/** Stop the app right after the first of a split save's commits, once. */
const stopBetweenSteps = (w: FilesWorld, n: string, armed: () => boolean, fire: () => void): void => {
  const inner = (w.devs.get(n)!.project as unknown as { inner: { git: (space: unknown, args: string[], env?: unknown) => Promise<unknown> } }).inner;
  const real = inner.git.bind(inner);
  inner.git = async (space, args, env) => { const out = await real(space, args, env); if (args[0] === 'update-ref' && args[1] === 'HEAD' && armed()) { fire(); throw new Error('stopped'); } return out; };
};

/** One run. Returns what was done, for a failed seed. `hard`: saves split into steps, and names that differ only in capitals with a device that takes them for one. */
/** `large`: some files are over the large-file limit, so "not on this device" is their normal state: they stay in every history, and someone still holds the bytes. */
async function run(seed: number, nDev: number, steps: number, hard = false, large = false, asWindows = false): Promise<void> {
  const mayBlock = unprivileged && !asWindows;   // Windows lets a test block nothing with permissions, which also changes what a seed does
  const r = rng(seed); const pick = <T>(xs: T[]): T => xs[Math.floor(r() * xs.length)];
  const names = 'ABC'.slice(0, nDev).split('');
  const w = new FilesWorld(names, { seed, ...(hard ? { extra: SPLIT } : large ? { extra: { largeFileBytes: 300 } } : {}) }); await w.all();
  const folding = hard ? names[1] : null;
  const log: string[] = [];
  const big = new Set<string>(); const made = new Set<string>(); const deleted = new Set<string>();
  // deletions the app has saved, of files nobody edited: these must still be gone at the end
  const saved = new Set<string>(); const edited = new Set<string>();
  const unblock: Array<() => void> = [];
  // A deletion a device is still waiting to carry out (its folder is left alone just now) is remembered only in state.json. With that lost, its old copy
  // is an ordinary file again and goes back: the safe side for a lost record, so those files are not asked to stay deleted.
  const losingState = (n: string): void => {
    try { for (const rel of Object.keys(JSON.parse(fs.readFileSync(path.join(root(w, n), '.youcoded', 'mesh-files', 'state.json'), 'utf8')).toTrash ?? {})) edited.add(rel); } catch { /* none yet */ }
  };
  let armed: { n: string; point: string } | null = null;
  const restart = async (n: string): Promise<void> => {
    await w.device(n, { crash: (p) => { if (armed?.n === n && armed.point === p) { armed = null; throw new Error('stopped'); } }, ...(n === folding ? { foldsNames: true } : {}) });
    stopBetweenSteps(w, n, () => armed?.n === n && armed.point === 'step', () => { armed = null; });
  };
  for (const n of names) await restart(n);
  let count = 0;
  const shortcutIn = (n: string, rel: string): boolean => rel.split('/').slice(0, -1).some((_, i, p) => { try { return fs.lstatSync(path.join(root(w, n), ...p.slice(0, i + 1))).isSymbolicLink(); } catch { return false; } });
  const add = (n: string): void => { const rel = `${pick(DIRS)}f${count++}.txt`; if (shortcutIn(n, rel)) return; /* behind a shortcut is outside the project */ const heavy = large && count % 3 === 0; try { w.write(n, rel, `${rel} by ${n}\n${hard ? PAD : heavy ? 'x'.repeat(600) : ''}`); made.add(rel); if (heavy) big.add(rel); log.push(`${n} writes ${rel}`); } catch { /* the folder is blocked: a person could not write there either */ } };
  const step = async (): Promise<void> => { try { await w.step(); } catch (e) { if ((e as Error).message !== 'stopped') throw e; log.push('stopped mid-update'); for (const n of names) await restart(n); } };
  add(names[0]); add(names[0]); add(names[0]); for (let i = 0; i < 6; i++) await step();

  for (let i = 0; i < steps; i++) {
    const n = pick(names); const here = listFiles(root(w, n)).filter((f) => made.has(f));
    const kind = pick([...(hard ? ['capitals', 'capitals', 'burst', 'burst', 'burst', 'stop', 'stop'] : []), 'write', 'write', 'edit', 'delete', 'step', 'step', 'step', 'restart', 'lose', 'readonly', 'unreadable', 'shortcut', 'repo', 'stop', 'clear', 'waiting-then-lost', 'waiting-then-lost']);
    if (kind === 'burst') { for (let k = 0; k < 4; k++) add(n); }
    else if (kind === 'capitals') {   // a device that tells the two apart makes a second name that the folding one takes for one it may have
      const from = pick(names.filter((x) => x !== folding)); const have = listFiles(root(w, from)).filter((f) => made.has(f) && f === f.toLowerCase() && !shortcutIn(from, f));
      if (have.length) { const rel = pick(have).replace(/f(\d+)\.txt$/, 'F$1.txt'); if (!made.has(rel)) { try { w.write(from, rel, `${rel} by ${from}\n`); made.add(rel); log.push(`${from} writes ${rel}`); } catch { /* blocked */ } } }
    }
    else if (kind === 'write') add(n);
    else if (kind === 'step') { await step(); log.push('step'); }
    else if (kind === 'edit' && here.length) { const rel = pick(here); try { fs.appendFileSync(path.join(root(w, n), rel), 'more\n'); edited.add(rel); log.push(`${n} edits ${rel}`); } catch { /* blocked */ } }
    else if (kind === 'delete' && here.length) { const rel = pick(here); try { w.rm(n, rel); deleted.add(rel); log.push(`${n} DELETES ${rel}`); } catch { continue; /* blocked */ }
      if (r() < 0.5) {
        try { await w.devs.get(n)!.project.pump(); } catch (e) { if ((e as Error).message !== 'stopped') throw e; for (const x of names) await restart(x); }
        const tree = w.git(n, ['ls-tree', '-r', '--name-only', 'HEAD']).split('\n');
        if (!tree.includes(rel)) { saved.add(rel); log.push(`(saved: ${rel} is deleted)`); }
      }
    }
    else if (kind === 'restart') { await restart(n); log.push(`${n} restarts`); }
    else if (kind === 'lose') {
      const what = pick(['state.json', 'here.json', 'journal.json', '', 'index']);
      const at = what === 'index' ? path.join(root(w, n), '.youcoded', 'sync.git', 'index') : path.join(root(w, n), '.youcoded', 'mesh-files', what);
      // the history's own memory of what it shares goes with the whole folder of state; losing that too is a different fault (rejoin), covered elsewhere
      if (what === 'state.json') losingState(n);
      if (what !== '') { fs.rmSync(at, { force: true }); await restart(n); log.push(`${n} loses ${what}`); }
    }
    else if ((kind === 'readonly' || kind === 'unreadable') && mayBlock) {
      const target = kind === 'readonly' ? path.join(root(w, n), pick(['a', 'b'])) : here.length ? path.join(root(w, n), pick(here)) : null;
      if (target && fs.existsSync(target)) {
        const mode = fs.statSync(target).mode & 0o777; fs.chmodSync(target, kind === 'readonly' ? 0o555 : 0); log.push(`${n} ${kind} ${path.relative(root(w, n), target)}`);
        unblock.push(() => { try { fs.chmodSync(target, mode || 0o644); } catch { /* gone */ } });
      }
    }
    else if (kind === 'shortcut' || kind === 'repo') {
      const dir = path.join(root(w, n), pick(['a', 'b']));
      if (fs.existsSync(dir) && !fs.lstatSync(dir).isSymbolicLink()) {
        if (kind === 'repo') { if (!fs.existsSync(path.join(dir, '.git'))) { try { fs.mkdirSync(path.join(dir, '.git')); } catch { continue; /* read-only */ } unblock.push(() => fs.rmSync(path.join(dir, '.git'), { recursive: true, force: true })); log.push(`${n} makes ${path.basename(dir)} a repository`); } }
        else {
          const aside = `${root(w, n)}-aside-${count++}`; try { fs.renameSync(dir, aside); } catch { continue; /* read-only: a person could not either */ } fs.mkdirSync(`${aside}-empty`); fs.symlinkSync(`${aside}-empty`, dir); log.push(`${n} replaces ${path.basename(dir)} with a shortcut`);
          unblock.push(() => { try { if (fs.lstatSync(dir).isSymbolicLink()) fs.unlinkSync(dir); if (!fs.existsSync(dir)) fs.renameSync(aside, dir); } catch { /* the folder above is read-only until a later clear */ } });
        }
      }
    }
    else if (kind === 'waiting-then-lost' && mayBlock) {   // the dangerous one: another device's file cannot be written here, and what remembered that is lost
      const dir = path.join(root(w, n), 'a'); const other = pick(names.filter((x) => x !== n));
      if (fs.existsSync(dir) && fs.statSync(dir).isDirectory() && !fs.lstatSync(dir).isSymbolicLink()) {
        const mode = fs.statSync(dir).mode & 0o777; fs.chmodSync(dir, 0o555); unblock.push(() => { try { fs.chmodSync(dir, mode); } catch { /* gone */ } });
        const rel = `a/w${count++}.txt`; if (!shortcutIn(other, rel)) { try { w.write(other, rel, `${rel} by ${other}\n`); made.add(rel); } catch { /* blocked there */ } }
        for (let s = 0; s < 3; s++) await step();
        losingState(n);
        fs.rmSync(path.join(root(w, n), '.youcoded', 'mesh-files', 'state.json'), { force: true }); await restart(n); await step();
        log.push(`${n} cannot take ${rel} from ${other}, then loses state.json`);
      }
    }
    else if (kind === 'stop') { armed = { n, point: pick(hard ? [...POINTS, 'step', 'step', 'step'] : POINTS) }; log.push(`${n} will stop at ${armed.point}`); }
    else if (kind === 'clear' && unblock.length) { unblock.pop()!(); log.push('one block cleared'); }
    if (i % 3 === 2) await step();
  }
  armed = null;
  for (let again = 0; again < 2; again++) for (const u of [...unblock].reverse()) u();   // twice: one block can sit on top of another
  for (const n of names) await restart(n);
  for (const n of names) await w.devs.get(n)!.project.hello();
  await w.quiesce({ cap: 80 }); await w.quiesce({ cap: 80 });

  const missing: string[] = [];
  // (the folding device holds one of two names that differ only in capitals; every other device must hold both)
  const holds = (n: string, rel: string): boolean => fs.existsSync(path.join(root(w, n), rel)) || (n === folding && listFiles(root(w, n)).some((f) => f.toLowerCase() === rel.toLowerCase()));
  const tracked = new Map(names.map((n) => [n, new Set(w.git(n, ['ls-tree', '-r', '--name-only', 'main']).split('\n'))]));
  for (const rel of made) if (!deleted.has(rel)) {
    if (big.has(rel)) {
      for (const n of names) if (!tracked.get(n)!.has(rel)) missing.push(`${n} no longer lists ${rel}`);
      if (!names.some((n) => fs.existsSync(path.join(root(w, n), rel)))) missing.push(`nobody holds ${rel}`);
    } else for (const n of names) if (!holds(n, rel)) missing.push(`${n} lacks ${rel}`);
  }
  expect(missing, `seed ${seed}, ${nDev} devices:\n${log.join('\n')}`).toEqual([]);
  const returned: string[] = [];
  for (const rel of saved) if (!edited.has(rel)) for (const n of names) if (listFiles(root(w, n)).includes(rel)) returned.push(`${n} still has ${rel}`);
  expect(returned, `seed ${seed}, ${nDev} devices:\n${log.join('\n')}`).toEqual([]);

  // and with nothing in the way, a deletion now reaches every device
  const gone = listFiles(root(w, names[0])).filter((f) => made.has(f) && ![...made].some((o) => o !== f && o.toLowerCase() === f.toLowerCase())).slice(0, 3);
  for (const rel of gone) w.rm(names[0], rel);
  await w.quiesce({ cap: 80 }); await w.quiesce({ cap: 80 });
  expect(gone.flatMap((rel) => names.filter((n) => listFiles(root(w, n)).includes(rel)).map((n) => `${n} still has ${rel}`)), `seed ${seed}, ${nDev} devices:\n${log.join('\n')}`).toEqual([]);
}

const SEED0 = Number(process.env.MESH_SEED ?? 1);
const RUNS = Number(process.env.MESH_RUNS ?? 4);
describe('no file disappears unless a person deleted it', () => {
  it.each(Array.from({ length: RUNS }, (_, i) => [SEED0 + i, 2 + (i % 2)]))('seed %i, %i devices', async (seed, nDev) => { await run(seed, nDev, 30); }, 1_200_000);

  it.each(Array.from({ length: RUNS }, (_, i) => [SEED0 + i, 2 + (i % 2)]))('seed %i, %i devices, saves split into steps and names set aside', async (seed, nDev) => { await run(seed, nDev, 30, true); }, 1_200_000);

  // Seeds in which a deleted file came back: a folder that was its own repository, or a shortcut, when another device deleted in it
  it.each([121, 135, 162, 164, 182, 204])('seed %i, a folder left alone while files in it are deleted', async (seed) => { await run(seed, 2 + (seed % 2), 30); }, 1_200_000);
  it.each([106, 143, 167, 208])('seed %i, the same where permissions block nothing', async (seed) => { await run(seed, 2 + (seed % 2), 30, false, false, true); }, 1_200_000);

  it('a file in the first commit of a split save, deleted after a stop between the commits, stays deleted', async () => {
    const w = new FilesWorld(['A', 'B'], { extra: SPLIT }); await w.all(); w.write('A', 'seed.txt', 's\n'); await w.quiesce();
    for (const f of ['one', 'two', 'three']) w.write('B', `${f}.txt`, `${f}\n${PAD}`);
    let armed = true; stopBetweenSteps(w, 'B', () => armed, () => { armed = false; });
    await expect(w.devs.get('B')!.project.pump()).rejects.toThrow('stopped');
    const saved = w.git('B', ['ls-tree', '--name-only', 'HEAD']).split('\n').filter((f) => f !== 'seed.txt' && f.endsWith('.txt'));
    expect(saved.length).toBeGreaterThan(0); expect(saved.length).toBeLessThan(3);
    w.rm('B', saved[0]);
    await w.device('B'); await w.quiesce(); await w.quiesce();
    expect(w.read('B', saved[0])).toBeNull(); expect(w.read('A', saved[0])).toBeNull();
    expect(w.files('A')).toEqual(w.files('B')); expect(w.files('A')).toHaveLength(3);
  }, 600_000);

  it.each(Array.from({ length: RUNS }, (_, i) => SEED0 + 40 + i))('with large files, seed %i', async (seed) => { await run(seed, 2, 30, false, true); }, 1_200_000);

  it.skipIf(!unprivileged)('a file still waiting is not deleted when state.json is lost too', async () => {
    const w = new FilesWorld(['A', 'B']); await w.all(); w.write('A', 'sub/seed.txt', 's\n'); await w.quiesce();
    const sub = path.join(root(w, 'B'), 'sub');
    fs.chmodSync(sub, 0o555);
    try {
      w.write('A', 'sub/new.txt', 'n\n'); await w.quiesce();
      fs.rmSync(path.join(root(w, 'B'), '.youcoded', 'mesh-files', 'state.json'), { force: true });
      await w.device('B'); w.write('B', 'own.txt', 'o\n'); await w.quiesce(); await w.quiesce();
      expect(w.read('A', 'sub/new.txt')).toBe('n\n');
    } finally { fs.chmodSync(sub, 0o755); }
    await w.quiesce(); await w.quiesce();
    expect(w.read('A', 'sub/new.txt')).toBe('n\n'); expect(w.read('B', 'sub/new.txt')).toBe('n\n');
  }, 600_000);

  it('a deletion a person made still travels, after a restart and after a lost record once the file was seen again', async () => {
    const w = new FilesWorld(['A', 'B']); await w.all(); w.write('A', 'a/x.txt', 'x\n'); w.write('A', 'y.txt', 'y\n'); await w.quiesce();
    w.rm('B', 'a/x.txt'); await w.device('B'); await w.quiesce();
    expect(w.read('A', 'a/x.txt')).toBeNull();
    fs.rmSync(path.join(root(w, 'B'), '.youcoded', 'mesh-files', 'here.json')); await w.device('B'); await w.quiesce();
    w.rm('B', 'y.txt'); await w.quiesce();
    expect(w.read('A', 'y.txt')).toBeNull();
  }, 600_000);

  it('a record is read with exact capitals, and a path never seen is not deleted', async () => {
    const dir = tmp('here-'); const here = new HereRecord(dir, path.join(dir, 'here.json'));
    await here.add('here.txt'); await here.add('CASE.txt');
    fs.writeFileSync(path.join(dir, 'case.txt'), 'c');
    expect(await here.deleted('here.txt')).toBe(true);
    expect(await here.deleted('CASE.txt')).toBe(true);
    expect(await here.deleted('never-seen.txt')).toBe(false);
  }, 120_000);
});
