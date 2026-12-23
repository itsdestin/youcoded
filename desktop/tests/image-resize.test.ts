import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PNG } from 'pngjs';
import { runResizeJob, boxDownscale, decodeImage, jpegMemoryCapMB, decodeBytesNeeded } from '../src/main/image-resize-worker';
import { createResizeService, type WorkerLike } from '../src/main/image-resize-service';
import { ImagePreparer } from '../src/main/harness/image-prepare';
import { imageDimensions } from '../src/main/harness/image-support';
import { IMAGE_LIMITS_DEFAULT } from '../src/main/harness/capability-profile';
import { writeRealPng, webpVp8Header, pngHeader, jpegHeader } from './helpers/image-fixtures';
import { budgetCpuPerTest, CPU_BOUND_WALL_LIMIT_MS } from './helpers/cpu-budget';

/** An 18-MP PNG round trip in pure JS is CPU work, so it is budgeted in CPU time (test-suite-hygiene.md): under load
 *  wall time measures the machine. 15 s is far above the measured cost; the wall limit only catches a hang. */
const REAL_PNG_CPU_BUDGET_MS = 15_000;

describe('boxDownscale averages the source block of every destination pixel, channel by channel', () => {
  it('a 2×2 → 1×1 averages the four pixels', () => {
    const src = new Uint8Array([0, 0, 0, 255, 100, 0, 0, 255, 0, 200, 0, 255, 0, 0, 40, 255]);
    expect(Array.from(boxDownscale(src, 2, 2, 1, 1))).toEqual([25, 50, 10, 255]);
  });
  it('keeps every pixel when asked for the same size', () => {
    const src = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(Array.from(boxDownscale(src, 2, 1, 2, 1))).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });
});

describe('runResizeJob (the worker body) decodes, shrinks and encodes real pictures', { timeout: CPU_BOUND_WALL_LIMIT_MS }, () => {
  budgetCpuPerTest(REAL_PNG_CPU_BUDGET_MS);
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'imgresize-')); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));

  it('end to end: a 3000×6000 PNG becomes a 1843×3686 PNG derivative; the original is byte-identical afterwards', async () => {
    const p = path.join(dir, 'tall.png');
    writeRealPng(p, 3000, 6000);
    const before = fs.readFileSync(p);
    const prep = new ImagePreparer(path.join(dir, 'cache'), async (req) => {
      const reply = runResizeJob({ bytes: req.bytes, width: req.width, height: req.height, format: req.format });
      return reply.ok ? { ok: true, bytes: Buffer.from(reply.bytes) } : reply;
    });
    const r = await prep.prepare(p, IMAGE_LIMITS_DEFAULT);   // 3000×6000 is over 4096 on the long edge
    expect(r.kind).toBe('prepared');
    if (r.kind !== 'prepared') return;
    expect({ width: r.preparedWidth, height: r.preparedHeight }).toEqual({ width: 1843, height: 3686 });
    expect(imageDimensions(fs.readFileSync(r.path))).toEqual({ width: 1843, height: 3686 });
    expect(PNG.sync.read(fs.readFileSync(r.path)).width).toBe(1843);
    expect(fs.readFileSync(p)).toEqual(before);
  });

  it('shrinkBytes: a 2160×1350 picture already in memory comes back as a real 1800×1125 PNG under a 2000 px cap', async () => {
    const p = path.join(dir, 'wide.png');
    writeRealPng(p, 2160, 1350);
    const prep = new ImagePreparer(path.join(dir, 'cache'), async (req) => {
      const reply = runResizeJob({ bytes: req.bytes, width: req.width, height: req.height, format: req.format });
      return reply.ok ? { ok: true, bytes: Buffer.from(reply.bytes) } : reply;
    });
    const out = await prep.shrinkBytes(fs.readFileSync(p), { maxEdgePx: 2000, maxPatches: 16_384 });
    expect(out?.mediaType).toBe('image/png');
    expect(PNG.sync.read(out!.bytes)).toMatchObject({ width: 1800, height: 1125 });
    // In memory only: nothing is written to the cache folder.
    expect(fs.existsSync(path.join(dir, 'cache'))).toBe(false);
    // A picture that already fits, and bytes it cannot measure, come back null.
    expect(await prep.shrinkBytes(fs.readFileSync(p), IMAGE_LIMITS_DEFAULT)).toBeNull();
    expect(await prep.shrinkBytes(Buffer.from('not an image'), { maxEdgePx: 2000, maxPatches: 16_384 })).toBeNull();
  });

  it('JPEG in, JPEG out at the requested size', () => {
    const png = new PNG({ width: 64, height: 32 }); png.data.fill(90);
    const first = runResizeJob({ bytes: new Uint8Array(PNG.sync.write(png)), width: 64, height: 32, format: 'jpeg' });
    if (!first.ok) throw new Error(first.reason);
    expect(decodeImage(Buffer.from(first.bytes))).toMatchObject({ width: 64, height: 32 });
    const out = runResizeJob({ bytes: first.bytes, width: 16, height: 8, format: 'jpeg' });
    if (!out.ok) throw new Error(out.reason);
    expect(imageDimensions(Buffer.from(out.bytes))).toEqual({ width: 16, height: 8 });
  });

  it('GIF/WebP/junk are reported undecodable from their first bytes, never a throw', () => {
    expect(runResizeJob({ bytes: new Uint8Array(Buffer.from('GIF89a\x10\x00\x10\x00', 'latin1')), width: 8, height: 8, format: 'png' })).toEqual({ ok: false, reason: 'undecodable' });
    expect(runResizeJob({ bytes: new Uint8Array(webpVp8Header(64, 64)), width: 8, height: 8, format: 'png' })).toEqual({ ok: false, reason: 'undecodable' });
    expect(runResizeJob({ bytes: new Uint8Array([1, 2, 3]), width: 8, height: 8, format: 'png' })).toEqual({ ok: false, reason: 'undecodable' });
  });

  it('a PNG or JPEG whose decode throws is a failed shrink, not an undecodable format; the JPEG memory cap is named', () => {
    const truncatedPng = Buffer.concat([pngHeader(64, 64), Buffer.from('not an IDAT')]);
    expect(runResizeJob({ bytes: new Uint8Array(truncatedPng), width: 8, height: 8, format: 'png' })).toEqual({ ok: false, reason: 'failed' });
    const memoryCap = () => { throw new Error('maxMemoryUsageInMB limit exceeded by at least 1MB'); };
    const jpegMagic = new Uint8Array([0xff, 0xd8, 0xff, 0xc0]);
    expect(runResizeJob({ bytes: jpegMagic, width: 8, height: 8, format: 'jpeg' }, memoryCap)).toEqual({ ok: false, reason: 'memory' });
  });
});

describe('createResizeService runs one worker per job, terminates it after, and names why a job failed', () => {
  function fakeWorker() {
    const handlers: Record<string, Function[]> = { message: [], error: [], exit: [] };
    const w = {
      terminated: 0,
      on: (ev: string, cb: Function) => { handlers[ev].push(cb); },
      terminate: async () => { w.terminated++; },
      emit: (ev: string, ...a: any[]) => handlers[ev].forEach(h => h(...a)),
    };
    return w as typeof w & WorkerLike;
  }
  it('spawns per job, resolves the reply bytes, terminates the worker', async () => {
    const workers: ReturnType<typeof fakeWorker>[] = [];
    const svc = createResizeService({ spawn: () => { const w = fakeWorker(); workers.push(w); return w; } });
    const p = svc.resize({ bytes: Buffer.from('in'), width: 1, height: 2, format: 'png' });
    expect(workers).toHaveLength(1);
    workers[0].emit('message', { ok: true, bytes: new Uint8Array([1, 2]) });
    expect(await p).toEqual({ ok: true, bytes: Buffer.from([1, 2]) });
    expect(workers[0].terminated).toBe(1);
    const q = svc.resize({ bytes: Buffer.from('in'), width: 1, height: 2, format: 'png' });
    expect(workers).toHaveLength(2);
    workers[1].emit('message', { ok: false, reason: 'undecodable' });
    expect(await q).toEqual({ ok: false, reason: 'undecodable' });
  });
  it('a worker that reports a failed shrink resolves failed', async () => {
    const w = fakeWorker();
    const svc = createResizeService({ spawn: () => w });
    const p = svc.resize({ bytes: Buffer.from('in'), width: 1, height: 1, format: 'png' });
    w.emit('message', { ok: false, reason: 'failed' });
    expect(await p).toEqual({ ok: false, reason: 'failed' });
  });
  it('a worker that errors or exits mid-job resolves failed, never undecodable', async () => {
    const w = fakeWorker();
    const svc = createResizeService({ spawn: () => w });
    const p = svc.resize({ bytes: Buffer.from('in'), width: 1, height: 1, format: 'png' });
    w.emit('error', new Error('boom'));
    expect(await p).toEqual({ ok: false, reason: 'failed' });
    const x = fakeWorker();
    const q = createResizeService({ spawn: () => x }).resize({ bytes: Buffer.from('in'), width: 1, height: 1, format: 'png' });
    x.emit('exit', 1);
    expect(await q).toEqual({ ok: false, reason: 'failed' });
  });
  it('a job over its time limit resolves timeout with the limit and the worker is terminated', async () => {
    vi.useFakeTimers();
    const w = fakeWorker();
    const svc = createResizeService({ spawn: () => w, jobTimeoutMs: 500 });
    const p = svc.resize({ bytes: Buffer.from('in'), width: 1, height: 1, format: 'png' });
    vi.advanceTimersByTime(501);
    expect(await p).toEqual({ ok: false, reason: 'timeout', afterMs: 500 });
    expect(w.terminated).toBe(1);
    vi.useRealTimers();
  });
});

describe('memory allowed for opening a JPEG', () => {
  const GB = 1024 ** 3;
  it('is raised for large phone photos only on a computer with memory to spare', () => {
    expect(jpegMemoryCapMB(true, 7.7 * GB)).toBe(1024);
    expect(jpegMemoryCapMB(true, 4 * GB)).toBe(512);
    expect(jpegMemoryCapMB(false, 12 * GB)).toBe(512); // the phone app
  });
});

describe('a photo needing more memory than is allowed here', () => {
  const overLimit = () => { throw new Error('maxMemoryUsageInMB limit exceeded by at least 96MB'); };

  it('is named as memory by the worker, and passed on by the service', async () => {
    expect(runResizeJob({ bytes: new Uint8Array(1), width: 1, height: 1, format: 'png' }, overLimit)).toEqual({ ok: false, reason: 'memory' });
    const { resize } = createResizeService({ spawn: () => ({ on: (e: string, cb: (r: any) => void) => { if (e === 'message') queueMicrotask(() => cb({ ok: false, reason: 'memory' })); }, terminate: () => {} }) });
    await expect(resize({ bytes: Buffer.alloc(1), width: 1, height: 1, format: 'png' })).resolves.toEqual({ ok: false, reason: 'memory' });
  });

  it('is refused with that reason, not a vague failure', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'imgmem-'));
    const p = path.join(dir, 'photo.png');
    fs.writeFileSync(p, pngHeader(8000, 6000));
    const prep = new ImagePreparer(path.join(dir, 'cache'), async () => ({ ok: false, reason: 'memory' }));
    const r = await prep.prepare(p, IMAGE_LIMITS_DEFAULT);
    expect(r).toMatchObject({ kind: 'refused', reason: expect.stringContaining('more memory than YouCoded allows') });
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

it('recognises the wording jpeg-js itself uses when over its memory cap', async () => {
  const jpeg = await import('jpeg-js');
  const bytes = jpeg.encode({ data: Buffer.alloc(512 * 512 * 4), width: 512, height: 512 }, 90).data;
  const tiny = () => jpeg.decode(bytes, { useTArray: true, maxMemoryUsageInMB: 1 });
  expect(runResizeJob({ bytes, width: 8, height: 8, format: 'png' }, tiny)).toEqual({ ok: false, reason: 'memory' });
});

describe('on the phone, a picture too large to open is refused from its header, before decoding', () => {
  const job = (bytes: Buffer) => ({ bytes, width: 8, height: 8, format: 'png' as const });
  const run = (bytes: Buffer, onComputer = false) => {
    const decoder = vi.fn(() => null);
    return { reply: runResizeJob(job(bytes), decoder, onComputer), opened: decoder.mock.calls.length > 0 };
  };
  const tooLarge = { reply: { ok: false, reason: 'memory' }, opened: false };

  it('PNG (the decoder has no limit of its own)', () => {
    expect(run(pngHeader(8000, 8000))).toEqual(tooLarge);
    expect(run(pngHeader(4000, 3000)).opened).toBe(true);
    expect(run(pngHeader(8000, 8000), true).opened).toBe(true);
  });
  it('JPEG, counting how finely its colour is stored', () => {
    expect(run(jpegHeader(8000, 6000))).toEqual(tooLarge);               // 48 MP
    expect(run(jpegHeader(4032, 3024, 3)).opened).toBe(true);            // 12 MP behind EXIF
    expect(run(jpegHeader(6000, 4500, 0, [0x22, 0x11, 0x11])).opened).toBe(true);  // 27 MP, ordinary camera
    expect(run(jpegHeader(6000, 4500, 0, [0x11, 0x11, 0x11]))).toEqual(tooLarge);  // 27 MP, full colour
  });
  it('counts what the JPEG decoder itself counts, so nothing it could open is refused', async () => {
    const jpeg = await import('jpeg-js');
    const bytes = jpeg.encode({ data: Buffer.alloc(1024 * 1024 * 4), width: 1024, height: 1024 }, 90).data;
    const mb = decodeBytesNeeded(bytes) / 1024 ** 2;
    const open = (limit: number) => () => jpeg.decode(bytes, { useTArray: true, maxMemoryUsageInMB: limit });
    expect(open(Math.ceil(mb) + 1)).not.toThrow();
    expect(open(Math.floor(mb) - 1)).toThrow('maxMemoryUsageInMB');
  });
});
