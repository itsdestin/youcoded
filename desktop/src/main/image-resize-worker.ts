// Shrinks one picture per worker thread, so a big decode never blocks the main thread. Pure JS: nativeImage is
// unavailable off the main thread and a native library would need an install script. No project imports.
import { parentPort, workerData, isMainThread } from 'worker_threads';
import * as os from 'os';
import { PNG } from 'pngjs';
import * as jpeg from 'jpeg-js';

export interface ResizeJob { bytes: Uint8Array; width: number; height: number; format: 'png' | 'jpeg' }
export interface Decoded { data: Uint8Array; width: number; height: number }
/** `undecodable` = not PNG/JPEG; `memory` = over the JPEG memory cap; `failed` = any other throw. Kept apart so
 *  the message never invents a cause. */
export type ResizeReply = { ok: true; bytes: Uint8Array } | { ok: false; reason: 'undecodable' | 'memory' | 'failed' };

/** jpeg-js needs up to 900 MB to open a 50 MP phone photo. Allowed only on a computer with memory to spare:
 *  the phone app runs this same code, where that much could get the whole app closed. */
export function jpegMemoryCapMB(onComputer = !!process.versions.electron, totalBytes = os.totalmem()): number {
  return onComputer && totalBytes >= 7 * 1024 ** 3 ? 1024 : 512; // an "8 GB" computer reports a little under 8
}

/** The least memory opening this picture can take, read from its header; 0 when the header says nothing. */
export function decodeBytesNeeded(b: Buffer): number {
  // pngjs sets no limit of its own; its measured peak is about 16 bytes a pixel.
  if (b.length >= 24 && b.readUInt32BE(0) === 0x89504e47) return b.readUInt32BE(16) * b.readUInt32BE(20) * 16;
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return 0;
  for (let i = 2; i + 9 < b.length;) {
    const marker = b[i + 1];
    if (b[i] !== 0xff || marker === 0xff) { i++; continue; }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { i += 2; continue; }
    if (marker === 0xd9 || marker === 0xda) return 0;
    if (marker < 0xc0 || marker > 0xcf || marker === 0xc4 || marker === 0xc8 || marker === 0xcc) { i += 2 + b.readUInt16BE(i + 2); continue; }
    const pixels = b.readUInt16BE(i + 5) * b.readUInt16BE(i + 7);
    const factors = Array.from({ length: b[i + 9] }, (_, c) => b[i + 11 + c * 3] ?? 0);
    const maxH = Math.max(1, ...factors.map((f) => f >> 4)), maxV = Math.max(1, ...factors.map((f) => f & 15));
    // What jpeg-js counts: 5 bytes a stored colour sample, then a plane per component and the RGBA picture.
    const samples = factors.reduce((sum, f) => sum + ((f >> 4) * (f & 15)) / (maxH * maxV), 0);
    return pixels * (5 * samples + factors.length + 4);
  }
  return 0;
}

/** PNG or JPEG to RGBA; anything else is null. A decode failure THROWS. */
export function decodeImage(bytes: Buffer): Decoded | null {
  if (bytes.length >= 8 && bytes.readUInt32BE(0) === 0x89504e47) {
    const png = PNG.sync.read(bytes);
    return { data: new Uint8Array(png.data.buffer, png.data.byteOffset, png.data.byteLength), width: png.width, height: png.height };
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    const out = jpeg.decode(bytes, { useTArray: true, maxResolutionInMP: 80, maxMemoryUsageInMB: jpegMemoryCapMB() });
    return { data: out.data, width: out.width, height: out.height };
  }
  return null;
}

/** Box downscale over RGBA: no ringing, so thin text in screenshots stays legible. */
export function boxDownscale(src: Uint8Array, sw: number, sh: number, dw: number, dh: number): Uint8Array {
  const out = new Uint8Array(dw * dh * 4);
  for (let y = 0; y < dh; y++) {
    const y0 = Math.floor((y * sh) / dh), y1 = Math.max(y0 + 1, Math.floor(((y + 1) * sh) / dh));
    for (let x = 0; x < dw; x++) {
      const x0 = Math.floor((x * sw) / dw), x1 = Math.max(x0 + 1, Math.floor(((x + 1) * sw) / dw));
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (let yy = y0; yy < y1; yy++) {
        let i = (yy * sw + x0) * 4;
        for (let xx = x0; xx < x1; xx++, i += 4) { r += src[i]; g += src[i + 1]; b += src[i + 2]; a += src[i + 3]; n++; }
      }
      const o = (y * dw + x) * 4;
      out[o] = r / n; out[o + 1] = g / n; out[o + 2] = b / n; out[o + 3] = a / n;
    }
  }
  return out;
}

function encodeImage(rgba: Uint8Array, w: number, h: number, format: 'png' | 'jpeg'): Buffer {
  if (format === 'png') {
    const png = new PNG({ width: w, height: h });
    png.data = Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength);
    return PNG.sync.write(png);
  }
  return jpeg.encode({ data: Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength), width: w, height: h }, 85).data;
}

/** Never throws: every failure is a typed reply. */
export function runResizeJob(job: ResizeJob, decoder: typeof decodeImage = decodeImage, onComputer = !!process.versions.electron): ResizeReply {
  try {
    const bytes = Buffer.from(job.bytes.buffer, job.bytes.byteOffset, job.bytes.byteLength);
    // On the phone, say so before opening: a decode that runs to the cap can get the whole app closed.
    if (!onComputer && decodeBytesNeeded(bytes) > jpegMemoryCapMB(false) * 1024 ** 2) return { ok: false, reason: 'memory' };
    const decoded = decoder(bytes);
    if (!decoded) return { ok: false, reason: 'undecodable' };
    const rgba = decoded.width === job.width && decoded.height === job.height ? decoded.data : boxDownscale(decoded.data, decoded.width, decoded.height, job.width, job.height);
    const out = encodeImage(rgba, job.width, job.height, job.format);
    return { ok: true, bytes: new Uint8Array(out.buffer, out.byteOffset, out.byteLength) };
  } catch (e) {
    // jpeg-js's own words for hitting maxMemoryUsageInMB.
    return { ok: false, reason: String(e).includes('maxMemoryUsageInMB') ? 'memory' : 'failed' };
  }
}

if (!isMainThread && parentPort) {
  const out = runResizeJob(workerData as ResizeJob);
  // Read back by the smoke run. rss is the WHOLE process's, not this thread's.
  if (process.env.YOUCODED_RESIZE_SMOKE) console.error(`resize-worker rss=${Math.round(process.memoryUsage().rss / 1048576)} MB`);
  parentPort.postMessage(out);
}
