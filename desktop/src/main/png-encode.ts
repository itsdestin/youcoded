// Use imageToPng instead of nativeImage.toPNG(), which blocks the main thread (0.3-0.6 s full-screen).
// tests/png-encode.test.ts bans new direct calls.
import * as path from 'path';
import { Worker } from 'worker_threads';
import type { NativeImage } from 'electron';
import { log } from './logger';
import type { PngJob } from './png-encode-worker';

/** A stuck worker must not leave a paste or screenshot waiting for ever; a 4K picture takes well under a second. */
const TIMEOUT_MS = 15_000;

function encodeInWorker(job: PngJob): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, 'png-encode-worker.js'), { workerData: job });
    const timer = setTimeout(() => { reject(new Error('timed out')); void worker.terminate(); }, TIMEOUT_MS);
    worker.once('message', (png: Uint8Array) => { clearTimeout(timer); resolve(Buffer.from(png.buffer, png.byteOffset, png.byteLength)); });
    worker.once('error', (e) => { clearTimeout(timer); reject(e); });
    worker.once('exit', () => { clearTimeout(timer); reject(new Error('stopped without an answer')); }); // no-op once answered
  });
}

const COLOUR_CHUNKS = new Set(['iCCP', 'sRGB', 'gAMA', 'cHRM', 'cICP']);
/** The colour chunks toPNG() writes, read from a one-pixel copy. Without them a wide-colour Mac
 *  screenshot looks washed out. */
export function colourChunks(png: Buffer): Buffer {
  const keep: Buffer[] = [];
  for (let at = 8; at + 12 <= png.length;) {
    const end = at + 12 + png.readUInt32BE(at);
    const type = png.toString('latin1', at + 4, at + 8);
    if (type === 'IDAT' || end > png.length) break;
    if (COLOUR_CHUNKS.has(type)) keep.push(png.subarray(at, end));
    at = end;
  }
  return Buffer.concat(keep);
}

export async function imageToPng(image: NativeImage, encode: (job: PngJob) => Promise<Buffer> = encodeInWorker): Promise<Buffer> {
  try {
    const bgra = image.toBitmap();
    // On a scaled screen getSize() can be in screen units, not pixels; a mismatch takes the slow route.
    const { width, height } = image.getSize();
    if (bgra.length === 0 || bgra.length !== width * height * 4) return image.toPNG();
    return await encode({ bgra, width, height, colour: colourChunks(image.crop({ x: 0, y: 0, width: 1, height: 1 }).toPNG()) });
  } catch (e) {
    // Logged so a worker that never starts does not go unnoticed.
    log('WARN', 'PngEncode', 'background encoding failed; used the slow route', { error: String(e) });
    return image.toPNG();
  }
}
