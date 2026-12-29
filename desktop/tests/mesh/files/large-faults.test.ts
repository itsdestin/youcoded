import { spawn } from 'child_process';
// Ways a large file was lost, stuck or fetched for ever.
import { randomBytes } from 'crypto';
import fs from 'fs';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
vi.mock('../../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { jobRig, CHAT } from './fetch-rig';
import { FilesWorld, listFiles } from './world';

const LIMIT = 4000;
const world = async (names = ['A', 'B'], autoLarge = true): Promise<FilesWorld> => { const w = new FilesWorld(names, { autoLarge, extra: { largeFileBytes: LIMIT } }); await w.all(); w.write(names[0], 'seed.txt', 's\n'); await w.quiesce(); return w; };
const file = (w: FilesWorld, n: string, rel: string): string => path.join(w.devs.get(n)!.root, rel);
const has = (w: FilesWorld, n: string, rel: string, b: Buffer): boolean => { try { return fs.readFileSync(file(w, n, rel)).equals(b); } catch { return false; } };
const holds = (w: FilesWorld, n: string, b: Buffer): boolean => listFiles(w.devs.get(n)!.root).some((p) => has(w, n, p, b));
const big = (): Buffer => randomBytes(1_500_000);
const run = async (w: FilesWorld, rounds: number): Promise<void> => { for (let i = 0; i < rounds; i++) { await w.step(); for (let k = 0; k < 6; k++) { await w.deliver(); await new Promise((r) => setTimeout(r, 4)); } } };
const until = async (w: FilesWorld, done: () => boolean, rounds = 300): Promise<void> => { for (let i = 0; i < rounds && !done(); i++) await run(w, 1); expect(done()).toBe(true); };
const rows = (w: FilesWorld, n: string): string[] => w.devs.get(n)!.transport.large.rows('p1').map((r) => r.path);
const phone = (w: FilesWorld, n: string, auto = false): void => { (w.devs.get(n)!.transport.large as unknown as { o: { auto: boolean } }).o.auto = auto; };

describe('a large file', () => {
  it('edited on two devices while apart keeps both versions on both', async () => {
    const w = await world(); const v1 = big(), a = big(), b = big();
    fs.writeFileSync(file(w, 'A', 'v.mp4'), v1);
    await until(w, () => has(w, 'B', 'v.mp4', v1));
    w.offline.add('A'); w.offline.add('B');
    fs.writeFileSync(file(w, 'A', 'v.mp4'), a); fs.writeFileSync(file(w, 'B', 'v.mp4'), b);
    phone(w, 'A'); phone(w, 'B');   // nothing is fetched until asked, so the order is this test's
    await run(w, 6); w.offline.clear();
    for (const n of w.names) await w.devs.get(n)!.project.hello();
    await until(w, () => w.names.some((n) => rows(w, n).includes('v.mp4')), 100);
    await run(w, 10);
    // the version that takes the name is fetched first, over whatever stood there
    for (const n of w.names) await w.devs.get(n)!.transport.large.get('p1', 'v.mp4');
    await run(w, 30);
    for (const n of w.names) phone(w, n, true);
    for (const n of w.names) await w.devs.get(n)!.transport.large.refresh('p1');
    await until(w, () => ['A', 'B'].every((n) => holds(w, n, a) && holds(w, n, b)));
  }, 600_000);

  it('a device short on space still receives the other files', async () => {
    const w = await world(['A', 'B'], false);
    await w.device('B', { freeBytes: async () => 50_000_000 }); phone(w, 'B');
    const fd = fs.openSync(file(w, 'A', 'video.mp4'), 'w'); fs.ftruncateSync(fd, 80_000_000); fs.closeSync(fd);
    w.write('A', 'notes.txt', 'a tiny text file\n');
    await until(w, () => fs.existsSync(file(w, 'B', 'notes.txt')), 40);
    w.write('A', 'later.txt', 'later\n');
    await until(w, () => fs.existsSync(file(w, 'B', 'later.txt')), 40);
  }, 600_000);

  it('moved off a second drive is moved on the other device too', async () => {
    const w = await world(); const v = big();
    fs.mkdirSync(file(w, 'A', 'drive'));
    fs.writeFileSync(file(w, 'A', 'drive/m.mp4'), v);
    await until(w, () => has(w, 'B', 'drive/m.mp4', v));
    await run(w, 5);
    // B's "drive" is another disk: a rename across it is refused, as the real system does
    const real = fs.promises.rename.bind(fs.promises);
    const drive = file(w, 'B', 'drive') + path.sep;
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (String(from).startsWith(drive) !== String(to).startsWith(drive)) throw Object.assign(new Error('cross-device'), { code: 'EXDEV' });
      return real(from, to);
    });
    try {
      fs.renameSync(file(w, 'A', 'drive/m.mp4'), file(w, 'A', 'm.mp4'));
      const served = vi.spyOn(w.devs.get('A')!.project, 'largePiece');
      await until(w, () => has(w, 'B', 'm.mp4', v) && !fs.existsSync(file(w, 'B', 'drive/m.mp4')), 80);
      expect(served).not.toHaveBeenCalled();
      w.write('A', 'after.txt', 'x\n');
      await until(w, () => fs.existsSync(file(w, 'B', 'after.txt')), 40);
    } finally { spy.mockRestore(); }
  }, 600_000);

  it('a leftover copy beside a waiting file is removed', async () => {
    const w = await world(['A', 'B'], false); phone(w, 'B');
    fs.writeFileSync(file(w, 'A', 'v.mp4'), big()); await run(w, 10);
    const left = file(w, 'B', 'v.mp4.yc-large-123');
    fs.writeFileSync(left, 'half');
    await until(w, () => !fs.existsSync(left), 10);
  }, 600_000);

  it('that changes while it is first recorded can still be downloaded', async () => {
    const w = await world(); const v = big(), v2 = randomBytes(1_600_000);
    const large = (w.devs.get('A')!.project as unknown as { large: { fingerprintOf(rel: string, st: fs.Stats): Promise<string | null> } }).large;
    const real = large.fingerprintOf.bind(large); let hit = false;
    large.fingerprintOf = async (rel, st) => { if (!hit && rel === 'v.mp4') { hit = true; fs.writeFileSync(file(w, 'A', 'v.mp4'), v2); } return real(rel, st); };
    fs.writeFileSync(file(w, 'A', 'v.mp4'), v);
    await until(w, () => has(w, 'B', 'v.mp4', v2), 100);
  }, 600_000);

  it('rewritten with the same size and time is seen as changed: one "no", not the old file over and over', async () => {
    const w = await world(['A', 'B'], false); phone(w, 'B');
    const v1 = big(), v2 = big(); const t = new Date('2020-01-01');
    fs.writeFileSync(file(w, 'A', 'c.bin'), v1); fs.utimesSync(file(w, 'A', 'c.bin'), t, t); await run(w, 10);
    w.offline.add('A');   // A's next save has not reached B
    fs.writeFileSync(file(w, 'A', 'c.bin'), v2); fs.utimesSync(file(w, 'A', 'c.bin'), t, t);
    expect(await w.devs.get('A')!.project.largePiece((await w.devs.get('B')!.project.largeWanted())[0].sha, 0, 100)).toBeNull();
    w.offline.clear();
    await run(w, 2);
    phone(w, 'B', true); await w.devs.get('B')!.transport.large.get('p1', 'c.bin');
    await until(w, () => has(w, 'B', 'c.bin', v2), 100);
  }, 600_000);

  it('that arrives wrong waits longer before each new try', async () => {
    const w = await world(['A', 'B'], false); phone(w, 'B');
    fs.writeFileSync(file(w, 'A', 'v.mp4'), big()); await run(w, 10);
    const bad = vi.spyOn(w.devs.get('A')!.project, 'largePiece').mockImplementation(async (_sha, _off, len) => Buffer.alloc(Math.min(len, 1_500_000 - _off)));
    const b = w.devs.get('B')!.transport.large;
    (b as unknown as { o: { retryMs: number } }).o.retryMs = 200;
    await b.get('p1', 'v.mp4'); phone(w, 'B', true);
    const from = Date.now();
    while (Date.now() - from < 3000) await run(w, 1);
    // two pieces a try; 3 s holds at most the tries at 0, 0.4, 1.2 and 2.8 s
    expect(bad.mock.calls.length).toBeGreaterThan(0);
    expect(bad.mock.calls.length).toBeLessThanOrEqual(8);
  }, 600_000);

  it('the old version edited while a newer one is on its way syncs as a second copy, though the newer one never comes', async () => {
    const w = await world(['A', 'B', 'C']); const v1 = big(), v2 = big(), mine = big();
    fs.writeFileSync(file(w, 'A', 'v.mp4'), v1);
    await until(w, () => has(w, 'B', 'v.mp4', v1) && has(w, 'C', 'v.mp4', v1));
    phone(w, 'B'); phone(w, 'C');
    fs.writeFileSync(file(w, 'A', 'v.mp4'), v2); await run(w, 10);
    w.offline.add('A');
    expect(await w.devs.get('B')!.project.largeWanted()).toHaveLength(1);
    fs.writeFileSync(file(w, 'B', 'v.mp4'), mine);
    phone(w, 'C', true);
    await until(w, () => holds(w, 'C', mine), 100);
  }, 600_000);

  it('that no device has any more stays listed as missing, is not recorded as deleted, and arrives when a holder returns', async () => {
    const w = await world(['A', 'B', 'C'], false); phone(w, 'B'); phone(w, 'C');
    const v = big(); const b = () => w.devs.get('B')!;
    fs.writeFileSync(file(w, 'A', 'v.mp4'), v); await run(w, 10);
    w.links.set('B', new Set(['C']));   // A is removed: C only ever had the note
    await b().transport.large.get('p1', 'v.mp4'); phone(w, 'B', true);
    await until(w, () => b().transport.large.rows('p1')[0]?.state === 'cant-now', 60);
    expect(rows(w, 'B')).toEqual(['v.mp4']);
    w.write('B', 'own.txt', 'b\n'); await run(w, 10);
    expect(fs.existsSync(file(w, 'A', 'v.mp4'))).toBe(true);
    expect((await b().project.largeWanted()).map((x) => x.path)).toEqual(['v.mp4']);
    w.links.delete('B'); b().transport.large.retry();
    await until(w, () => has(w, 'B', 'v.mp4', v), 100);
  }, 600_000);

  it('stays listed when its holder could not send it just then and went off', async () => {
    const w = await world(['A', 'B'], false); phone(w, 'B'); const v = big();
    fs.writeFileSync(file(w, 'A', 'v.mp4'), v); await run(w, 30);
    const b = w.devs.get('B')!.transport.large;
    await b.refresh('p1');
    fs.appendFileSync(file(w, 'A', 'v.mp4'), 'x');   // being changed: A's history still names the old one
    const served = vi.spyOn(w.devs.get('A')!.project, 'largePiece');
    await b.get('p1', 'v.mp4');
    for (let k = 0; k < 60; k++) { await w.deliver(); w.tick++; await new Promise((r) => setTimeout(r, 10)); }
    await vi.waitFor(() => expect(served).toHaveBeenCalled());
    w.offline.add('A'); await b.idle(); await b.refresh('p1');
    expect(rows(w, 'B')).toEqual(['v.mp4']);
  }, 600_000);

  it('stays listed while a device that might have it is off', async () => {
    const w = await world(['A', 'B', 'C'], false); phone(w, 'B'); phone(w, 'C');
    fs.writeFileSync(file(w, 'A', 'v.mp4'), big()); await run(w, 10);
    w.offline.add('A');
    const b = w.devs.get('B')!.transport.large;
    await b.get('p1', 'v.mp4');
    for (let k = 0; k < 60; k++) { await w.deliver(); await new Promise((r) => setTimeout(r, 10)); }
    await b.idle();
    expect(rows(w, 'B')).toEqual(['v.mp4']);
  }, 600_000);

  it('moved onto a full second drive says so, keeps the rest syncing, and moves once there is room', async () => {
    const w = await world(); const v = big(); let free = 1000;
    const drive = (): string => file(w, 'B', 'drive');
    const inDrive = (p: unknown): boolean => String(p) === drive() || String(p).startsWith(drive() + path.sep);
    await w.device('B', { devOf: async (d) => (inDrive(d) ? 2 : 1), freeBytes: async (near) => (inDrive(near) ? free : 1e12) });
    fs.writeFileSync(file(w, 'A', 'm.mp4'), v); fs.mkdirSync(file(w, 'A', 'drive')); w.write('A', 'drive/k.txt', 'k\n');
    await until(w, () => has(w, 'B', 'm.mp4', v) && fs.existsSync(file(w, 'B', 'drive/k.txt')));
    const real = fs.promises.rename.bind(fs.promises); const copy = fs.promises.copyFile.bind(fs.promises);
    const spies = [
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => { if (inDrive(from) !== inDrive(to)) throw Object.assign(new Error('cross-device'), { code: 'EXDEV' }); return real(from, to); }),
      vi.spyOn(fs.promises, 'copyFile').mockImplementation(async (from, to, mode) => { if (inDrive(to) && free < v.length) throw Object.assign(new Error('full'), { code: 'ENOSPC' }); return copy(from, to, mode); }),
    ];
    try {
      fs.renameSync(file(w, 'A', 'm.mp4'), file(w, 'A', 'drive/m.mp4'));
      await run(w, 20);
      w.write('A', 'after.txt', 'x\n');
      await until(w, () => fs.existsSync(file(w, 'B', 'after.txt')), 40);
      expect(w.devs.get('B')!.transport.large.rows('p1')).toMatchObject([{ path: 'drive/m.mp4', state: 'no-room' }]);
      expect(has(w, 'B', 'm.mp4', v)).toBe(true);
      expect(has(w, 'A', 'drive/m.mp4', v)).toBe(true); expect(fs.existsSync(file(w, 'A', 'm.mp4'))).toBe(false);
      free = 1e12;
      const served = vi.spyOn(w.devs.get('A')!.project, 'largePiece');
      await until(w, () => has(w, 'B', 'drive/m.mp4', v) && !fs.existsSync(file(w, 'B', 'm.mp4')), 60);
      expect(served).not.toHaveBeenCalled();
    } finally { for (const s of spies) s.mockRestore(); }
  }, 600_000);

  it('saved under the new name while it is being copied between disks is kept too', async () => {
    const w = await world(); const v = big();
    fs.mkdirSync(file(w, 'A', 'drive'));
    fs.writeFileSync(file(w, 'A', 'drive/m.mp4'), v);
    await until(w, () => has(w, 'B', 'drive/m.mp4', v));
    await run(w, 5);
    const drive = file(w, 'B', 'drive') + path.sep; const mine = Buffer.from('saved just now\n');
    const real = fs.promises.rename.bind(fs.promises); const copy = fs.promises.copyFile.bind(fs.promises);
    const spies = [
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => { if (String(from).startsWith(drive) !== String(to).startsWith(drive)) throw Object.assign(new Error('cross-device'), { code: 'EXDEV' }); return real(from, to); }),
      vi.spyOn(fs.promises, 'copyFile').mockImplementation(async (from, to, mode) => { await copy(from, to, mode); if (String(from).startsWith(drive)) fs.writeFileSync(file(w, 'B', 'm.mp4'), mine); }),
    ];
    try {
      fs.renameSync(file(w, 'A', 'drive/m.mp4'), file(w, 'A', 'm.mp4'));
      await until(w, () => has(w, 'B', 'm.mp4', v), 80);
      expect(holds(w, 'B', mine)).toBe(true);
    } finally { for (const s of spies) s.mockRestore(); }
  }, 600_000);

  it('whose old version is being written is not renamed until it is quiet, and then once', async () => {
    const w = await world(); const v1 = big(), mine = big();
    fs.writeFileSync(file(w, 'A', 'v.mp4'), v1);
    await until(w, () => has(w, 'B', 'v.mp4', v1));
    phone(w, 'B');
    fs.writeFileSync(file(w, 'A', 'v.mp4'), big()); await run(w, 10);
    expect(await w.devs.get('B')!.project.largeWanted()).toHaveLength(1);
    let writing = true;
    w.devs.get('B')!.project.setUnsettled(async () => (writing ? ['v.mp4'] : []));
    for (let i = 0; i < 3; i++) { fs.writeFileSync(file(w, 'B', 'v.mp4'), i === 2 ? mine : big()); await run(w, 4); }
    expect(listFiles(w.devs.get('B')!.root).sort()).toEqual(['seed.txt', 'v.mp4']);
    writing = false; await run(w, 10);
    const names = listFiles(w.devs.get('B')!.root).filter((n) => n !== 'seed.txt');
    expect(names).toHaveLength(1); expect(holds(w, 'B', mine)).toBe(true);
  }, 600_000);

  // A large file held back as still being written must be a large one when it settles, whether it settles between two saves or while one is adding
  it.each([['between two saves', 2], ['while it is being saved', 1]])('that settles %s is sent as a large one, never whole inside the history', async (_when, asks) => {
    const w = await world(['A', 'B'], false);
    let asked = 0;
    w.devs.get('A')!.project.setUnsettled(async () => (asked++ < asks ? ['v.mp4'] : []));
    fs.writeFileSync(file(w, 'A', 'v.mp4'), big());
    // (the save that left it out says something is held, which is what brings the watcher back for it)
    expect((await (w.devs.get('A')!.project as unknown as { snapshot(): Promise<{ held?: number }> }).snapshot()).held).toBe(1);
    await run(w, 10);
    expect(await w.devs.get('B')!.project.largeWanted()).toHaveLength(1);
    expect(fs.existsSync(file(w, 'B', 'v.mp4'))).toBe(false);
  }, 600_000);

  it('that another program holds part of is listed, tried again after growing pauses, and holds nothing else up', async () => {
    const w = await world(['A', 'B'], false);
    const a = w.devs.get('A')!.project as unknown as { large: { fingerprintOf(rel: string, st: unknown): Promise<string | null> }; snapshot(): Promise<{ held?: number }>; state: { leftOut?: { path: string; why: string }[] } };
    const real = a.large.fingerprintOf.bind(a.large); let reads = 0, locked = true;
    vi.spyOn(a.large, 'fingerprintOf').mockImplementation(async (rel, st) => { if (locked && rel === 'v.mp4') { reads++; throw Object.assign(new Error('EBUSY: resource busy or locked, read'), { code: 'EBUSY' }); } return real(rel, st); });
    fs.writeFileSync(file(w, 'A', 'v.mp4'), big()); w.write('A', 'small.txt', 'x\n');
    expect((await a.snapshot()).held).toBe(0);
    await run(w, 10);
    expect(reads).toBe(1);
    expect(w.read('B', 'small.txt')).toBe('x\n');
    expect(a.state.leftOut).toContainEqual({ path: 'v.mp4', why: 'unreadable' });
    const now = Date.now(); const clock = vi.spyOn(Date, 'now');
    clock.mockReturnValue(now + 90_000); await run(w, 4); expect(reads).toBe(2);
    clock.mockReturnValue(now + 90_000 + 90_000); await run(w, 4); expect(reads).toBe(2);   // the second pause is longer than the first
    locked = false; clock.mockReturnValue(now + 90_000 + 130_000); await run(w, 10);
    expect(await w.devs.get('B')!.project.largeWanted()).toHaveLength(1);
    expect(a.state.leftOut).not.toContainEqual({ path: 'v.mp4', why: 'unreadable' });
  }, 600_000);

  // Real Windows locks (held by another process): the whole file, and only a part in the middle
  for (const [how, script] of [['whole', "$f=[IO.File]::Open($env:YC_FILE,'Open','ReadWrite','None')"], ['part', "$f=[IO.File]::Open($env:YC_FILE,'Open','ReadWrite','ReadWrite'); $f.Lock(1048576,4096)"]] as const) {
    it.runIf(process.platform === 'win32')(`locked ${how} by another program on Windows does not stop the rest, is listed, and goes once let go`, async () => {
      const w = await world(['A', 'B'], false);
      const a = w.devs.get('A')!.project as unknown as { large: { shut: Map<string, unknown> }; snapshot(): Promise<{ held?: number }>; state: { leftOut?: { path: string; why: string }[] } };
      fs.writeFileSync(file(w, 'A', 'v.mp4'), Buffer.alloc(3_000_000, 7));
      const holder = spawn('powershell', ['-NoProfile', '-Command', `${script}; Write-Output held; Start-Sleep 600`], { env: { ...process.env, YC_FILE: file(w, 'A', 'v.mp4') } });
      try {
        await new Promise<void>((resolve, reject) => { holder.stdout.on('data', () => resolve()); holder.on('exit', () => reject(new Error('the lock was not taken'))); });
        w.write('A', 'small.txt', 'x\n');
        expect((await a.snapshot()).held).toBe(0);
        await run(w, 10);
        expect(w.read('B', 'small.txt')).toBe('x\n');
        expect(a.state.leftOut).toContainEqual({ path: 'v.mp4', why: 'unreadable' });
      } finally { const gone = new Promise<void>((r) => holder.on('exit', () => r())); holder.kill(); await gone; }
      a.large.shut.clear(); await run(w, 10);
      expect(await w.devs.get('B')!.project.largeWanted()).toHaveLength(1);
    }, 600_000);
  }

  it('whose only holder was removed stays listed as missing', async () => {
    const w = await world(['A', 'B'], false); phone(w, 'B');
    fs.writeFileSync(file(w, 'A', 'v.mp4'), big()); await run(w, 10);
    w.links.set('B', new Set());
    await w.devs.get('B')!.transport.large.get('p1', 'v.mp4');
    await w.devs.get('B')!.transport.large.idle();
    expect(rows(w, 'B')).toEqual(['v.mp4']);
    expect(await w.devs.get('B')!.project.largeWanted()).toHaveLength(1);
  }, 600_000);

  it('a second copy of one that is already here needs room before it is made', async () => {
    const w = await world(); const v = big();
    fs.writeFileSync(file(w, 'A', 'v.mp4'), v);
    await until(w, () => has(w, 'B', 'v.mp4', v));
    const b = w.devs.get('B')!.transport.large;
    (b as unknown as { o: { freeBytes: () => Promise<number> } }).o.freeBytes = async () => 0;
    const copy = vi.spyOn(w.devs.get('B')!.project, 'largeCopyHere');
    fs.copyFileSync(file(w, 'A', 'v.mp4'), file(w, 'A', 'twin.mp4'));
    await until(w, () => b.rows('p1')[0]?.state === 'no-room', 60);
    expect(copy).not.toHaveBeenCalled();
  }, 600_000);

  it('is in the size shown before copying a project on a computer, not on a phone', async () => {
    for (const autoLarge of [true, false]) {
      const r = await jobRig({ extraA: { largeFileBytes: 4000 } }, {}, { autoLarge });
      fs.writeFileSync(path.join(r.folderA, 'v.mp4'), randomBytes(50_000_000));
      r.free.n = 20_000_000;   // room for the copy, not for the video that follows it
      const info = await r.fetcher.facts(CHAT);
      expect(info).toMatchObject({ ok: true, facts: { enough: true } });
      const need = (info as { facts: { needBytes: number } }).facts.needBytes;
      if (autoLarge) expect(need).toBeGreaterThan(50_000_000); else expect(need).toBeLessThan(1_000_000);
    }
  }, 600_000);

  /** B's folder `drive` is another disk that answers as told: `free` bytes, and `refuse` (an error code) for every file copied to it. */
  const secondDrive = async (w: FilesWorld) => {
    const d = { free: 1e12, refuse: null as string | null, copies: 0, clock: 0, restore: () => undefined as void };
    const inDrive = (p: unknown): boolean => { const dir = file(w, 'B', 'drive'); return String(p) === dir || String(p).startsWith(dir + path.sep); };
    await w.device('B', { now: () => w.tick * 10 + d.clock, devOf: async (x) => (inDrive(x) ? 2 : 1), freeBytes: async (near) => (inDrive(near) ? d.free : 1e12) });
    const real = fs.promises.rename.bind(fs.promises); const copy = fs.promises.copyFile.bind(fs.promises);
    const spies = [
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => { if (inDrive(from) !== inDrive(to)) throw Object.assign(new Error('cross-device'), { code: 'EXDEV' }); return real(from, to); }),
      vi.spyOn(fs.promises, 'copyFile').mockImplementation(async (from, to, mode) => { if (inDrive(to)) { d.copies++; if (d.refuse) throw Object.assign(new Error(d.refuse), { code: d.refuse }); } return copy(from, to, mode); }),
    ];
    d.restore = () => { for (const x of spies) x.mockRestore(); };
    return d;
  };
  const state = (w: FilesWorld): unknown => w.devs.get('B')!.transport.large.rows('p1').map((r) => [r.path, r.state]);

  for (const code of ['EFBIG', 'EROFS', 'EDQUOT', 'EIO', 'ENOSPC']) {
    it(`moved to a second drive that answers ${code} stays where it was, says it waits, and stops nothing else`, async () => {
      const w = await world(); const v = big(); const d = await secondDrive(w);
      try {
        fs.writeFileSync(file(w, 'A', 'm.mp4'), v); fs.mkdirSync(file(w, 'A', 'drive')); w.write('A', 'drive/k.txt', 'k\n');
        await until(w, () => has(w, 'B', 'm.mp4', v) && fs.existsSync(file(w, 'B', 'drive/k.txt')));
        d.refuse = code;
        fs.renameSync(file(w, 'A', 'm.mp4'), file(w, 'A', 'drive/m.mp4'));
        await run(w, 8);
        w.write('A', 'after.txt', 'x\n');
        await until(w, () => fs.existsSync(file(w, 'B', 'after.txt')), 40);
        expect(state(w)).toEqual([['drive/m.mp4', 'cant-now']]);
        expect(has(w, 'B', 'm.mp4', v)).toBe(true);
        const tried = d.copies; await run(w, 8);
        expect(d.copies).toBe(tried);   // not copied again each round
        d.refuse = null; d.clock += 4_000_000;
        await until(w, () => has(w, 'B', 'drive/m.mp4', v) && !fs.existsSync(file(w, 'B', 'm.mp4')), 60);
        expect(fs.existsSync(file(w, 'A', 'm.mp4'))).toBe(false);
      } finally { d.restore(); }
    }, 600_000);
  }

  it('that a second drive refuses on arrival waits, is not copied again until something changes, and is tried at once when asked for', async () => {
    const w = await world(); const v = big(); const d = await secondDrive(w);
    try {
      fs.mkdirSync(file(w, 'A', 'drive')); w.write('A', 'drive/k.txt', 'k\n');
      await until(w, () => fs.existsSync(file(w, 'B', 'drive/k.txt')));
      d.refuse = 'EFBIG'; d.copies = 0;   // (the small file was copied there too)
      fs.writeFileSync(file(w, 'A', 'drive/new.mp4'), v);
      await until(w, () => d.copies > 0, 60);
      await run(w, 5);
      w.write('A', 'after.txt', 'x\n');
      await until(w, () => fs.existsSync(file(w, 'B', 'after.txt')), 40);
      const b = w.devs.get('B')!.transport.large;
      await b.idle();
      expect(state(w)).toEqual([['drive/new.mp4', 'cant-now']]);
      await b.idle();
      const tried = d.copies; b.retry(); await run(w, 5); await b.idle();
      expect(d.copies).toBe(tried);
      d.free += 500_000_000; b.retry(); await run(w, 5); await b.idle();
      expect(d.copies).toBe(tried + 1);
      d.refuse = null; await b.get('p1', 'drive/new.mp4');
      await until(w, () => has(w, 'B', 'drive/new.mp4', v), 40);
    } finally { d.restore(); }
  }, 600_000);

  it('moved to a full drive while a new file takes its old name keeps both, without fetching it again', async () => {
    const w = await world(); const v = big(), next = big(); const d = await secondDrive(w);
    try {
      fs.writeFileSync(file(w, 'A', 'm.mp4'), v); fs.mkdirSync(file(w, 'A', 'drive')); w.write('A', 'drive/k.txt', 'k\n');
      await until(w, () => has(w, 'B', 'm.mp4', v) && fs.existsSync(file(w, 'B', 'drive/k.txt')));
      d.free = 1000;
      w.offline.add('A');
      fs.renameSync(file(w, 'A', 'm.mp4'), file(w, 'A', 'drive/m.mp4')); fs.writeFileSync(file(w, 'A', 'm.mp4'), next);
      await run(w, 4); w.offline.clear(); await w.devs.get('A')!.project.hello();
      await run(w, 10); w.devs.get('B')!.transport.large.retry();   // (as when a device comes on)
      await until(w, () => has(w, 'B', 'm.mp4', next), 60);
      const served = vi.spyOn(w.devs.get('A')!.project, 'largePiece');
      d.free = 1e12; d.clock += 4_000_000; w.devs.get('B')!.transport.large.retry();
      await until(w, () => has(w, 'B', 'drive/m.mp4', v), 60);
      expect(served).not.toHaveBeenCalled();
      expect(has(w, 'B', 'm.mp4', next)).toBe(true);
    } finally { d.restore(); }
  }, 600_000);

  it('wanted on both disks is put where it fits', async () => {
    const w = await world(); const v = big(); const d = await secondDrive(w);
    try {
      fs.mkdirSync(file(w, 'A', 'drive')); w.write('A', 'drive/k.txt', 'k\n');
      await until(w, () => fs.existsSync(file(w, 'B', 'drive/k.txt')));
      d.free = 1000;
      fs.writeFileSync(file(w, 'A', 'x.mp4'), v); fs.writeFileSync(file(w, 'A', 'drive/x.mp4'), v);
      await until(w, () => has(w, 'B', 'x.mp4', v), 60);
      await run(w, 4);
      expect(state(w)).toEqual([['drive/x.mp4', 'no-room']]);
    } finally { d.restore(); }
  }, 600_000);
});
