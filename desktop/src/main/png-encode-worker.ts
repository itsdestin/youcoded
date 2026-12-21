// Turns raw pixels into a PNG file, off the engine's thread. Run by png-encode.ts as a Node worker_threads Worker.
//
// WHY our own small encoder (2026-12-21, card #378): Electron's nativeImage.toPNG() is synchronous and nativeImage does not
// exist off the main thread, so one 4K screenshot froze every window for ~0.6 s. Reading the raw pixels out takes ~3 ms; only
// the compression is slow, and that is what happens here. No project imports, so the compiled file runs standalone.
import { parentPort, workerData, isMainThread } from 'worker_threads';
import { crc32, deflateSync } from 'zlib';

/** `bgra`: what nativeImage.toBitmap() gives — 4 bytes a pixel, blue first, colours already multiplied by their opacity. */
export interface PngJob { bgra: Uint8Array; width: number; height: number; /** ready-made colour description pieces, copied in as they are */ colour?: Uint8Array }

function chunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'latin1');
  out.set(data, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

export function encodePng({ bgra, width, height, colour }: PngJob): Buffer {
  if (!(width > 0 && height > 0) || bgra.length !== width * height * 4) throw new Error('pixel count does not match the size');
  // A picture with no see-through pixel (every screenshot) is stored without the opacity channel: a quarter less to compress.
  let opaque = true;
  for (let i = 3; i < bgra.length; i += 4) if (bgra[i] !== 255) { opaque = false; break; }
  const bpp = opaque ? 3 : 4;
  const stride = width * bpp;
  const raw = Buffer.alloc((stride + 1) * height);
  let row = new Uint8Array(stride);
  let above = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    for (let x = 0, i = y * width * 4, o = 0; x < width; x++, i += 4, o += bpp) {
      const a = bgra[i + 3];
      if (a === 255) { row[o] = bgra[i + 2]; row[o + 1] = bgra[i + 1]; row[o + 2] = bgra[i]; }
      else if (a === 0) { row[o] = 0; row[o + 1] = 0; row[o + 2] = 0; }
      else {
        // PNG stores the plain colour, so undo the multiplication by opacity.
        row[o] = Math.min(255, Math.round((bgra[i + 2] * 255) / a));
        row[o + 1] = Math.min(255, Math.round((bgra[i + 1] * 255) / a));
        row[o + 2] = Math.min(255, Math.round((bgra[i] * 255) / a));
      }
      if (!opaque) row[o + 3] = a;
    }
    // Each row is stored as differences from its left neighbour (1) or the row above (2), whichever is smaller: the usual PNG
    // way to make compression work.
    let left = 0, up = 0;
    for (let k = 0; k < stride; k++) {
      const l = (row[k] - (k >= bpp ? row[k - bpp] : 0)) & 255;
      const u = (row[k] - above[k]) & 255;
      left += l < 128 ? l : 256 - l;
      up += u < 128 ? u : 256 - u;
    }
    const at = y * (stride + 1);
    const useUp = up <= left;
    raw[at] = useUp ? 2 : 1;
    for (let k = 0; k < stride; k++) raw[at + 1 + k] = row[k] - (useUp ? above[k] : k >= bpp ? row[k - bpp] : 0);
    const spare = above; above = row; row = spare;
  }
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head[8] = 8; // bits per channel
  head[9] = opaque ? 2 : 6; // colour, or colour with opacity
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', head), colour ?? new Uint8Array(0), chunk('IDAT', deflateSync(raw, { level: 6 })), chunk('IEND', new Uint8Array(0)),
  ]);
}

if (!isMainThread && parentPort) parentPort.postMessage(encodePng(workerData as PngJob));
