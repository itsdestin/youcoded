// A synced file that grows past the per-file limit (fourth live run, E1): the device that changed it records the file as LEAVING sync; every other device removes its (now stale, smaller) copy
// unless it edited it there; both say so once, by name; no "folder differs" alarm; the file syncs again the day it is under the limit. Limit here: 1 MB.
import fs from 'fs';
import path from 'path';
import { randomBytes } from 'crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
const reported: string[] = [];
vi.mock('../../../src/main/report-failure', () => ({ reportFailure: (r: { what: string; cause?: unknown }) => { reported.push(r.what + (r.cause instanceof Error ? ` | ${r.cause.message}` : '')); } }));
import { FilesWorld } from './world';
beforeEach(() => { reported.length = 0; });

const LIMIT = 1_000_000;
const mk = async (): Promise<FilesWorld> => { const w = new FilesWorld(['A', 'B'], { maxFileBytes: LIMIT }); await w.all(); return w; };
const settle = async (w: FilesWorld): Promise<void> => { expect(await w.quiesce({ cap: 400 })).not.toBeNull(); };
const put = (w: FilesWorld, n: string, rel: string, b: Buffer): void => fs.writeFileSync(path.join(w.devs.get(n)!.root, rel), b);
const get = (w: FilesWorld, n: string, rel: string): Buffer | null => { try { return fs.readFileSync(path.join(w.devs.get(n)!.root, rel)); } catch { return null; } };
const named = (): string[] => reported.filter((x) => x.includes('file-over-limit:f.bin'));
const noAlarm = (w: FilesWorld): void => { for (const n of ['A', 'B']) expect(w.events(n).filter((e) => e.type === 'folder-mismatch')).toEqual([]); };

describe.each([['A', 'B'], ['B', 'A']])('%s grows a synced file past the limit; %s must not keep the stale version', (grower, other) => {
  it('the other device removes its copy, the grower keeps the file, both say so once, no alarm; shrinking brings it back', async () => {
    const w = await mk();
    const small = randomBytes(500_000); put(w, grower, 'f.bin', small); put(w, grower, 'keep.txt', Buffer.from('k')); await settle(w);
    expect(get(w, other, 'f.bin')!.equals(small)).toBe(true);
    const big = randomBytes(1_500_000); put(w, grower, 'f.bin', big);
    await settle(w);
    expect(get(w, grower, 'f.bin')!.equals(big)).toBe(true);               // stays on the device that has it
    expect(get(w, other, 'f.bin')).toBeNull();                              // never a stale smaller version presented as current
    expect(get(w, other, 'keep.txt')!.toString()).toBe('k');
    expect(named().length).toBe(2); expect(named().every((x) => x.includes(' 1500000'))).toBe(true);   // each device, once, with the size
    for (const n of [grower, other]) expect((await (w.devs.get(n)!.project.status())).attention).toMatchObject([{ reason: 'file-over-limit', path: 'f.bin' }]);   // the reading a screen can use later
    noAlarm(w);
    const small2 = randomBytes(400_000); put(w, grower, 'f.bin', small2);   // under the limit again
    await settle(w);
    expect(get(w, other, 'f.bin')!.equals(small2)).toBe(true);
    noAlarm(w);
    for (const n of [grower, other]) expect((await (w.devs.get(n)!.project.status())).attention).toEqual([]);   // both entries clear on their own, including the one the OTHER device reported
  }, 180_000);

  it('the other device had edited it: its version is kept (an edit beats a removal), and nothing of it is lost', async () => {
    const w = await mk();
    put(w, grower, 'f.bin', randomBytes(500_000)); put(w, grower, 'keep.txt', Buffer.from('k')); await settle(w);
    w.offline.add(grower); w.offline.add(other);
    const edit = randomBytes(450_000); put(w, other, 'f.bin', edit);
    const big = randomBytes(1_500_000); put(w, grower, 'f.bin', big);
    for (let i = 0; i < 4; i++) await w.step();
    w.offline.clear(); await w.devs.get(grower)!.project.hello(); await w.devs.get(other)!.project.hello();
    await settle(w);
    expect(get(w, other, 'f.bin')!.equals(edit)).toBe(true);
    // the edit takes the name on both devices; the big file is not lost: an import never overwrites a local file, so it is kept beside it under a copy name, on the device that has it only
    expect(get(w, grower, 'f.bin')!.equals(edit)).toBe(true);
    const kept = w.files(grower).filter((f) => f !== 'f.bin' && f !== 'keep.txt');
    expect(kept.map((f) => get(w, grower, f)!.equals(big))).toEqual([true]);
    expect(w.files(other).filter((f) => f !== 'f.bin' && f !== 'keep.txt')).toEqual([]);
    noAlarm(w);
  }, 180_000);

  it('renamed AND grown past the limit: the old name leaves the other device too (no stale copy), the new name never goes there, the grower keeps it', async () => {
    const w = await mk();
    const small = randomBytes(500_000); put(w, grower, 'f.bin', small); put(w, grower, 'keep.txt', Buffer.from('k')); await settle(w);
    expect(get(w, other, 'f.bin')!.equals(small)).toBe(true);
    fs.renameSync(path.join(w.devs.get(grower)!.root, 'f.bin'), path.join(w.devs.get(grower)!.root, 'g.bin'));
    const big = randomBytes(1_500_000); put(w, grower, 'g.bin', big);
    await settle(w);
    expect(get(w, other, 'f.bin')).toBeNull(); expect(get(w, other, 'g.bin')).toBeNull();
    expect(get(w, grower, 'g.bin')!.equals(big)).toBe(true);
    noAlarm(w);
  }, 180_000);

  it('grown past the limit before the other device ever got it: it is never sent; and a restart in between changes nothing', async () => {
    const w = await mk();
    w.offline.add(other);
    put(w, grower, 'f.bin', randomBytes(500_000)); put(w, grower, 'keep.txt', Buffer.from('k'));
    await w.step({ only: [grower] }); await w.step({ only: [grower] });      // committed small, not sent
    const big = randomBytes(1_500_000); put(w, grower, 'f.bin', big);
    await w.device(grower);                                                 // the app restarts between the growth and the next round
    w.offline.clear(); await w.devs.get(other)!.project.hello();
    await settle(w);
    expect(get(w, other, 'f.bin')).toBeNull();
    expect(get(w, other, 'keep.txt')!.toString()).toBe('k');
    expect(get(w, grower, 'f.bin')!.equals(big)).toBe(true);
    noAlarm(w);
  }, 180_000);
});

describe('both devices grow the same file past the limit', () => {
  it('each keeps its own big file, the file is out of both histories, and both report it', async () => {
    const w = await mk();
    put(w, 'A', 'f.bin', randomBytes(500_000)); put(w, 'A', 'keep.txt', Buffer.from('k')); await settle(w);
    w.offline.add('A'); w.offline.add('B');
    const bigA = randomBytes(1_400_000); const bigB = randomBytes(1_600_000);
    put(w, 'A', 'f.bin', bigA); put(w, 'B', 'f.bin', bigB);
    for (let i = 0; i < 4; i++) await w.step();
    w.offline.clear(); await w.devs.get('A')!.project.hello(); await w.devs.get('B')!.project.hello();
    await settle(w);
    expect(get(w, 'A', 'f.bin')!.equals(bigA)).toBe(true); expect(get(w, 'B', 'f.bin')!.equals(bigB)).toBe(true);
    expect(get(w, 'A', 'keep.txt')!.toString()).toBe('k'); expect(get(w, 'B', 'keep.txt')!.toString()).toBe('k');
    expect(named().length).toBe(2);                                          // both said so, once each
    noAlarm(w);
  }, 180_000);
});
