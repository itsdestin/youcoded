// The shared-history store (store-share.ts) against re-setup, repair and in-flight work. Real git, in-process devices.
import fs from 'fs';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
const reported: string[] = [];
vi.mock('../../../src/main/report-failure', () => ({ reportFailure: (r: { what: string; cause?: unknown }) => { reported.push(r.cause instanceof Error ? r.cause.message : r.what); } }));
import { FilesWorld } from './world';
import { sweepHolding } from '../../../src/main/mesh/files/trash';
import { jobRig, A_HEX, B_HEX, CHAT } from './fetch-rig';
const hidden = (w: FilesWorld, n: string): string => path.join(w.devs.get(n)!.root, '.youcoded');
const mk = async (): Promise<FilesWorld> => { const w = new FilesWorld(['A', 'B'], { extra: { tidyMinBytes: 0 } } as never); await w.all(); return w; };
const settle = async (w: FilesWorld): Promise<void> => { expect(await w.quiesce({ cap: 400 })).not.toBeNull(); };
const seed = (w: FilesWorld): void => { for (let i = 0; i < 12; i++) w.write('A', `d/f${i}.txt`, `file ${i}\n`.repeat(200)); };

describe('re-setup while the quarantine borrowed from the OLD history', () => {
  it('the new history joins the peer: no stuck fetch over a reference whose objects went with the old history; nothing lost', async () => {
    const w = await mk(); seed(w); await settle(w);
    expect(fs.existsSync(path.join(hidden(w, 'B'), 'mesh-remote.git', 'objects', 'info', 'alternates'))).toBe(true);    // B really borrows
    // the peer moves on while B's history is lost
    fs.rmSync(path.join(hidden(w, 'B'), 'sync.git'), { recursive: true, force: true });
    w.write('A', 'newA.txt', 'a\n'); w.write('B', 'newB.txt', 'b\n');
    await w.device('B', { tidyMinBytes: 0 }); await w.devs.get('B')!.project.rejoinWithoutBase();
    await settle(w);
    for (const n of ['A', 'B']) { expect(w.read(n, 'newA.txt')).toBe('a\n'); expect(w.read(n, 'newB.txt')).toBe('b\n'); expect(w.files(n).length).toBe(14); }
    expect(w.events('B').filter((e) => e.type === 'diverged')).toEqual([]); expect(w.events('A').filter((e) => e.type === 'diverged')).toEqual([]);
    // and the shrink keeps working on the new history
    w.write('A', 'later.txt', 'x\n'); await settle(w); expect(w.read('B', 'later.txt')).toBe('x\n');
  }, 300_000);
});

describe('shrinking while work is in flight', () => {
  it('rounds, incoming bundles and merges on both devices at once, with the shrink on after every merge: both converge on every file', async () => {
    const w = await mk(); seed(w); await settle(w);
    for (let round = 0; round < 6; round++) {
      w.write('A', `a${round}.txt`, `a ${round}\n`.repeat(100)); w.write('B', `b${round}.txt`, `b ${round}\n`.repeat(100));
      w.write('A', 'd/f0.txt', `A edit ${round}\n`);
      // pumps of both devices started together: a shrink of one runs while the other's frames arrive
      await Promise.all([w.devs.get('A')!.project.pump(), w.devs.get('B')!.project.pump()]);
      await w.step({}); 
    }
    await settle(w);
    expect(w.files('A')).toEqual(w.files('B'));
    for (let round = 0; round < 6; round++) { expect(w.read('B', `a${round}.txt`)).toBe(`a ${round}\n`.repeat(100)); expect(w.read('A', `b${round}.txt`)).toBe(`b ${round}\n`.repeat(100)); }
    expect(reported.filter((r) => /store/.test(r))).toEqual([]);
  }, 300_000);
});

describe('repair that cannot restore the history from the carrier copy', () => {
  it('is joined with the peer by the re-setup rules (no permanent "diverged"), and says so in the problems list until joined', async () => {
    const w = await mk(); seed(w); await settle(w);
    const B = w.devs.get('B')!;
    fs.rmSync(path.join(hidden(w, 'B'), 'sync.git', 'objects'), { recursive: true, force: true }); fs.mkdirSync(path.join(hidden(w, 'B'), 'sync.git', 'objects'));   // the history is broken beyond the first repair tier
    await B.project.repair();
    expect((await B.project.status()).attention.map((a) => a.reason)).toContain('history-rebuilt');
    await settle(w);
    expect(w.files('A')).toEqual(w.files('B')); expect(w.events('A').filter((e) => e.type === 'diverged')).toEqual([]); expect(w.events('B').filter((e) => e.type === 'diverged')).toEqual([]);
    expect((await B.project.status()).attention.map((a) => a.reason)).not.toContain('history-rebuilt');
  }, 300_000);
});

describe('waiting to join after a re-setup, postponed repair, holding place links', () => {
  it('a related peer tip also ends the wait: our later work is sent (not only an unrelated one)', async () => {
    const w = await mk(); seed(w); await settle(w);
    await w.devs.get('B')!.project.rejoinWithoutBase();
    expect((await w.devs.get('B')!.project.status()).attention.map((a) => a.reason)).toContain('history-rebuilt');
    w.write('A', 'x.txt', 'x\n'); await settle(w);
    w.write('B', 'y.txt', 'y\n'); await settle(w);
    expect(w.read('A', 'y.txt')).toBe('y\n');
    expect((await w.devs.get('B')!.project.status()).attention.map((a) => a.reason)).not.toContain('history-rebuilt');
  }, 300_000);

  it('the wait is raised again after a restart, and a peer that holds the project with nothing in it does not hold it up', async () => {
    const w = await mk(); w.write('B', 'only.txt', 'b\n');
    await w.devs.get('B')!.project.rejoinWithoutBase();
    await w.device('B', { tidyMinBytes: 0 });                                      // the app restarted
    await w.devs.get('B')!.project.pump();
    expect((await w.devs.get('B')!.project.status()).attention.map((a) => a.reason)).toContain('history-rebuilt');
    await settle(w);                                                               // A holds the project with nothing: B's history is sent
    expect(w.read('A', 'only.txt')).toBe('b\n');
  }, 300_000);

  // WHY skipped where a read-only folder can still be written (the super-user, Windows): the failure to copy cannot be made there
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('repair that cannot copy the borrowed history while the history is readable: nothing replaced, reported once however often it is tried; unreadable history still repairs', async () => {
    const w = await mk(); seed(w); await settle(w);
    const B = w.devs.get('B')!; const mr = path.join(hidden(w, 'B'), 'mesh-remote.git', 'objects');
    const headBefore = await B.project.head();
    fs.chmodSync(path.join(mr, 'pack'), 0o500); fs.chmodSync(mr, 0o500);           // no room to write the copy
    try {
      await B.project.repair(); await B.project.repair(); await B.project.repair();
      expect(reported.filter((r) => r.startsWith('repair-postponed')).length).toBe(1);   // (once, not on every try)
      // spaced tries: ten minutes apart each counts; the fifth is reported again; the history is never replaced while it still reads
      for (let i = 0; i < 5; i++) { (w as unknown as { tick: number }).tick += 400; await B.project.repair(); }
      expect(reported.filter((r) => r.startsWith('repair-postponed')).length).toBe(2);
      expect(await B.project.head()).toBe(headBefore);
      expect((await B.project.status()).attention.map((x) => x.reason)).toContain('repair-postponed');
      expect(await B.project.head()).toBe(headBefore);
      expect(fs.readdirSync(path.join(hidden(w, 'B'))).some((n) => n.startsWith('sync.git.broken'))).toBe(false);
      expect((await B.project.status()).attention.map((a) => a.reason)).toContain('repair-postponed');
      expect(reported.some((r) => r.startsWith('repair-postponed'))).toBe(true);
    } finally { fs.chmodSync(mr, 0o700); fs.chmodSync(path.join(mr, 'pack'), 0o700); }
  }, 300_000);

  it('the holding place sweep never follows a link', async () => {
    const root = fs.mkdtempSync(path.join(process.env.TMPDIR ?? '/tmp', 'sweep-')); const other = fs.mkdtempSync(path.join(process.env.TMPDIR ?? '/tmp', 'other-'));
    try {
      fs.mkdirSync(path.join(other, '2020-01-01')); fs.writeFileSync(path.join(other, '2020-01-01', 'precious'), 'x');
      fs.mkdirSync(path.join(root, '.youcoded')); fs.symlinkSync(other, path.join(root, '.youcoded', 'deleted'));
      const told: string[] = [];
      expect(await sweepHolding(root, new Date('2026-12-11T00:00:00Z'), (w) => told.push(w))).toBe(0);
      expect(fs.existsSync(path.join(other, '2020-01-01', 'precious'))).toBe(true); expect(told).toEqual(['holding-place-is-a-link']);
      fs.rmSync(path.join(root, '.youcoded'), { recursive: true }); fs.mkdirSync(path.join(root, 'real')); fs.writeFileSync(path.join(root, 'real', 'f'), 'x'); fs.symlinkSync(path.join(root, 'real'), path.join(root, '.youcoded'));
      expect(await sweepHolding(root, new Date('2026-12-11T00:00:00Z'), (w) => told.push(w))).toBe(0);   // the hidden folder itself is a link
      expect(told.length).toBe(2);
    } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); fs.rmSync(other, { recursive: true, force: true, maxRetries: 5 }); }
  });
});

// ---- disk use after a re-setup and for an old layout on the device that shares the project ----
import { randomBytes } from 'crypto';
import { CarrierGit } from '../../../src/main/mesh/files/git-run';
function usedBytes(dir: string): number { let n = 0; const walk = (d: string): void => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else n += fs.statSync(p).blocks * 512; } }; walk(dir); return n; }
const ratioOf = (w: FilesWorld, n: string): number => { const r = w.devs.get(n)!.root; return usedBytes(r) / (usedBytes(r) - usedBytes(path.join(r, '.youcoded'))); };
function bigFill(root: string): void { for (let i = 0; i < 3; i++) fs.writeFileSync(path.join(root, `big${i}.bin`), randomBytes(7_000_000)); for (let i = 0; i < 150; i++) { const d = path.join(root, 'src', `d${i % 10}`); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, `f${i}.txt`), `file ${i}\n`.repeat(200)); } }

describe('disk use', () => {
  it('after a re-setup both devices are back near one copy of the history', async () => {
    const w = await mk(); bigFill(w.devs.get('A')!.root); await settle(w);
    const r0 = Math.max(ratioOf(w, 'A'), ratioOf(w, 'B')); expect(r0).toBeLessThanOrEqual(2.3);
    fs.rmSync(path.join(hidden(w, 'B'), 'sync.git'), { recursive: true, force: true }); fs.rmSync(path.join(hidden(w, 'B'), 'mesh-remote.git'), { recursive: true, force: true });
    w.write('A', 'newA.txt', 'a\n');
    await w.device('B', { tidyMinBytes: 0 }); await w.devs.get('B')!.project.rejoinWithoutBase();
    await settle(w);
    for (const n of ['A', 'B']) { w.tick += 40; await w.devs.get(n)!.project.pump(); }
    await settle(w);
    expect(ratioOf(w, 'A'), 'A').toBeLessThanOrEqual(r0 + 0.1); expect(ratioOf(w, 'B'), 'B').toBeLessThanOrEqual(r0 + 0.1);
  }, 300_000);

  it('an old layout on the device that shares the project shrinks at the next round', async () => {
    const w = await mk(); bigFill(w.devs.get('A')!.root); await settle(w);
    const A = w.devs.get('A')!.root; const mr = new CarrierGit({ gitDir: path.join(A, '.youcoded', 'mesh-remote.git'), cwd: A });
    fs.rmSync(path.join(A, '.youcoded', 'mesh-remote.git', 'objects', 'info', 'alternates'), { force: true });
    await mr.run(['fetch', '--quiet', path.join(A, '.youcoded', 'sync.git'), '+refs/heads/main:refs/heads/main']); await mr.run(['repack', '-a', '-d', '-q']);
    const r0 = ratioOf(w, 'A'); expect(r0).toBeGreaterThan(2.5);
    await w.device('A', { tidyMinBytes: 0 }); w.tick += 40; await w.devs.get('A')!.project.pump();
    expect(ratioOf(w, 'A')).toBeLessThanOrEqual(2.3);
  }, 300_000);
});

describe('an older project in a bloated state returns to about two copies after one start-up tidy', () => {
  it('the history stored several times over (extra packs and loose copies): gathered; history and files intact', async () => {
    const w = await mk(); bigFill(w.devs.get('A')!.root); await settle(w);
    const A = w.devs.get('A')!.root; const sg = new CarrierGit({ gitDir: path.join(A, '.youcoded', 'sync.git'), cwd: A });
    const r0 = ratioOf(w, 'A'); expect(r0).toBeLessThanOrEqual(2.3);
    await sg.run(['repack', '-a', '-q']); await sg.run(['repack', '-a', '-q']);                          // two more full packs next to the first
    const head = await w.devs.get('A')!.project.head(); const filesBefore = w.files('A');
    expect(ratioOf(w, 'A')).toBeGreaterThan(2.8);
    await w.device('A', { tidyMinBytes: 0 }); await w.devs.get('A')!.project.tidyNow();                 // the app restarted: the first tidy of the session
    // WHY waited for: the gathering runs beside the project's queue now, not inside it
    await vi.waitFor(() => expect(ratioOf(w, 'A')).toBeLessThanOrEqual(r0 + 0.1), { timeout: 60_000, interval: 200 });
    expect(await w.devs.get('A')!.project.head()).toBe(head); expect(w.files('A')).toEqual(filesBefore);
    await sg.run(['fsck', '--no-dangling']);
    w.write('B', 'later.txt', 'x\n'); await settle(w); expect(w.read('A', 'later.txt')).toBe('x\n');
  }, 300_000);

  it('a prepared copy of the whole project kept for a device that already has the project is let go at the next look', async () => {
    const r = await jobRig(); r.world.write('A', 'a.txt', 'x\n');
    const a = r.world.devs.get('A')!; await a.project.pump(); const head = (await a.project.head())!;
    const out = a.project.outDir; fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, 'fetch-abc123.bundle'), Buffer.alloc(300_000, 1));
    fs.writeFileSync(path.join(out, 'fetch-kept.json'), JSON.stringify({ id: 'abc123', req: 'r1', tip: head, count: 1, total: 300_000, sha: '00'.repeat(32), sender: B_HEX, at: Date.now() }));
    const held = r.chats.get(CHAT) as never;
    await r.holder.sweepHeld([held]);                                                                     // B has not said it holds the project: the copy stays
    expect(fs.existsSync(path.join(out, 'fetch-abc123.bundle'))).toBe(true);
    await a.project.onTip(B_HEX, { project: 'p1', tip: head, count: 1, ack: false });                    // B reports the same head: it has the project
    await r.holder.sweepHeld([held]);
    expect(fs.existsSync(path.join(out, 'fetch-abc123.bundle'))).toBe(false); expect(fs.existsSync(path.join(out, 'fetch-kept.json'))).toBe(false);
  }, 60_000);

  it('cuts that no transfer uses and half-written cuts left by a kill are let go once they are old, and nothing recent or in use is touched', async () => {
    const r = await jobRig(); r.world.write('A', 'a.txt', 'x\n');
    const a = r.world.devs.get('A')!; await a.project.pump();
    const out = a.project.outDir; fs.mkdirSync(out, { recursive: true });
    const old = path.join(out, 'self-aaa111.bundle.lock'); const oldCut = path.join(out, `${B_HEX}-bbb222.bundle`); const fresh = path.join(out, 'self-ccc333.bundle.lock');
    for (const f of [old, oldCut, fresh]) fs.writeFileSync(f, Buffer.alloc(100_000, 2));
    const t = new Date(Date.now() - 20 * 60_000); fs.utimesSync(old, t, t); fs.utimesSync(oldCut, t, t);
    await r.holder.sweepHeld([r.chats.get(CHAT) as never]);
    expect(fs.existsSync(old)).toBe(false); expect(fs.existsSync(oldCut)).toBe(false);
    expect(fs.existsSync(fresh)).toBe(true);
  }, 60_000);
});
