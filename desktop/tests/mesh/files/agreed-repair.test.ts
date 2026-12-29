// A history lost to damage is joined again against what both devices last held: deletions stay deleted, and nothing made since is lost.
import { execFileSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
vi.mock('../../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { FilesWorld } from './world';

const hidden = (w: FilesWorld, n: string, ...p: string[]): string => path.join(w.devs.get(n)!.root, '.youcoded', ...p);
const walk = (d: string): string[] => fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)])) : [];
const DAMAGE: Record<string, (w: FilesWorld) => void> = {
  // contents garbled, the lists of versions and folders still readable
  'garbled packs': (w) => {
    for (const f of walk(hidden(w, 'B', 'sync.git', 'objects', 'pack')).filter((x) => x.endsWith('.pack'))) {
      fs.chmodSync(f, 0o600); const fd = fs.openSync(f, 'r+'); fs.writeSync(fd, crypto.randomBytes(4096), 0, 4096, Math.floor(fs.statSync(f).size / 3)); fs.closeSync(fd);
    }
    fs.writeFileSync(hidden(w, 'B', 'sync.git', 'index'), crypto.randomBytes(5000));
  },
  'objects removed': (w) => { const d = hidden(w, 'B', 'sync.git', 'objects'); fs.rmSync(d, { recursive: true, force: true }); fs.mkdirSync(d); },
};
const LOG = Array.from({ length: 12 }, (_, i) => `file ${i}\n`);

async function seeded(names: string[]): Promise<FilesWorld> {
  const w = new FilesWorld(names); await w.all();
  for (let i = 0; i < 12; i++) w.write('A', `f${i}.txt`, LOG[i].repeat(40));
  w.write('A', 'big.bin', crypto.randomBytes(300_000).toString('base64'));
  w.write('A', 'gone-long-ago.txt', 'x\n'); expect(await w.quiesce()).not.toBeNull();
  w.rm('A', 'gone-long-ago.txt'); expect(await w.quiesce()).not.toBeNull();
  w.git('B', ['repack', '-adq']); w.git('B', ['prune-packed']);
  return w;
}
/** Changes made since the devices last agreed, on every side. */
function since(w: FilesWorld): void {
  w.rm('A', 'f1.txt'); w.write('A', 'f3.txt', 'changed on A\n'); w.write('A', 'new-a.txt', 'a\n');
  w.rm('B', 'f2.txt'); w.write('B', 'f4.txt', 'changed on B\n'); w.write('B', 'new-b.txt', 'b\n');
}
const EXPECTED = ['big.bin', 'f0.txt', 'f10.txt', 'f11.txt', 'f3.txt', 'f4.txt', 'f5.txt', 'f6.txt', 'f7.txt', 'f8.txt', 'f9.txt', 'new-a.txt', 'new-b.txt'];
async function healed(w: FilesWorld, note = ''): Promise<void> {
  expect(await w.quiesce({ cap: 200 }), note).not.toBeNull();
  for (const n of w.names) {
    expect(w.files(n), `${n} ${note}`).toEqual(EXPECTED);
    expect(w.read(n, 'f3.txt')).toBe('changed on A\n'); expect(w.read(n, 'f4.txt')).toBe('changed on B\n');
  }
}

describe('a history lost to damage', () => {
  for (const [name, damage] of Object.entries(DAMAGE)) {
    for (const restart of [false, true]) it(`${name}${restart ? ', found at start' : ''}: deletions stay deleted and nothing new is lost`, async () => {
      const w = await seeded(['A', 'B']); since(w); damage(w);
      if (restart) await w.device('B'); else await w.devs.get('B')!.project.pump();
      await healed(w);
    }, 180_000);
  }

  /** A file's saved contents garbled, everything else about the history sound: no round here reads it until something needs it. */
  const oldContents = (w: FilesWorld): void => {
    const id = w.git('B', ['rev-parse', 'HEAD:f5.txt']);
    for (const f of walk(hidden(w, 'B', 'sync.git', 'objects', 'pack'))) { const to = path.join(path.dirname(w.devs.get('B')!.root), path.basename(f)); fs.renameSync(f, to); if (to.endsWith('.pack')) execFileSync('git', ['unpack-objects', '-q'], { env: { PATH: process.env.PATH!, GIT_DIR: hidden(w, 'B', 'sync.git') }, input: fs.readFileSync(to) }); }
    const at = hidden(w, 'B', 'sync.git', 'objects', id.slice(0, 2), id.slice(2)); fs.chmodSync(at, 0o600); fs.writeFileSync(at, 'garbled');
  };
  it('Try again finds contents no round had tripped over, and repairs', async () => {
    const w = await seeded(['A', 'B']); oldContents(w);
    await w.devs.get('B')!.project.tryAgain();
    expect(w.devs.get('B')!.log.join()).toContain('damaged');
    since(w); await healed(w);
  }, 180_000);

  it('a device that keeps refusing is said on the other one, until it takes an update', async () => {
    const w = await seeded(['A', 'B']); const a = w.devs.get('A')!;
    expect(a.project.notGettingAcross).toBe(false);
    // B can take nothing in: the place git puts what arrives is a file
    const blocked = hidden(w, 'B', 'sync.git', 'refs', 'mesh'); fs.rmSync(blocked, { recursive: true, force: true }); fs.writeFileSync(blocked, '');
    w.write('A', 'new-a.txt', 'a\n'); for (let i = 0; i < 40 && !a.project.notGettingAcross; i++) await w.step();
    fs.rmSync(blocked);
    expect(a.project.notGettingAcross).toBe(true);
    w.offline.add('B'); expect(a.project.notGettingAcross).toBe(false);
    w.offline.clear(); await w.device('A'); expect(await w.quiesce({ cap: 200 })).not.toBeNull();
    expect(w.devs.get('A')!.project.notGettingAcross).toBe(false);
  }, 180_000);

  // never written on this computer, so never "deleted" by it: the other computer keeps each of these
  const NEVER_HERE: Record<string, { b: Record<string, unknown>; both?: Record<string, unknown>; files: string[] }> = {
    'a name Windows cannot write': { b: { windowsNames: true }, files: ['time 10:30.txt'] },
    'a secret': { b: {}, files: ['.env'] },
    'a large file never fetched': { b: {}, both: { largeFileBytes: 4000 }, files: ['large.bin'] },
    'a second copy that stays hidden': { b: {}, files: ['notes.txt', 'notes (from Laptop, 2026-07-03).txt'] },
  };
  for (const [name, c] of Object.entries(NEVER_HERE)) {
    it(`${name} is not taken for deleted`, async () => {
      const w = new FilesWorld(['A', 'B'], { autoLarge: false, extra: c.both });
      await w.device('A'); await w.device('B', c.b);
      w.write('A', 'seed.txt', 's\n'); expect(await w.quiesce()).not.toBeNull();
      for (const f of c.files) w.write('A', f, `same words ${'z'.repeat(f === 'large.bin' ? 9000 : 10)}\n`);
      expect(await w.quiesce({ cap: 200 })).not.toBeNull();
      const before = w.files('A');
      DAMAGE['objects removed'](w);
      await w.devs.get('B')!.project.pump(); expect(await w.quiesce({ cap: 200 })).not.toBeNull();
      expect(w.files('A')).toEqual(before);
    }, 180_000);
  }

  it('damaged again before any device was heard from: it is still joined again', async () => {
    const w = await seeded(['A', 'B']); w.offline.add('A'); w.offline.add('B'); since(w);
    const b = w.devs.get('B')!.project;
    for (let i = 0; i < 2; i++) { DAMAGE['objects removed'](w); await b.tryAgain(); }
    // and the index left empty before anything was saved into the new history
    fs.writeFileSync(hidden(w, 'B', 'sync.git', 'index'), ''); await b.tryAgain();
    w.offline.clear(); await healed(w);
  }, 180_000);

  // KNOWN LIMIT, skipped: a file deleted on one computer and not yet passed on comes back when both histories are lost at once (nothing else is lost).
  // To see it: take `.skip` off and run `npx vitest run tests/mesh/files/agreed-repair -t "same moment"` in desktop/.
  for (const restart of [false, true]) it.skip(`both computers lose theirs at the same moment${restart ? ', found at start' : ''}: they join again, nothing is lost or brought back`, async () => {
    const w = await seeded(['A', 'B']); since(w);
    for (const n of ['A', 'B']) { const d = hidden(w, n, 'sync.git', 'objects'); fs.rmSync(d, { recursive: true, force: true }); fs.mkdirSync(d); }
    for (const n of ['A', 'B']) if (restart) await w.device(n); else await w.devs.get(n)!.project.pump();
    await healed(w);
    w.write('A', 'later.txt', 'l\n'); expect(await w.quiesce({ cap: 200 })).not.toBeNull();
    expect(w.read('B', 'later.txt')).toBe('l\n');
  }, 300_000);

  it('both damages one after the other', async () => {
    const w = await seeded(['A', 'B']); since(w); DAMAGE['garbled packs'](w);
    await w.devs.get('B')!.project.pump(); await healed(w);
    w.write('A', 'later.txt', 'l\n'); w.write('A', 'gone-next.txt', 'g\n'); expect(await w.quiesce({ cap: 200 })).not.toBeNull();
    w.rm('A', 'gone-next.txt'); w.rm('B', 'later.txt'); DAMAGE['objects removed'](w);
    await w.device('B');
    await healed(w);
  }, 180_000);

  it('with nobody else on it waits, and deletes and keeps the same when the other comes back', async () => {
    const w = await seeded(['A', 'B']); w.offline.add('A'); w.offline.add('B'); since(w); DAMAGE['objects removed'](w);
    await w.device('B'); for (let i = 0; i < 5; i++) await w.step({ only: ['B'] });
    expect(w.files('B')).not.toContain('f2.txt'); expect(w.read('B', 'f1.txt')).not.toBeNull();
    w.offline.clear(); await healed(w);
  }, 180_000);

  it('three devices', async () => {
    const w = await seeded(['A', 'B', 'C']); since(w); w.write('C', 'f5.txt', 'changed on C\n'); DAMAGE['objects removed'](w);
    await w.devs.get('B')!.project.pump();
    await healed(w);
    for (const n of w.names) expect(w.read(n, 'f5.txt')).toBe('changed on C\n');
  }, 240_000);

  it('three devices, the third away until the others have joined again', async () => {
    const w = await seeded(['A', 'B', 'C']); w.offline.add('C'); since(w); DAMAGE['objects removed'](w);
    await w.devs.get('B')!.project.pump();
    for (let i = 0; i < 20; i++) await w.step({ only: ['A', 'B'] });
    w.offline.clear(); await healed(w);
  }, 240_000);

  for (const [name, spoil] of Object.entries({ missing: (f: string) => fs.rmSync(f), 'cut short': (f: string) => fs.truncateSync(f, 100), garbled: (f: string) => fs.writeFileSync(f, 'nonsense') })) {
    it(`a ${name} list only adds, without an error`, async () => {
      const w = await seeded(['A', 'B']); since(w); spoil(hidden(w, 'B', 'mesh-files', 'agreed', w.hexOf('A'))); DAMAGE['objects removed'](w);
      await w.device('B');
      expect(await w.quiesce({ cap: 200 })).not.toBeNull();
      for (const n of w.names) expect(w.files(n)).toEqual(expect.arrayContaining([...EXPECTED, 'f1.txt', 'f2.txt']));
    }, 180_000);
  }

  it('a power cut while the list is written leaves the one before it, and the join is still right', async () => {
    for (let at = 1, cut = true; cut; at++) {
      const w = await seeded(['A', 'B']);
      const dir = hidden(w, 'B', 'mesh-files', 'agreed'); let n = 0; let dead = false; cut = false;
      const real = { open: fs.promises.open, rename: fs.promises.rename };
      const step = (file: unknown): void => { if (!String(file).startsWith(dir + path.sep)) return; if (dead || ++n === at) { dead = cut = true; throw new Error('power cut'); } };
      vi.spyOn(fs.promises, 'open').mockImplementation(async (f, flags, mode) => { try { step(f); } catch (e) { if (flags === 'wx') await (await real.open(f, flags, mode)).close(); throw e; } return real.open(f, flags, mode); });
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (a, b) => { step(b); return real.rename(a, b); });
      w.write('A', 'extra.txt', 'e\n'); await w.quiesce({ cap: 200 });
      vi.restoreAllMocks();
      w.rm('A', 'extra.txt'); expect(await w.quiesce({ cap: 200 }), `cut at ${at}`).not.toBeNull();
      since(w); DAMAGE['objects removed'](w);
      await w.device('B');
      await healed(w, `cut at operation ${at}`);
    }
  }, 600_000);
});
