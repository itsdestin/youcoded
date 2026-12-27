// File transfers that are paced to the link's speed (bulk-pace.ts): pieces of changing size arrive whole, a half copy continues, and an app on the other
// side that only knows whole pieces is still understood (PROTOCOL.md "Files and live messages").
import { randomBytes } from 'crypto';
import fs from 'fs';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
vi.mock('../../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { BulkPace, PIECE_SIZES, type PaceTicket } from '../../../src/main/mesh/bulk-pace';
import { KIND_FETCH_CHUNK } from '../../../src/main/mesh/files/fetch-wire';
import { decode } from '../../../src/main/mesh/crypto/cbor';
import { FilesWorld } from './world';
import { jobRig, rig, CHAT, A_HEX } from './fetch-rig';
import type { ResumeState } from '../../../src/main/mesh/files/fetch';
import { tmp } from '../helpers';

const paces = (now: () => number): ((way: string, hex: string) => BulkPace) => { const m = new Map<string, BulkPace>(); return (way, hex) => m.get(`${way}${hex}`) ?? m.set(`${way}${hex}`, new BulkPace(now)).get(`${way}${hex}`)!; };
const paced = (o: object, now: () => number): void => { (o as { pace?: unknown }).pace = paces(now); };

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

describe('two transfers from one device at once', () => {
  it('take turns, even when one asks twenty times as often', () => {
    let t = 0; const p = new BulkPace(() => t);
    const got = { copy: 0, large: 0 }; let open: PaceTicket | null = null; let back = 0;
    for (; t < 60_000; t += 10) {
      if (open && t >= back) { open.arrived(); open = null; }
      // `large` asks only every 250 ms; `copy` every 10 ms
      for (const who of ['copy', 'large'] as const) {
        if (who === 'large' && t % 250 !== 0) continue;
        const ticket = p.take(PIECE_SIZES[0], false, who);
        if (ticket) { got[who]++; open = ticket; back = t + 200; }
      }
    }
    expect(got.large).toBeGreaterThan(got.copy / 30);
    expect(got.large).toBeGreaterThan(40);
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
    let saved = { have: new Set<number>(), chunk: 256 * 1024 };
    const resume = (have: Set<number>, chunk: number): ResumeState => ({ have, chunk, save: async (h, c) => { saved = { have: new Set(h), chunk: c }; } });
    const ctl = new AbortController();
    // a note that counts in 256 KiB pieces
    const first = await r.client.download(A_HEX, begun.id, begun.head, dest, (done) => { if (done >= 1_500_000) ctl.abort('suspend'); }, ctl.signal, resume(new Set(), 256 * 1024));
    expect(first).toMatchObject({ ok: false }); expect(saved.have.size).toBeGreaterThan(0);
    const onDisk = [...saved.have].length * saved.chunk;
    let came = 0; r.drop.push((kind, _f, _t, body) => { if (kind === KIND_FETCH_CHUNK) came += body.bytes.length; return false; });
    const second = await r.client.download(A_HEX, begun.id, begun.head, dest, () => undefined, undefined, resume(saved.have, saved.chunk));
    expect(second).toEqual({ ok: true });
    expect(fs.readFileSync(dest).length).toBe(begun.head.total);
    expect(came).toBeLessThanOrEqual(begun.head.total! - onDisk + saved.chunk);
  }, 120_000);

  // one lost piece is only a lost piece: it is asked for again, and the sizes go on following the link
  for (const [where, nth] of [['the first', 1], ['a middle', 6], ['the last', 0]] as const) {   // 0: the piece that would complete the file
    it(`losing ${where} piece leaves the copy paced`, async () => {
      const r = await rig({ clientOpts: { chunkBytes: undefined } }); r.pace = () => changing();
      const big = randomBytes(3_000_000); fs.writeFileSync(path.join(r.folderA, 'big.bin'), big); r.world.write('A', 'a.txt', 'x');
      const begun = await r.client.begin(A_HEX, 'p1', CHAT); expect(begun.ok).toBe(true); if (!begun.ok) return;
      const sizes: number[] = []; let lost = false; let came = 0; let count = 0;
      r.drop.push((kind, _f, _t, body) => {
        if (kind !== KIND_FETCH_CHUNK) return false;
        count++; const end = body.bytes.length + came;
        if (!lost && (nth ? count === nth : end >= begun.head.total!)) { lost = true; return true; }
        came = end; sizes.push(body.bytes.length); return false;
      });
      const dest = path.join(tmp('lost-'), 'part');
      expect(await r.client.download(A_HEX, begun.id, begun.head, dest, () => undefined)).toEqual({ ok: true });
      expect(lost).toBe(true);
      expect(fs.statSync(dest).size).toBe(begun.head.total);
      expect(new Set(sizes).size).toBeGreaterThan(3);
      expect(sizes).not.toContain(256 * 1024);
    }, 120_000);
  }
});

describe('paced large files and project updates', () => {
  const run = async (lose?: 'first' | 'middle' | 'last'): Promise<void> => {
    const w = new FilesWorld(['A', 'B'], { autoLarge: true, extra: { largeFileBytes: 40_000 } }); await w.all(); w.write('A', 'seed.txt', 's\n'); await w.quiesce();
    // WHY the pace reads the world's steps, not the machine's clock: on a busy machine every piece looks slow, stays at the smallest size, and the copy takes hundreds of steps
    for (const d of w.devs.values()) paced((d.transport as unknown as { o: { link: object } }).o.link, () => w.tick * 20);
    // WHY no piece is ever late by the clock: after 30 real seconds one is asked for again, and a starved machine takes that long by itself
    for (const d of w.devs.values()) (d.transport as unknown as { large: { o: { pieceWaitMs: number } } }).large.o.pieceWaitMs = 3_600_000;
    const asked: Array<{ at: number; len: number }> = [];
    const a = w.devs.get('A')!; const real = a.project.largePiece.bind(a.project);
    a.project.largePiece = (sha, at, len) => { asked.push({ at, len }); return real(sha, at, len); };
    const v = randomBytes(5_000_000); const many = Array.from({ length: 40 }, () => randomBytes(30_000));
    fs.writeFileSync(path.join(a.root, 'v.mp4'), v); many.forEach((b, i) => fs.writeFileSync(path.join(a.root, `f${i}.bin`), b));
    const got = (): boolean => { try { return fs.readFileSync(path.join(w.devs.get('B')!.root, 'v.mp4')).equals(v) && fs.readFileSync(path.join(w.devs.get('B')!.root, 'f39.bin')).equals(many[39]); } catch { return false; } };
    let pieces = 0; let lost = !lose; let atLoss = 0;
    const loseOne = (): void => {
      for (const m of w.queue) {
        const q = m as { seen?: boolean }; if (m.kind !== 'files.large-piece' || q.seen) continue;
        q.seen = true; const b = decode(m.body) as { at: number; bytes?: Buffer }; if (!b.bytes) continue;
        pieces++;
        // the big file's last bytes end at its size; the small files' pieces end far short of it
        if (!lost && (lose === 'first' ? pieces === 1 : lose === 'middle' ? pieces === 8 : b.at + b.bytes.length === v.length)) {
          lost = true; w.queue.splice(w.queue.indexOf(m), 1);
          // its wait is ended here, so it is asked for again at the next look
          atLoss = asked.length;
          const fetch = (w.devs.get('B')!.transport as unknown as { large: { active: { asked: Map<number, { at: number }> } } }).large;
          fetch.active.asked.get(b.at)!.at = 0;
          return;
        }
      }
    };
    // WHY looked at before every delivery, the step's own too: a piece the step delivers is otherwise never offered to the loss
    const deliver = w.deliver.bind(w); w.deliver = (o) => { loseOne(); return deliver(o); };
    await vi.waitFor(async () => { if (!got()) { await w.step(); for (let k = 0; k < 5; k++) await w.deliver(); } expect(got()).toBe(true); }, { timeout: 600_000, interval: 5 });
    expect(lost).toBe(true);
    expect(asked.some((x) => x.len < 786_432)).toBe(true);
    // still paced after a loss: pieces smaller than a whole one go on being asked to the end
    if (lose) expect(asked.slice(atLoss).some((x) => x.len < 786_432)).toBe(true);
  };
  it('both sides pace: small pieces, the files arrive whole', () => run(), 660_000);
  it('a lost first piece is asked for again and the copy stays paced', () => run('first'), 660_000);
  it('a lost middle piece is asked for again and the copy stays paced', () => run('middle'), 660_000);
  it('a lost last piece is asked for again and the copy stays paced', () => run('last'), 660_000);
});

describe('a tiny copy', () => {
  it('does not wait for room behind other copies', async () => {
    const r = await rig({ clientOpts: { chunkBytes: undefined } }); r.world.write('A', 'a.txt', 'x');
    const pace = new BulkPace(); pace.take(PIECE_SIZES[0]); r.pace = () => pace;   // another copy holds all the room
    const begun = await r.client.begin(A_HEX, 'p1', CHAT); expect(begun.ok).toBe(true); if (!begun.ok) return;
    expect(begun.head.total!).toBeLessThanOrEqual(4096);
    const dest = path.join(tmp('tiny-'), 'part');
    expect(await r.client.download(A_HEX, begun.id, begun.head, dest, () => undefined, AbortSignal.timeout(10_000))).toEqual({ ok: true });
  }, 120_000);
});
