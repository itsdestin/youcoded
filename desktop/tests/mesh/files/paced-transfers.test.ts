// File transfers that are paced to the link's speed (bulk-pace.ts): pieces of changing size arrive whole, a half copy continues, and an app on the other
// side that only knows whole pieces is still understood (PROTOCOL.md "Files and live messages").
import { randomBytes } from 'crypto';
import fs from 'fs';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
vi.mock('../../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { BulkPace, PIECE_SIZES } from '../../../src/main/mesh/bulk-pace';
import { FETCH_CHUNK_LEGACY, KIND_FETCH_CHUNK, KIND_FETCH_GET } from '../../../src/main/mesh/files/fetch-wire';
import { FilesWorld } from './world';
import { jobRig, rig, CHAT, A_HEX } from './fetch-rig';
import type { ResumeState } from '../../../src/main/mesh/files/fetch';
import { tmp } from '../helpers';

const paces = (): ((way: string, hex: string) => BulkPace) => { const m = new Map<string, BulkPace>(); return (way, hex) => m.get(`${way}${hex}`) ?? m.set(`${way}${hex}`, new BulkPace()).get(`${way}${hex}`)!; };
const paced = (o: object): void => { (o as { pace?: unknown }).pace = paces(); };

describe('the pace follows the link', () => {
  it('a slow link holds about half a second of file, a fast one grows to megabytes', () => {
    for (const rate of [150, 20_000]) {   // bytes per millisecond
      let t = 0; const p = new BulkPace(() => t);
      let free = 0; const under: Array<{ at: number; bytes: number; k: { arrived(): void } }> = [];
      let moved = 0;
      while (t < 20_000) {
        for (;;) { const bytes = p.pieceBytes(); const k = p.take(bytes); if (!k) break; free = Math.max(free, t) + bytes / rate; under.push({ at: free + 40, bytes, k }); }
        const x = under.shift()!; t = x.at; x.k.arrived(); moved += x.bytes;
      }
      const queued = under.reduce((n, x) => n + x.bytes, 0) / rate;
      expect(queued).toBeLessThan(900);
      expect(moved / t).toBeGreaterThan(rate * 0.85);
    }
  });
});

describe('a fast link held back by the relay\'s message limit', () => {
  it('still gets full-size pieces', () => {
    let t = 0; const p = new BulkPace(() => t);
    // one piece every 80 ms (the message limit), each there in 20 ms: the measured rate alone would keep pieces small
    for (let i = 0; i < 200; i++) { const k = p.take(p.pieceBytes())!; t += 20; k.arrived(); t += 60; }
    expect(p.pieceBytes()).toBe(PIECE_SIZES[PIECE_SIZES.length - 1]);
  });
});

/** A pace whose pieces change size as it goes, so one transfer mixes sizes. */
const changing = (): BulkPace => { const p = new BulkPace(); let i = 0; p.pieceBytes = () => PIECE_SIZES[[0, 0, 1, 2, 0, 4, 3][i++ % 7]]; p.take = () => ({ arrived() {}, late() {}, done() {}, resize() {} }); return p; };

describe('a paced copy of a project', () => {
  it('pieces of mixed sizes arrive whole', async () => {
    const r = await jobRig({ clientOpts: { chunkBytes: undefined } }); r.pace = () => changing();
    const big = randomBytes(3_000_000); fs.writeFileSync(path.join(r.folderA, 'big.bin'), big); r.world.write('A', 'a.txt', 'x');
    const sizes = new Set<number>(); r.drop.push((kind, _f, _t, body) => { if (kind === KIND_FETCH_CHUNK) sizes.add(body.bytes.length); return false; });
    await r.fetcher.start(CHAT); await r.fetcher.idle();
    expect(r.events.some((e) => e.type === 'failed')).toBe(false);
    expect(fs.readFileSync(path.join(r.registered[0].folder, 'big.bin')).equals(big)).toBe(true);
    expect(sizes.size).toBeGreaterThan(3);
  }, 120_000);

  it('cut half way, it continues from what is on disk', async () => {
    const r = await rig({ clientOpts: { chunkBytes: undefined } }); r.pace = () => changing();
    const big = randomBytes(3_000_000); fs.writeFileSync(path.join(r.folderA, 'big.bin'), big); r.world.write('A', 'a.txt', 'x');
    const begun = await r.client.begin(A_HEX, 'p1', CHAT); expect(begun.ok).toBe(true); if (!begun.ok) return;
    const dest = path.join(tmp('paced-'), 'part'); fs.writeFileSync(dest, '');
    let saved = { have: new Set<number>(), chunk: FETCH_CHUNK_LEGACY };
    const resume = (have: Set<number>, chunk: number): ResumeState => ({ have, chunk, save: async (h, c) => { saved = { have: new Set(h), chunk: c }; } });
    const ctl = new AbortController();
    // a note from before: it counts in the old 256 KiB pieces
    const first = await r.client.download(A_HEX, begun.id, begun.head, dest, (done) => { if (done >= 1_500_000) ctl.abort('suspend'); }, ctl.signal, resume(new Set(), FETCH_CHUNK_LEGACY));
    expect(first).toMatchObject({ ok: false }); expect(saved.have.size).toBeGreaterThan(0);
    const onDisk = [...saved.have].length * saved.chunk;
    let came = 0; r.drop.push((kind, _f, _t, body) => { if (kind === KIND_FETCH_CHUNK) came += body.bytes.length; return false; });
    const second = await r.client.download(A_HEX, begun.id, begun.head, dest, () => undefined, undefined, resume(saved.have, saved.chunk));
    expect(second).toEqual({ ok: true });
    expect(fs.readFileSync(dest).length).toBe(begun.head.total);
    expect(came).toBeLessThanOrEqual(begun.head.total! - onDisk + saved.chunk);
  }, 120_000);

  it('an older app that answers in whole 256 KiB pieces is met at that size', async () => {
    const r = await jobRig({ clientOpts: { chunkBytes: undefined } }); r.pace = () => new BulkPace();
    // what an app from before the size existed does with the question: it does not see it
    r.drop.push((kind, _f, _t, body) => { if (kind === KIND_FETCH_GET) delete body.size; return false; });
    const big = randomBytes(2_000_000); fs.writeFileSync(path.join(r.folderA, 'big.bin'), big); r.world.write('A', 'a.txt', 'x');
    const sizes: number[] = []; r.drop.push((kind, _f, _t, body) => { if (kind === KIND_FETCH_CHUNK) sizes.push(body.bytes.length); return false; });
    await r.fetcher.start(CHAT); await r.fetcher.idle();
    expect(r.events.some((e) => e.type === 'failed')).toBe(false);
    expect(fs.readFileSync(path.join(r.registered[0].folder, 'big.bin')).equals(big)).toBe(true);
    expect(sizes).toContain(FETCH_CHUNK_LEGACY);
  }, 120_000);
});

describe('paced large files and project updates', () => {
  const run = async (older: boolean): Promise<void> => {
    const w = new FilesWorld(['A', 'B'], { autoLarge: true, extra: { largeFileBytes: 4000 } }); await w.all(); w.write('A', 'seed.txt', 's\n'); await w.quiesce();
    for (const d of w.devs.values()) paced((d.transport as unknown as { o: { link: object } }).o.link);
    const asked: Array<{ at: number; len: number }> = [];
    const a = w.devs.get('A')!; const real = a.project.largePiece.bind(a.project);
    a.project.largePiece = (sha, at, len) => { asked.push({ at, len }); return real(sha, at, len); };
    if (older) {   // an app from before `at` and `len`: it sends the whole piece the index names
      const serve = a.transport.large as unknown as { onGet(s: string, b: { at?: number; len?: number }): void }; const on = serve.onGet.bind(serve);
      serve.onGet = (s, { at: _at, len: _len, ...b }) => on(s, b);
    }
    const v = randomBytes(5_000_000); const many = Array.from({ length: 400 }, () => randomBytes(3000));
    fs.writeFileSync(path.join(a.root, 'v.mp4'), v); many.forEach((b, i) => fs.writeFileSync(path.join(a.root, `f${i}.bin`), b));
    const got = (): boolean => { try { return fs.readFileSync(path.join(w.devs.get('B')!.root, 'v.mp4')).equals(v) && fs.readFileSync(path.join(w.devs.get('B')!.root, 'f399.bin')).equals(many[399]); } catch { return false; } };
    await vi.waitFor(async () => { if (!got()) { await w.step(); for (let k = 0; k < 5; k++) await w.deliver(); } expect(got()).toBe(true); }, { timeout: 200_000, interval: 5 });
    if (older) expect(asked.every((x) => x.len === 786_432)).toBe(true);
    else expect(asked.some((x) => x.len < 786_432)).toBe(true);
  };
  it('both sides pace: small pieces, the files arrive whole', () => run(false), 300_000);
  it('the other app only sends whole pieces: the file still arrives', () => run(true), 300_000);
});
