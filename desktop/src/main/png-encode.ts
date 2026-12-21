// imageToPng: the picture as PNG bytes without freezing the app. Use this instead of nativeImage.toPNG(), which compresses on
// the engine's one thread (0.3-0.6 s for a full-screen picture; card #378). tests/png-encode.test.ts bans new direct calls.
import * as path from 'path';
import { Worker } from 'worker_threads';
import type { NativeImage } from 'electron';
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

export async function imageToPng(image: NativeImage, encode: (job: PngJob) => Promise<Buffer> = encodeInWorker): Promise<Buffer> {
  try {
    const bgra = image.toBitmap();
    // WHY the size is worked out from a check, not trusted: on a scaled screen getSize() can be in screen units while the
    // pixels are the real ones. A mismatch goes to the old route rather than producing a garbled picture.
    const { width, height } = image.getSize();
    if (bgra.length === 0 || bgra.length !== width * height * 4) return image.toPNG();
    return await encode({ bgra, width, height });
  } catch {
    // benign: the old route gives the same picture, only slower
    return image.toPNG();
  }
}
