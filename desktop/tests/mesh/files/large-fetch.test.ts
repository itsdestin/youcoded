// Fetching large files (files/large-fetch.ts). The limit is tiny here; pieces are 768 KiB, so "large" files are a few of them.
import { randomBytes } from 'crypto';
import fs from 'fs';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
vi.mock('../../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { FilesWorld, listFiles } from './world';
import { offHolder } from '../../../src/main/mesh/files/off-holder';

const world = async (names = ['A', 'B'], autoLarge = true): Promise<FilesWorld> => { const w = new FilesWorld(names, { autoLarge, extra: { largeFileBytes: 4000 } }); await w.all(); w.write(names[0], 'seed.txt', 's\n'); await w.quiesce(); return w; };
const file = (w: FilesWorld, n: string, rel: string): string => path.join(w.devs.get(n)!.root, rel);
const has = (w: FilesWorld, n: string, rel: string, b: Buffer): boolean => { try { return fs.readFileSync(file(w, n, rel)).equals(b); } catch { return false; } };
const big = (): Buffer => randomBytes(2_000_000);
/** Rounds and frame delivery until `done`, so a download (which runs on its own) can get its pieces. */
const until = async (w: FilesWorld, done: () => boolean, rounds = 600): Promise<void> => {
  let left = rounds;
  await vi.waitFor(async () => {
    if (!done() && left-- > 0) { await w.step(); for (let k = 0; k < 5; k++) await w.deliver(); }
    expect(done()).toBe(true);
  }, { timeout: 600_000, interval: 5 });
};
const sync = async (w: FilesWorld): Promise<void> => { for (let i = 0; i < 3; i++) await w.quiesce(); };

describe('fetching a large file', () => {
  it('arrives by itself on a computer; a rename moves it without sending it again; a second copy is not sent either', async () => {
    const w = await world(); const v = big();
    fs.writeFileSync(file(w, 'A', 'v.mp4'), v);
    await until(w, () => has(w, 'B', 'v.mp4', v));
    await sync(w);
    expect((w.devs.get('B')!.transport.large.rows('p1'))).toEqual([]);
    const sent = vi.spyOn(w.devs.get('A')!.project, 'largePiece');
    fs.mkdirSync(file(w, 'A', 'folder')); fs.renameSync(file(w, 'A', 'v.mp4'), file(w, 'A', 'folder/v.mp4'));
    await until(w, () => has(w, 'B', 'folder/v.mp4', v) && !fs.existsSync(file(w, 'B', 'v.mp4')));
    fs.copyFileSync(file(w, 'A', 'folder/v.mp4'), file(w, 'A', 'twin.mp4'));
    await until(w, () => has(w, 'B', 'twin.mp4', v));
    expect(sent).not.toHaveBeenCalled();
    expect(listFiles(w.devs.get('B')!.root).sort()).toEqual(['folder/v.mp4', 'seed.txt', 'twin.mp4']);
  }, 900_000);

  it('on a phone it is only listed, with its size, until it is asked for', async () => {
    const w = await world(); const v = big();
    (w.devs.get('B')!.transport.large as unknown as { o: { auto: boolean } }).o.auto = false;
    fs.writeFileSync(file(w, 'A', 'v.mp4'), v); await sync(w);
    await w.devs.get('B')!.transport.large.refresh('p1');
    expect(w.devs.get('B')!.transport.large.rows('p1')).toEqual([{ path: 'v.mp4', size: v.length, state: 'not-here', done: 0, hasOld: false }]);
    expect(fs.existsSync(file(w, 'B', 'v.mp4'))).toBe(false);
    // the device that saved it is who a waiting row can name
    expect(await w.devs.get('B')!.project.addedBy('v.mp4')).toBe('A');
    expect(await w.devs.get('B')!.transport.large.get('p1', 'v.mp4')).toBe(true);
    await until(w, () => has(w, 'B', 'v.mp4', v));
  }, 900_000);

  it('stopped half way (the app restarts, the other device goes off) it continues where it was', async () => {
    const w = await world(); const v = randomBytes(12_000_000);
    fs.writeFileSync(file(w, 'A', 'v.mp4'), v);
    const part = (): number => { const dir = path.join(w.devs.get('B')!.root, '.youcoded', 'mesh-files', 'large'); try { return Math.max(0, ...fs.readdirSync(dir).map((f) => fs.statSync(path.join(dir, f)).size)); } catch { return 0; } };
    await until(w, () => part() > 3_000_000);
    w.devs.get('B')!.transport.large.stop(); w.offline.add('A');
    await w.device('B'); await w.quiesce();
    // read after the restart: a piece that was being written when the fetch was stopped may still land
    const had = part(); expect(had).toBeLessThan(v.length);
    await w.devs.get('B')!.transport.large.refresh('p1');
    expect(w.devs.get('B')!.transport.large.rows('p1')).toMatchObject([{ path: 'v.mp4', done: had }]);
    expect(fs.existsSync(file(w, 'B', 'v.mp4'))).toBe(false);
    const asked = vi.spyOn(w.devs.get('A')!.project, 'largePiece');
    w.offline.clear(); w.devs.get('B')!.transport.large.retry();
    await until(w, () => has(w, 'B', 'v.mp4', v));
    expect(Math.min(...asked.mock.calls.map((c) => c[1]))).toBeGreaterThanOrEqual(had - 786_432);
    await sync(w);
    expect(w.files('A')).toEqual(w.files('B'));
  }, 900_000);

  it('a file changed while it is being sent starts over and ends right; a changed one keeps the old version in the trash', async () => {
    const w = await world(); const first = randomBytes(6_000_000); const second = randomBytes(6_000_000);
    fs.writeFileSync(file(w, 'A', 'v.mp4'), first);
    const real = w.devs.get('A')!.project.largePiece.bind(w.devs.get('A')!.project);
    let changed = false;
    w.devs.get('A')!.project.largePiece = async (sha, at, len) => { if (at > 1_000_000 && !changed) { changed = true; fs.writeFileSync(file(w, 'A', 'v.mp4'), second); } return real(sha, at, len); };
    await until(w, () => has(w, 'B', 'v.mp4', second));
    expect(changed).toBe(true);
    const third = big(); fs.writeFileSync(file(w, 'A', 'v.mp4'), third);
    await until(w, () => has(w, 'B', 'v.mp4', third));
    expect(listFiles(path.join(w.devs.get('B')!.root, '.youcoded', 'deleted')).length + (w.events('B').some((e) => e.type === 'merged') ? 1 : 0)).toBeGreaterThan(0);
  }, 900_000);

  it('gives nothing for a fingerprint the history does not name', async () => {
    const w = await world(); w.write('A', 'private.txt', 'p'.repeat(100)); await sync(w);
    expect(await w.devs.get('A')!.project.largePiece('0'.repeat(64), 0, 100)).toBeNull();
    const { createHash } = await import('crypto');
    expect(await w.devs.get('A')!.project.largePiece(createHash('sha256').update('p'.repeat(100)).digest('hex'), 0, 100)).toBeNull();
  }, 600_000);
});

describe('files that are not here, as the person handles them', () => {
  const phone = (): Promise<FilesWorld> => world(['A', 'B'], false);   // neither fetches by itself; A is where the files are made
  const rows = async (w: FilesWorld): Promise<string[]> => { const t = w.devs.get('B')!.transport.large; await t.refresh('p1'); return t.rows('p1').map((r) => `${r.path} ${r.state}`); };

  it('a folder renamed on the phone takes the files it does not have yet along; nothing is deleted or sent again', async () => {
    const w = await phone(); const v = big();
    w.write('A', 'docs/a.txt', 'small\n'); w.write('A', 'docs/in/b.txt', 'two\n'); fs.writeFileSync(file(w, 'A', 'docs/v.mp4'), v);
    await sync(w);
    expect(await rows(w)).toEqual(['docs/v.mp4 not-here']);
    const sent = vi.spyOn(w.devs.get('B')!.project, 'largePiece');
    fs.renameSync(file(w, 'B', 'docs'), file(w, 'B', 'papers'));
    await sync(w);
    expect(listFiles(w.devs.get('A')!.root).sort()).toEqual(['papers/a.txt', 'papers/in/b.txt', 'papers/v.mp4', 'seed.txt']);
    expect(has(w, 'A', 'papers/v.mp4', v)).toBe(true);
    expect(await rows(w)).toEqual(['papers/v.mp4 not-here']);
    expect(sent).not.toHaveBeenCalled();
  }, 900_000);

  for (const at of ['large:follow-waiting', 'large:follow-added', 'large:follow-removed']) {
    it(`a stop at ${at} while following a renamed folder loses nothing`, async () => {
      const w = await phone(); const v = big();
      w.write('A', 'docs/a.txt', 'small\n'); fs.writeFileSync(file(w, 'A', 'docs/v.mp4'), v);
      await sync(w);
      let stopped = false;
      await w.device('B', { crash: (p) => { if (p === at && !stopped) { stopped = true; throw new Error('stopped here'); } } });
      await sync(w);
      fs.renameSync(file(w, 'B', 'docs'), file(w, 'B', 'papers'));
      await w.devs.get('B')!.project.pump().catch(() => undefined);
      expect(stopped).toBe(true);
      await w.device('B'); await sync(w);
      expect(listFiles(w.devs.get('A')!.root).sort()).toEqual(['papers/a.txt', 'papers/v.mp4', 'seed.txt']);
      expect(has(w, 'A', 'papers/v.mp4', v)).toBe(true);
    }, 900_000);
  }

  it('a folder whose files went to different places leaves the missing file where it was', async () => {
    const w = await phone(); const v = big();
    w.write('A', 'docs/a.txt', 'small\n'); w.write('A', 'docs/b.txt', 'two\n'); fs.writeFileSync(file(w, 'A', 'docs/v.mp4'), v);
    await sync(w);
    fs.mkdirSync(file(w, 'B', 'x')); fs.mkdirSync(file(w, 'B', 'y'));
    fs.renameSync(file(w, 'B', 'docs/a.txt'), file(w, 'B', 'x/a.txt')); fs.renameSync(file(w, 'B', 'docs/b.txt'), file(w, 'B', 'y/b.txt')); fs.rmdirSync(file(w, 'B', 'docs'));
    await sync(w);
    expect(await rows(w)).toEqual(['docs/v.mp4 not-here']);
    expect(has(w, 'A', 'docs/v.mp4', v)).toBe(true);
  }, 900_000);

  it('stop means stop: nothing starts again by itself, and asking again goes on from there', async () => {
    const w = await world(); const v = randomBytes(12_000_000);
    const t = w.devs.get('B')!.transport.large;
    fs.writeFileSync(file(w, 'A', 'v.mp4'), v);
    await until(w, () => (t.rows('p1')[0]?.done ?? 0) > 2_000_000);
    expect(await t.stopOne('p1', 'v.mp4')).toBe(true);
    for (let i = 0; i < 40; i++) { await w.step(); await w.deliver(); }
    t.retry(); await t.idle();
    expect(t.rows('p1')[0]).toMatchObject({ state: 'not-here' });
    expect(fs.existsSync(file(w, 'B', 'v.mp4'))).toBe(false);
    await t.get('p1', 'v.mp4');
    await until(w, () => has(w, 'B', 'v.mp4', v));
  }, 900_000);
});

it('a stop just after the fetched file took its name: it counts as arrived, is not fetched again and is never a deletion', async () => {
  const w = await world(['A', 'B'], false); const v = big();
  fs.writeFileSync(file(w, 'A', 'v.mp4'), v); await sync(w);
  let stopped = false;
  await w.device('B', { crash: (p) => { if (p === 'large:after-place' && !stopped) { stopped = true; throw new Error('stopped here'); } } });
  await sync(w);
  await w.devs.get('B')!.transport.large.get('p1', 'v.mp4');
  await until(w, () => stopped);
  w.devs.get('B')!.transport.large.stop();
  await w.device('B'); await sync(w);
  expect(has(w, 'B', 'v.mp4', v)).toBe(true); expect(has(w, 'A', 'v.mp4', v)).toBe(true);
  await w.devs.get('B')!.transport.large.refresh('p1');
  expect(w.devs.get('B')!.transport.large.rows('p1')).toEqual([]);
  expect(w.files('A')).toEqual(w.files('B'));
}, 900_000);

describe('what the owner decided about the rows', () => {
  it('a stopped file stays stopped on a computer, through a restart and a new version, until it is asked for', async () => {
    const w = await world(['A', 'B'], false); fs.writeFileSync(file(w, 'A', 'v.mp4'), big()); await sync(w);
    expect(await w.devs.get('B')!.transport.large.stopOne('p1', 'v.mp4')).toBe(true);
    await w.device('B');
    const t = w.devs.get('B')!.transport.large; (t as unknown as { o: { auto: boolean } }).o.auto = true;
    const v2 = big(); fs.writeFileSync(file(w, 'A', 'v.mp4'), v2); await sync(w);
    await t.refresh('p1'); await t.idle();
    expect(t.rows('p1')).toMatchObject([{ path: 'v.mp4', state: 'not-here' }]);
    expect(fs.existsSync(file(w, 'B', 'v.mp4'))).toBe(false);
    await t.get('p1', 'v.mp4');
    await until(w, () => has(w, 'B', 'v.mp4', v2));
  }, 900_000);

  it('not enough room says how much, keeps saying it while there is none, and continues by itself once there is', async () => {
    const w = await world(['A', 'B'], false); const v = big(); fs.writeFileSync(file(w, 'A', 'v.mp4'), v); await sync(w);
    let free = 1000;
    const t = w.devs.get('B')!.transport.large;
    Object.assign((t as unknown as { o: object }).o, { auto: true, freeBytes: async () => free, retryMs: 50 });
    await t.refresh('p1'); await t.idle();
    expect(t.rows('p1')).toMatchObject([{ state: 'no-room', need: expect.any(Number) }]);
    // settle: several retries pass, and the state must not change
    await new Promise((r) => setTimeout(r, 200));
    expect(t.rows('p1')[0].state).toBe('no-room');
    free = 1e12;
    await until(w, () => has(w, 'B', 'v.mp4', v));
  }, 900_000);
});

it('nothing is written under a drive that is away, and the note is not taken for a deletion; it arrives when the drive is back', async () => {
  const w = await world(['A', 'B'], false);
  const drive = path.join(w.devs.get('B')!.root, 'usb'); let mounted = true;
  const devOf = async (dir: string): Promise<number> => { const real = (await fs.promises.stat(dir)).dev; return mounted && (dir === drive || dir.startsWith(`${drive}/`)) ? real + 1 : real; };
  await w.device('B', { devOf });
  w.write('A', 'usb/a.txt', 'on the drive\n'); await sync(w);
  const v = big(); fs.writeFileSync(file(w, 'A', 'usb/v.mp4'), v); await sync(w);
  mounted = false;
  const t = w.devs.get('B')!.transport.large;
  await t.get('p1', 'usb/v.mp4'); await t.idle(); await sync(w);
  expect(fs.existsSync(file(w, 'B', 'usb/v.mp4'))).toBe(false);
  expect(t.rows('p1')).toMatchObject([{ path: 'usb/v.mp4', state: 'cant-now' }]);
  expect(has(w, 'A', 'usb/v.mp4', v)).toBe(true);
  mounted = true; await sync(w); t.retry();
  await until(w, () => has(w, 'B', 'usb/v.mp4', v));
}, 900_000);

it('pieces that stop coming for a long while leave the file waiting, and name nobody: the device is still on', async () => {
  const w = await world(['A', 'B'], false); const v = big();
  const large = w.devs.get('B')!.transport.large;
  fs.writeFileSync(file(w, 'A', 'v.mp4'), v); await sync(w);
  // a link too slow to bring one piece in time: nothing the holder sends for the file ever lands
  vi.spyOn(large, 'onPiece').mockImplementation(() => undefined);
  (large as unknown as { o: { pieceWaitMs: number } }).o.pieceWaitMs = 20;
  await large.get('p1', 'v.mp4');
  await until(w, () => large.rows('p1')[0]?.state === 'cant-now');
  const on = (large as unknown as { o: { peers(): string[] } }).o.peers();
  expect(on).toHaveLength(1);
  expect(await offHolder([{ id: on[0], name: 'A' }], on, async () => 'A', () => 0)).toBeNull();
}, 900_000);
