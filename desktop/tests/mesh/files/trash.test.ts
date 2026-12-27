// A file another device deleted is never unlinked here (owner decision Q-4): it goes to the device's trash, else to the project's holding place
// (.youcoded/deleted/<date>/<path>, 30 days, never synced), and only when both fail does it stay (and is reported).
import fs from 'fs';
import path from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
const reported: string[] = [];
vi.mock('../../../src/main/report-failure', () => ({ reportFailure: (r: { what: string; cause?: unknown }) => { reported.push(r.what + (r.cause instanceof Error ? ` | ${r.cause.message}` : '')); } }));
import { FilesWorld } from './world';
import { removeToTrash, sweepHolding } from '../../../src/main/mesh/files/trash';
beforeEach(() => { reported.length = 0; });

/** A fake system trash: moves the file into a folder the test owns (what a real trash does), or fails on demand. */
function trashRig(failing = false) {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? '/tmp', 'trash-'));
  const taken: string[] = [];
  const fn = async (abs: string): Promise<void> => {
    if (failing) throw new Error('no trash here');
    const dest = path.join(dir, `${taken.length}-${path.basename(abs)}`); fs.copyFileSync(abs, dest); fs.rmSync(abs); taken.push(path.basename(abs));
  };
  return { dir, taken, fn };
}
const mk = async (trash?: (p: string) => Promise<void>): Promise<FilesWorld> => { const w = new FilesWorld(['A', 'B']); await w.device('A'); await w.device('B', trash ? { trash } : {}); return w; };
const settle = async (w: FilesWorld): Promise<void> => { expect(await w.quiesce({ cap: 400 })).not.toBeNull(); };
const held = (w: FilesWorld, n: string): string[] => { const base = path.join(w.devs.get(n)!.root, '.youcoded', 'deleted'); const out: string[] = []; const walk = (d: string): void => { for (const e of fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }) : []) { const p = path.join(d, e.name); e.isDirectory() ? walk(p) : out.push(path.relative(base, p).split(path.sep).slice(1).join('/')); } }; walk(base); return out.sort(); };

describe('a deletion made on another device', () => {
  it('goes to the trash, not an unlink; an emptied folder is removed; the file is not in history of the holding place', async () => {
    const t = trashRig(); const w = await mk(t.fn);
    w.write('A', 'sub/x.txt', 'x\n'); w.write('A', 'keep.txt', 'k\n'); await settle(w);
    expect(w.read('B', 'sub/x.txt')).toBe('x\n');
    w.rm('A', 'sub/x.txt'); await settle(w);
    expect(t.taken).toEqual(['x.txt']); expect(w.read('B', 'sub/x.txt')).toBeNull(); expect(fs.existsSync(path.join(w.devs.get('B')!.root, 'sub'))).toBe(false);
    expect(held(w, 'B')).toEqual([]); expect(w.read('B', 'keep.txt')).toBe('k\n');
  }, 60_000);

  it('trash fails: the file moves to the holding place and is never synced back out', async () => {
    const t = trashRig(true); const w = await mk(t.fn);
    w.write('A', 'sub/x.txt', 'x\n'); await settle(w);
    w.rm('A', 'sub/x.txt'); await settle(w);
    expect(w.read('B', 'sub/x.txt')).toBeNull(); expect(held(w, 'B')).toEqual(['sub/x.txt']);
    expect(w.files('A')).not.toContain('.youcoded/deleted'); expect(w.files('A').some((f) => f.includes('deleted'))).toBe(false);   // never reaches the other device
    expect(reported).toEqual([]);
  }, 60_000);

  it('no system trash at all (phone, headless): the holding place is used', async () => {
    const w = await mk(); w.write('A', 'x.txt', 'x\n'); w.write('A', 'keep.txt', 'k\n'); await settle(w);
    w.rm('A', 'x.txt'); await settle(w);
    expect(held(w, 'B')).toEqual(['x.txt']);
  }, 60_000);

  it('both fail: the file stays, it is reported, and it is not deleted anywhere', async () => {
    const t = trashRig(true); const w = await mk(t.fn);
    w.write('A', 'x.txt', 'x\n'); w.write('A', 'keep.txt', 'k\n'); await settle(w);
    fs.writeFileSync(path.join(w.devs.get('B')!.root, '.youcoded', 'deleted'), 'a file where the folder must go');   // the holding place cannot be made
    w.rm('A', 'x.txt'); await settle(w);
    expect(w.read('B', 'x.txt')).toBe('x\n');
    expect(reported.some((r) => r.includes('trash-failed:x.txt'))).toBe(true);
    expect((await w.devs.get('B')!.project.status()).attention.some((a) => a.reason === 'trash-failed')).toBe(true);
  }, 60_000);

  it('a file the person restores from the trash is a new file here and comes back on the other device', async () => {
    const t = trashRig(); const w = await mk(t.fn);
    w.write('A', 'x.txt', 'x\n'); w.write('A', 'keep.txt', 'k\n'); await settle(w);
    w.rm('A', 'x.txt'); await settle(w); expect(w.read('A', 'x.txt')).toBeNull();
    w.write('B', 'x.txt', 'x\n'); await settle(w);                   // restored by hand
    expect(w.read('A', 'x.txt')).toBe('x\n'); expect(w.read('B', 'x.txt')).toBe('x\n');
  }, 60_000);

  it('a very large deletion, once it goes out, reaches the other device through the trash too', async () => {
    const t = trashRig(); const w = await mk(t.fn);
    for (let i = 0; i < 30; i++) w.write('A', `f${String(i).padStart(3, '0')}.txt`, `file ${i}\n`);
    await settle(w);
    for (let i = 0; i < 25; i++) w.rm('A', `f${String(i).padStart(3, '0')}.txt`);
    w.tick += 1; await w.devs.get('A')!.project.pump();   // the brake notes the deletion
    expect((await w.devs.get('A')!.project.status()).attention.map((x) => x.reason)).toEqual(['large-deletion']);
    w.tick += 40; await w.devs.get('A')!.project.pump();   // 80 s later: past the 60 s quiet minute, so it goes
    await settle(w);
    expect((await w.devs.get('A')!.project.status()).attention).toEqual([]);
    expect(t.taken.length).toBe(25); expect(w.files('B')).toHaveLength(5);
  }, 120_000);
});

describe('the over-limit removal', () => {
  it('a file that grew past the limit on another device leaves this one through the trash', async () => {
    const t = trashRig(); const w = new FilesWorld(['A', 'B'], { maxFileBytes: 1_000_000 }); await w.device('A'); await w.device('B', { trash: t.fn });
    fs.writeFileSync(path.join(w.devs.get('A')!.root, 'f.bin'), Buffer.alloc(500_000, 1)); w.write('A', 'keep.txt', 'k\n'); await settle(w);
    fs.writeFileSync(path.join(w.devs.get('A')!.root, 'f.bin'), Buffer.alloc(1_500_000, 2)); await settle(w);
    expect(t.taken).toEqual(['f.bin']); expect(w.read('B', 'f.bin')).toBeNull();
  }, 120_000);
});

describe('a slow system trash', () => {
  it('does not hold the deletion up: past the limit the file goes to the holding place', async () => {
    const slow = async (): Promise<void> => { await new Promise((r) => setTimeout(r, 5_000)); };
    const w = new FilesWorld(['A', 'B']); await w.device('A'); await w.device('B', { trash: slow, trashMs: 200 });
    w.write('A', 'x.txt', 'x\n'); w.write('A', 'keep.txt', 'k\n'); await settle(w);
    w.rm('A', 'x.txt'); await settle(w);
    expect(w.read('B', 'x.txt')).toBeNull(); expect(held(w, 'B')).toEqual(['x.txt']);
  }, 60_000);
});

describe('holding place', () => {
  it('days older than 30 are swept; newer ones stay', async () => {
    const root = fs.mkdtempSync(path.join(process.env.TMPDIR ?? '/tmp', 'hold-'));
    try {
      for (const d of ['2026-01-01', '2026-12-01']) { fs.mkdirSync(path.join(root, '.youcoded', 'deleted', d), { recursive: true }); fs.writeFileSync(path.join(root, '.youcoded', 'deleted', d, 'f'), 'x'); }
      expect(await sweepHolding(root, new Date('2026-12-11T00:00:00Z'))).toBe(1);
      expect(fs.readdirSync(path.join(root, '.youcoded', 'deleted'))).toEqual(['2026-12-01']);
    } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); }
  });
  it('the same name removed twice in one day keeps both', async () => {
    const root = fs.mkdtempSync(path.join(process.env.TMPDIR ?? '/tmp', 'hold-'));
    try {
      const day = new Date('2026-12-11T00:00:00Z');
      for (const c of ['one', 'two']) { fs.writeFileSync(path.join(root, 'a.txt'), c); expect(await removeToTrash(root, 'a.txt', { today: day })).toBe('held'); }
      // the second goes into a numbered day folder so its original path stays exact (restorable)
      expect(fs.readdirSync(path.join(root, '.youcoded', 'deleted')).sort()).toEqual(['2026-12-11', '2026-12-11.2']);
      expect(fs.readFileSync(path.join(root, '.youcoded', 'deleted', '2026-12-11.2', 'a.txt'), 'utf8')).toBe('two');
    } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); }
  });
});

describe('a slow or failing system trash', () => {
  it('after one timeout the system trash is not asked again for a while: a batch of deletions goes straight to the holding place', async () => {
    let calls = 0; const hang = (): Promise<void> => { calls++; return new Promise<void>(() => undefined); };   // never answers
    const w = new FilesWorld(['A', 'B']); await w.device('A'); await w.device('B', { trash: hang, trashMs: 50 } as never);
    for (const n of ['a', 'b', 'c', 'd', 'keep']) w.write('A', `${n}.txt`, `${n}\n`);
    await settle(w);
    for (const n of ['a', 'b', 'c', 'd']) w.rm('A', `${n}.txt`);
    await settle(w);
    expect(calls).toBe(1);                                                           // only the first deletion waited for the system trash
    expect(held(w, 'B').sort()).toEqual(['a.txt', 'b.txt', 'c.txt', 'd.txt']);
    for (const n of ['a', 'b', 'c', 'd']) expect(w.read('B', `${n}.txt`)).toBeNull();
  }, 120_000);

  it('a slow but working system trash (it takes a moment per file): every deletion of a batch still arrives, each through the trash, none stalls the next', async () => {
    const taken: string[] = [];
    const slow = async (abs: string): Promise<void> => { await Promise.resolve(); await new Promise((r) => setImmediate(r)); taken.push(path.basename(abs)); fs.rmSync(abs); };
    const w = new FilesWorld(['A', 'B']); await w.device('A'); await w.device('B', { trash: slow } as never);
    for (const n of ['a', 'b', 'c', 'keep']) w.write('A', `${n}.txt`, `${n}\n`);
    await settle(w);
    for (const n of ['a', 'b', 'c']) w.rm('A', `${n}.txt`);
    await settle(w);
    expect(taken.sort()).toEqual(['a.txt', 'b.txt', 'c.txt']); expect(w.read('B', 'keep.txt')).toBe('keep\n');
    for (const n of ['a', 'b', 'c']) expect(w.read('B', `${n}.txt`)).toBeNull();
  }, 60_000);

  it('a failure about one file (no permission) does not switch the system trash off; an unknown failure does', async () => {
    const root = fs.mkdtempSync(path.join(process.env.TMPDIR ?? '/tmp', 'perfile-'));
    try {
      let off = 0; const day = new Date('2026-12-11T00:00:00Z');
      fs.writeFileSync(path.join(root, 'a.txt'), 'a'); fs.writeFileSync(path.join(root, 'b.txt'), 'b'); fs.writeFileSync(path.join(root, 'c.txt'), 'c');
      const denied = async (): Promise<void> => { throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }); };
      expect(await removeToTrash(root, 'a.txt', { trash: denied, today: day, onTrashFailed: () => { off++; } })).toBe('held');
      expect(off).toBe(0);
      expect(await removeToTrash(root, 'b.txt', { trash: async () => { throw new Error('the trash service is not running'); }, today: day, onTrashFailed: () => { off++; } })).toBe('held');
      expect(off).toBe(1);
      expect(await removeToTrash(root, 'c.txt', { trash: () => new Promise<void>(() => undefined), trashMs: 10, today: day, onTrashFailed: () => { off++; } })).toBe('held');
      expect(off).toBe(2);                                                              // a timeout counts too
    } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); }
  });

  it('a trash call that finishes after the holding place took the file leaves it in ONE place only', async () => {
    const root = fs.mkdtempSync(path.join(process.env.TMPDIR ?? '/tmp', 'late-')); const bin = fs.mkdtempSync(path.join(process.env.TMPDIR ?? '/tmp', 'bin-'));
    try {
      fs.writeFileSync(path.join(root, 'x.txt'), 'x');
      let finished!: () => void; const late = new Promise<void>((r) => { finished = r; });
      // a system trash that answers only when the test lets it (after the holding place took the file); the limit is 10 ms
      let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
      const slow = async (abs: string): Promise<void> => { await gate; try { fs.copyFileSync(abs, path.join(bin, 'x.txt')); fs.rmSync(abs); } catch { /* benign: the file is already gone (what a real trash reports) */ } finally { finished(); } };
      expect(await removeToTrash(root, 'x.txt', { trash: slow, trashMs: 10, today: new Date('2026-12-11T00:00:00Z') })).toBe('held');
      release(); await late;
      expect(fs.readdirSync(bin)).toEqual([]);                                       // the late trash found nothing to take
      expect(fs.readFileSync(path.join(root, '.youcoded', 'deleted', '2026-12-11', 'x.txt'), 'utf8')).toBe('x');
      expect(fs.existsSync(path.join(root, 'x.txt'))).toBe(false);
    } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); fs.rmSync(bin, { recursive: true, force: true, maxRetries: 5 }); }
  });

  it('a holding place that is a link is not written through: nothing moves and the caller is told `left`', async () => {
    const root = fs.mkdtempSync(path.join(process.env.TMPDIR ?? '/tmp', 'lnk-')); const other = fs.mkdtempSync(path.join(process.env.TMPDIR ?? '/tmp', 'other-'));
    try {
      fs.writeFileSync(path.join(root, 'x.txt'), 'x'); fs.mkdirSync(path.join(root, '.youcoded'));
      fs.symlinkSync(other, path.join(root, '.youcoded', 'deleted'));
      expect(await removeToTrash(root, 'x.txt', { today: new Date('2026-12-11T00:00:00Z') })).toBe('left');
      expect(fs.existsSync(path.join(root, 'x.txt'))).toBe(true); expect(fs.readdirSync(other)).toEqual([]);
      fs.rmSync(path.join(root, '.youcoded'), { recursive: true }); fs.symlinkSync(other, path.join(root, '.youcoded'));   // the hidden folder itself a link
      expect(await removeToTrash(root, 'x.txt', { today: new Date('2026-12-11T00:00:00Z') })).toBe('left');
      expect(fs.readdirSync(other)).toEqual([]);
    } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); fs.rmSync(other, { recursive: true, force: true, maxRetries: 5 }); }
  });
});
