// Ways a file was lost although nobody deleted it (a review of the deletion rule): a mounted drive taken out, a copied or restored folder, a save during an incoming write, and smaller ones.
import fs from 'fs';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
vi.mock('../../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { listHeld, restoreHeld } from '../../../src/main/mesh/files/held';
import { HereRecord } from '../../../src/main/mesh/files/here';
import { GitTransport } from '../../../src/main/sync-spaces/git-transport';
import { PERSONAL_KEPT_HERE } from '../../../src/main/sync-spaces/guards';
import { tmp } from '../helpers';
import { FilesWorld } from './world';

const two = async (opts: ConstructorParameters<typeof FilesWorld>[1] = {}): Promise<FilesWorld> => { const w = new FilesWorld(['A', 'B'], opts); await w.all(); return w; };
const settle = async (w: FilesWorld): Promise<void> => { await w.quiesce(); await w.quiesce(); };
const root = (w: FilesWorld, n: string): string => w.devs.get(n)!.root;
const record = (w: FilesWorld, n: string): string => path.join(root(w, n), '.youcoded', 'mesh-files', 'here.json');

/** Run `act` while device B is reading the incoming `content` to write it. */
const during = (w: FilesWorld, content: string, act: () => void): { hit: () => boolean } => {
  const git = (w.devs.get('B')!.project as unknown as { sgit: { bytes: (a: string[], o?: unknown) => Promise<{ out: Buffer }> } }).sgit;
  const real = git.bytes.bind(git); let hit = false;
  git.bytes = async (args, o) => { const out = await real(args, o); if (!hit && args[0] === 'cat-file' && out.out.toString() === content) { hit = true; act(); } return out; };
  return { hit: () => hit };
};

describe('a drive mounted inside a project', () => {
  it('writes, records and deletes nothing there while it is out; what others did arrives when it is back', async () => {
    let mounted = true; let drive = '';
    const devOf = async (dir: string): Promise<number> => { const real = (await fs.promises.stat(dir)).dev; return mounted && (dir === drive || dir.startsWith(`${drive}/`)) ? real + 1 : real; };
    const w = new FilesWorld(['A', 'B']); await w.device('A', { devOf }); await w.device('B');
    // as between real disks: nothing can be renamed from one to the other
    const rename = fs.promises.rename.bind(fs.promises);
    const onDrive = (p: unknown): boolean => mounted && String(p).startsWith(`${drive}/`);
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (a, b) => { if (onDrive(a) !== onDrive(b)) throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' }); await rename(a, b); });
    drive = path.join(root(w, 'A'), 'drive'); const shelf = `${root(w, 'A')}-disk`;
    w.write('A', 'top.txt', 't\n'); w.write('A', 'drive/a.txt', 'version 1\n'); w.write('A', 'drive/keep.txt', 'k\n'); w.write('A', 'drive/go.txt', 'g\n'); await settle(w);
    // taken out: the folder it was mounted on stays, empty, on the project's own disk
    fs.renameSync(drive, shelf); fs.mkdirSync(drive); mounted = false;
    await w.device('A', { devOf }); await settle(w);
    w.write('B', 'drive/a.txt', 'B EDIT version 2\n'); w.write('B', 'drive/new.txt', 'B new file\n'); w.rm('B', 'drive/go.txt'); await settle(w);
    expect(fs.readdirSync(drive)).toEqual([]);
    expect(await w.devs.get('A')!.project.away('drive/a.txt')).toBe(true);
    expect(await w.devs.get('A')!.project.away('top.txt')).toBe(false);
    expect(w.read('B', 'drive/keep.txt')).toBe('k\n');
    fs.rmdirSync(drive); fs.renameSync(shelf, drive); mounted = true; await settle(w);
    for (const n of ['A', 'B']) {
      expect(w.read(n, 'drive/a.txt')).toBe('B EDIT version 2\n'); expect(w.read(n, 'drive/new.txt')).toBe('B new file\n');
      expect(w.read(n, 'drive/keep.txt')).toBe('k\n'); expect(w.read(n, 'drive/go.txt')).toBeNull();
    }
    expect(fs.readdirSync(drive).sort()).toEqual(['a.txt', 'keep.txt', 'new.txt']);
    spy.mockRestore();
  }, 600_000);

  /** A drive with four files in device A's project, and ways to take it out, move its folder here for good, and put it in again. */
  const drives = async (): Promise<{ w: FilesWorld; drive: string; unplug: () => void; moveHere: (keep: string[]) => void; plug: () => void; end: () => void }> => {
    let mounted = true; let drive = '';
    const devOf = async (dir: string): Promise<number> => { const real = (await fs.promises.stat(dir)).dev; return mounted && (dir === drive || dir.startsWith(`${drive}/`)) ? real + 1 : real; };
    const w = new FilesWorld(['A', 'B']); await w.device('A', { devOf }); await w.device('B');
    drive = path.join(root(w, 'A'), 'drive'); const shelf = `${root(w, 'A')}-disk`;
    const rename = fs.promises.rename.bind(fs.promises);
    const onDrive = (p: unknown): boolean => mounted && String(p).startsWith(`${drive}/`);
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (a, b) => { if (onDrive(a) !== onDrive(b)) throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' }); await rename(a, b); });
    for (const f of ['a', 'b', 'c', 'd']) w.write('A', `drive/${f}.txt`, `${f} v1\n`);
    await settle(w);
    return {
      w, drive,
      unplug: () => { fs.renameSync(drive, shelf); fs.mkdirSync(drive); mounted = false; },
      moveHere: (keep) => { for (const f of keep) fs.copyFileSync(path.join(shelf, f), path.join(drive, f)); },
      // (a mount hides what the folder itself holds)
      plug: () => { fs.renameSync(drive, `${drive}-hidden-${Date.now()}`); fs.renameSync(shelf, drive); mounted = true; },
      end: () => spy.mockRestore(),
    };
  };

  it('a folder moved for good onto this disk syncs again, deleting nothing; the drive put in again later deletes nothing either', async () => {
    const d = await drives(); const { w } = d;
    d.unplug(); await settle(w);
    w.write('B', 'drive/a.txt', 'a from B, longer\n'); await settle(w);
    d.moveHere(['a.txt', 'b.txt', 'c.txt']); await settle(w);   // d.txt did not come with it
    expect(await w.devs.get('A')!.project.away('drive/a.txt')).toBe(false);
    for (const n of ['A', 'B']) { expect(w.read(n, 'drive/a.txt')).toBe('a from B, longer\n'); expect(w.read(n, 'drive/d.txt')).toBe('d v1\n'); }
    w.write('A', 'drive/new.txt', 'n\n'); w.rm('A', 'drive/b.txt'); await settle(w);
    expect(w.read('B', 'drive/new.txt')).toBe('n\n'); expect(w.read('B', 'drive/b.txt')).toBeNull();
    // the old drive again: it has none of what happened since
    d.plug(); await settle(w);
    for (const f of ['a.txt', 'c.txt', 'd.txt', 'new.txt']) expect(w.read('B', `drive/${f}`), f).not.toBeNull();
    d.end();
  }, 600_000);

  it('a folder holding few of the files is still a drive that is out', async () => {
    const d = await drives(); const { w } = d;
    d.unplug(); d.moveHere(['a.txt']); await settle(w);
    expect(await w.devs.get('A')!.project.away('drive/a.txt')).toBe(true);
    for (const f of ['b', 'c', 'd']) expect(w.read('B', `drive/${f}.txt`)).toBe(`${f} v1\n`);
    d.end();
  }, 600_000);
});

describe('a folder that was copied or put back', () => {
  const start = async (): Promise<FilesWorld> => { const w = await two(); w.write('A', 'one.txt', '1\n'); w.write('A', 'two.txt', '2\n'); await settle(w); return w; };
  const both = (w: FilesWorld, rel: string, text: string | null): void => { expect(w.read('A', rel)).toBe(text); expect(w.read('B', rel)).toBe(text); };

  it('a copy that missed a file does not delete it anywhere', async () => {
    const w = await start(); const dir = root(w, 'A'); fs.renameSync(dir, `${dir}-old`);
    fs.cpSync(`${dir}-old`, dir, { recursive: true, filter: (s) => path.basename(s) !== 'two.txt' });
    await w.device('A'); await settle(w);
    both(w, 'two.txt', '2\n');
  }, 600_000);

  it.each(['restarted', 'still running'])('an older record put back by a backup deletes nothing (app %s)', async (how) => {
    const w = await start(); const old = fs.readFileSync(record(w, 'A'));
    w.write('A', 'three.txt', '3\n'); await settle(w);
    fs.writeFileSync(record(w, 'A'), old); w.rm('A', 'two.txt');
    if (how === 'restarted') await w.device('A');
    await settle(w);
    both(w, 'two.txt', '2\n'); both(w, 'three.txt', '3\n');
  }, 600_000);

  it('no save counter outside the project (new computer, cleared app data) deletes nothing; deleting works again afterwards', async () => {
    const w = await start(); fs.rmSync(path.join(path.dirname(root(w, 'A')), 'app'), { recursive: true });
    w.rm('A', 'two.txt'); await w.device('A'); await settle(w);
    both(w, 'two.txt', '2\n');
    w.rm('A', 'two.txt'); await w.device('A'); await settle(w);
    both(w, 'two.txt', null);
  }, 600_000);

  it('visible files put back without the hidden folder count as deletions, and the other device can restore them all at once', async () => {
    // (the app first holds a large deletion for a quiet minute; brakeMs 0 skips that wait)
    const w = await two({ extra: { brakeMs: 0 } }); const names = Array.from({ length: 30 }, (_, i) => `f${i}.txt`);
    w.write('A', 'stays.txt', 's\n'); for (const f of names) w.write('A', f, `${f}\n`); await settle(w);
    for (const f of names) w.rm('A', f);
    await w.device('A'); await settle(w);
    for (const f of names) expect(w.read('B', f)).toBeNull();
    const held = await listHeld(root(w, 'B'));
    expect(held.map((h) => h.path).sort()).toEqual([...names].sort());
    expect((await restoreHeld(root(w, 'B'), held.map((h) => h.id), { deviceName: 'B' })).failed).toEqual([]);
    await settle(w);
    for (const f of names) both(w, f, `${f}\n`);
  }, 600_000);
});

describe('while an update is being written', () => {
  it.each([['a file that existed', 'v1\n'], ['a new file', null]])('what a person saves then is kept beside the incoming version (%s)', async (_what, before) => {
    const w = await two(); w.write('A', 'seed.txt', 's\n'); if (before) w.write('A', 'doc.txt', before); await settle(w);
    const race = during(w, 'v2 from A\n', () => w.write('B', 'doc.txt', 'B TYPED THIS\n'));
    w.write('A', 'doc.txt', 'v2 from A\n'); await settle(w);
    expect(race.hit()).toBe(true);
    for (const n of ['A', 'B']) expect(w.files(n).map((f) => w.read(n, f))).toEqual(expect.arrayContaining(['v2 from A\n', 'B TYPED THIS\n']));
  }, 600_000);

  it('a file deleted while the update that brought it is still running stays deleted', async () => {
    const w = await two(); w.write('A', 'seed.txt', 's\n'); await settle(w);
    let done = false;
    await w.device('B', { crash: (p) => { if (p === 'apply:after-files' && !done && w.read('B', 'new.txt') !== null) { done = true; w.rm('B', 'new.txt'); } } });
    w.write('A', 'new.txt', 'n\n'); await settle(w);
    expect(done).toBe(true);
    expect(w.read('B', 'new.txt')).toBeNull(); expect(w.read('A', 'new.txt')).toBeNull();
  }, 600_000);
});

describe('what is never taken for a deletion', () => {
  const seen = async (rel: string): Promise<{ dir: string; here: HereRecord }> => {
    const dir = tmp('here-'); fs.mkdirSync(path.join(dir, 'sub')); fs.writeFileSync(path.join(dir, rel), 'x\n');
    const here = new HereRecord(dir, path.join(dir, 'here.json')); await here.see([rel]);
    return { dir, here };
  };

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('a file in a folder that cannot be read', async () => {
    const { dir, here } = await seen('sub/x.txt'); fs.chmodSync(path.join(dir, 'sub'), 0);
    try { expect(await here.deleted('sub/x.txt')).toBe(false); } finally { fs.chmodSync(path.join(dir, 'sub'), 0o755); }
  });

  it.skipIf(process.platform === 'win32')('a file in a folder that was swapped for a shortcut', async () => {
    const { dir, here } = await seen('sub/x.txt');
    fs.renameSync(path.join(dir, 'sub'), path.join(dir, 'moved')); fs.mkdirSync(path.join(dir, 'empty')); fs.symlinkSync(path.join(dir, 'empty'), path.join(dir, 'sub'));
    expect(await here.deleted('sub/x.txt')).toBe(false);
  });

  const recorded = (w: FilesWorld, rel: string): boolean => rel in (JSON.parse(fs.readFileSync(record(w, 'B'), 'utf8')) as { paths: Record<string, number> }).paths;

  it('a file the app has just set aside (stopped before the new one is written)', async () => {
    const w = await two(); w.write('A', 'doc.txt', 'v1\n'); await settle(w);
    let stopped = false;
    await w.device('B', { crash: (p) => { if (p === 'put:after-aside' && !stopped) { stopped = true; expect(recorded(w, 'doc.txt')).toBe(false); throw new Error('stopped'); } } });
    const race = during(w, 'v2 from A\n', () => w.write('B', 'doc.txt', 'B TYPED THIS\n'));
    w.write('A', 'doc.txt', 'v2 from A\n');
    await expect(settle(w)).rejects.toThrow('stopped');
    expect(race.hit()).toBe(true); expect(recorded(w, 'doc.txt')).toBe(false);
    await w.device('B'); await settle(w);
    for (const n of ['A', 'B']) expect(w.read(n, 'doc.txt')).toBe('v2 from A\n');
  }, 600_000);

  it('a file the app is about to remove because another device deleted it', async () => {
    const w = await two(); w.write('A', 'seed.txt', 's\n'); w.write('A', 'gone.txt', 'g\n'); await settle(w);
    const stillRecorded: boolean[] = [];
    await w.device('B', { trash: async (f) => { stillRecorded.push(recorded(w, 'gone.txt')); await fs.promises.rm(f); } });
    w.rm('A', 'gone.txt'); await settle(w);
    expect(stillRecorded).toEqual([false]);
  }, 600_000);
});

describe('smaller ways', () => {
  it('a record that cannot be read stops the round instead of being started over', async () => {
    const dir = tmp('here-'); const file = path.join(dir, 'here.json'); fs.mkdirSync(file);
    await expect(new HereRecord(dir, file).deleted('x')).rejects.toThrow(/EISDIR/);
  });

  it.skipIf(process.platform === 'darwin')('two spellings of one accented name are two files: deleting one is not read as the other being there', async () => {
    const w = await two(); const composed = 'caf\u00e9.txt'; const split = 'cafe\u0301.txt';
    w.write('A', composed, 'composed\n'); w.write('A', split, 'split\n'); await settle(w);
    w.rm('A', split); await settle(w);
    expect(w.read('A', split)).toBeNull(); expect(w.read('A', composed)).toBe('composed\n');
    expect(w.read('B', composed)).toBe('composed\n'); expect(w.read('B', split)).toBeNull();
  }, 600_000);

  it('a file that is only missing is named as missing, not as impossible to write', async () => {
    const w = await two(); w.write('A', 'one.txt', '1\n'); w.write('A', 'two.txt', '2\n'); await settle(w);
    w.rm('A', 'two.txt'); fs.rmSync(record(w, 'A')); await w.device('A');
    const project = w.devs.get('A')!.project as unknown as { snapshot: () => Promise<unknown>; serial: (f: () => Promise<unknown>) => Promise<unknown>; state: { leftOut?: Array<{ path: string; why: string }> } };
    await project.serial(() => project.snapshot());
    expect(project.state.leftOut).toContainEqual({ path: 'two.txt', why: 'missing' });
  }, 600_000);

  it('many files put back into a save take a few git calls, not one each', async () => {
    const w = await two(); const names = Array.from({ length: 300 }, (_, i) => `f${i}.txt`);
    for (const f of names) w.write('A', f, `${f}\n`); await settle(w);
    for (const f of names) w.rm('A', f); w.write('A', 'other.txt', 'o\n'); fs.rmSync(record(w, 'A')); await w.device('A');
    const inner = (w.devs.get('A')!.project as unknown as { inner: { git: (s: unknown, a: string[], e?: unknown) => Promise<unknown> } }).inner;
    const real = inner.git.bind(inner); let puts = 0;
    inner.git = (s, a, e) => { if (a[0] === 'update-index' || a[0] === 'reset') puts++; return real(s, a, e); };
    await settle(w);
    expect(puts).toBeLessThan(30);
    for (const f of names) expect(w.read('B', f)).toBe(`${f}\n`);
  }, 600_000);

  it('what the Personal share drops from its history is not put back by the keep rule', async () => {
    const dir = tmp('personal-'); const space = { id: 'personal', kind: 'personal' as const, root: dir };
    const rel = `${PERSONAL_KEPT_HERE[0]}/x.txt`; let keep = false;
    const t = new GitTransport({ neverPush: true, deviceName: 'A', keepEntries: async (gone) => (keep ? gone : []) });
    const api = t as unknown as { stageAll: (s: unknown) => Promise<unknown>; git: (s: unknown, a: string[]) => Promise<{ code: number; stdout: string }> };
    await t.init(space);
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), 'x\n'); fs.writeFileSync(path.join(dir, 'n.txt'), 'n\n');
    await api.git(space, ['add', '-f', '--', rel, 'n.txt']); await api.git(space, ['commit', '-q', '-m', 'old']);
    keep = true; await api.stageAll(space);
    expect((await api.git(space, ['ls-files'])).stdout).not.toContain(rel);
  }, 600_000);
});
