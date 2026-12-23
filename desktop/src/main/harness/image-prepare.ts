// Shrink-once preparation of pictures over a provider's limits. A cached FILE, not a request-time
// transform: resume re-reads pictures by path and the checkpoint fingerprints what the model saw.
// The original is never modified; in-budget pictures are sent as-is. Decoding runs in a worker.
import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
// IMAGE_CACHE_FILE_RE lives in image-support.
import { imageDimensions, withinImageLimits, patchCount, IMAGE_PATCH_PX, MAX_ATTACHMENT_BYTES, IMAGE_CACHE_FILE_RE as CACHE_FILE_RE } from './image-support';
import type { ImageLimits } from './capability-profile';

// Decoded pixels held at once (width*height*4 bytes in the worker); larger is declined with a hint.
export const MAX_DECODE_PIXELS = 80_000_000;
// Enough to reach a JPEG SOF past large EXIF/ICC segments.
const HEADER_READ_BYTES = 256 * 1024;
// Provider limits are "at most": aim 10% under so rounding cannot push a copy over.
const PREPARE_MARGIN = 0.9;
// Copies untouched this long are deleted. A deleted copy becomes a "no longer available" note, so the
// window is long and every use touches it. Age, not size: a size cap would delete live copies.
export const IMAGE_CACHE_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;

type ResizeFormat = 'png' | 'jpeg';
// Each failure reason has its own wording; do not blame the decoder for a crash or timeout.
export type ResizeResult =
  | { ok: true; bytes: Buffer }
  | { ok: false; reason: 'undecodable' | 'memory' | 'failed' }
  | { ok: false; reason: 'timeout'; afterMs: number };
export type ResizeFn = (req: { bytes: Buffer; width: number; height: number; format: ResizeFormat }) => Promise<ResizeResult>;

export type PreparedImage =
  | { kind: 'unchanged'; width?: number; height?: number }
  | { kind: 'prepared'; path: string; mediaType: 'image/png' | 'image/jpeg'; width: number; height: number; preparedWidth: number; preparedHeight: number }
  | { kind: 'refused'; reason: string; width?: number; height?: number };

export interface ImagePreparerLike {
  prepare(absPath: string, limits: ImageLimits): Promise<PreparedImage>;
  // Sync and IO-free: the send path must not await.
  preparedPathFor(absPath: string): string | null;
  // Shrink bytes already in memory; null when it fits or cannot be shrunk; never throws. Optional for
  // fakes (absent = drop to the note).
  shrinkBytes?(bytes: Buffer, limits: ImageLimits): Promise<{ bytes: Buffer; mediaType: 'image/png' | 'image/jpeg' } | null>;
}

// null = fits or no size can; the caller tells which with withinImageLimits. Patch counts ceil per
// axis, so step down until it fits; null past the hard stop rather than send an unchecked guess.
export function prepareTarget(width: number, height: number, limits: ImageLimits, margin = PREPARE_MARGIN): { width: number; height: number } | null {
  if (withinImageLimits({ width, height }, limits)) return null;
  const edgeCap = limits.maxEdgePx * margin;
  const patchCap = limits.maxPatches * margin;
  let scale = Math.min(1, edgeCap / Math.max(width, height), Math.sqrt((patchCap * IMAGE_PATCH_PX * IMAGE_PATCH_PX) / (width * height)));
  for (let i = 0; i < 64; i++) {
    const target = { width: Math.max(1, Math.floor(width * scale)), height: Math.max(1, Math.floor(height * scale)) };
    if (Math.max(target.width, target.height) <= edgeCap && patchCount(target.width, target.height) <= patchCap) return target;
    scale *= 0.99;
  }
  return null;
}

// `<16 hex>-<basename>.<ext>`, hash over path, size, mtime and target. The model-facing label never
// comes from this name (ToolResultPayload.imageLabels carries the original).
export function derivativeName(absPath: string, size: number, mtimeMs: number, target: { width: number; height: number }, ext: 'png' | 'jpg'): string {
  const key = createHash('sha1').update(`${absPath}|${size}|${Math.floor(mtimeMs)}|${target.width}x${target.height}`).digest('hex').slice(0, 16);
  // Cut the name to 100 bytes (255-byte filesystem cap), never splitting a character.
  let base = path.basename(absPath, path.extname(absPath));
  let bytes = 0;
  let kept = '';
  for (const ch of base) {
    bytes += Buffer.byteLength(ch);
    if (bytes > 100) break;
    kept += ch;
  }
  base = kept;
  return `${key}-${base}.${ext}`;
}

async function readHeader(absPath: string): Promise<Buffer> {
  const fh = await fs.promises.open(absPath, 'r');
  try {
    const buf = Buffer.alloc(HEADER_READ_BYTES);
    const { bytesRead } = await fh.read(buf, 0, HEADER_READ_BYTES, 0);
    return buf.subarray(0, bytesRead);
  } finally { await fh.close(); }
}

export class ImagePreparer implements ImagePreparerLike {
  private readonly prepared = new Map<string, string>();
  private readonly inFlight = new Map<string, Promise<PreparedImage>>();
  // One resize at a time: two large decodes would double peak memory.
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly cacheDir: string, private readonly resize: ResizeFn) {}

  preparedPathFor(absPath: string): string | null { return this.prepared.get(absPath) ?? null; }

  // Never throws, and never touches a copy vouched for this run or a file not our shape.
  async sweepStale(maxAgeMs: number = IMAGE_CACHE_MAX_AGE_MS, now: number = Date.now()): Promise<number> {
    let removed = 0;
    try {
      const inUse = new Set(this.prepared.values());
      for (const name of await fs.promises.readdir(this.cacheDir)) {
        if (!CACHE_FILE_RE.test(name)) continue;
        const full = path.join(this.cacheDir, name);
        if (inUse.has(full)) continue;
        try {
          const st = await fs.promises.stat(full);
          if (!st.isFile() || now - st.mtimeMs < maxAgeMs) continue;
          await fs.promises.unlink(full);
          removed++;
        } catch { /* vanished or locked: leave it for next launch */ }
      }
    } catch { /* no cache folder yet */ }
    return removed;
  }

  shrinkBytes(bytes: Buffer, limits: ImageLimits): Promise<{ bytes: Buffer; mediaType: 'image/png' | 'image/jpeg' } | null> {
    const dims = imageDimensions(bytes);
    if (!dims || dims.width * dims.height > MAX_DECODE_PIXELS) return Promise.resolve(null);
    const target = prepareTarget(dims.width, dims.height, limits);
    if (!target) return Promise.resolve(null);
    // Same chain and PNG-then-JPEG rule as prepare(), memory only.
    const run = this.chain.then(async () => {
      let res = await this.resize({ bytes, width: target.width, height: target.height, format: 'png' });
      let mediaType: 'image/png' | 'image/jpeg' = 'image/png';
      if (res.ok && res.bytes.length > MAX_ATTACHMENT_BYTES) { res = await this.resize({ bytes, width: target.width, height: target.height, format: 'jpeg' }); mediaType = 'image/jpeg'; }
      return res.ok && res.bytes.length <= MAX_ATTACHMENT_BYTES ? { bytes: res.bytes, mediaType } : null;
    }).catch(() => null);
    this.chain = run;
    return run;
  }

  prepare(absPath: string, limits: ImageLimits): Promise<PreparedImage> {
    const key = `${absPath}|${limits.maxEdgePx}|${limits.maxPatches}`;
    const running = this.inFlight.get(key);
    if (running) return running;
    // Never throw: Read awaits this and needs the named refusal.
    const job = this.prepareUnguarded(absPath, limits)
      .catch((err: any): PreparedImage => ({ kind: 'refused', reason: `could not be prepared for the model (${err?.code ?? err?.message ?? 'unknown error'})` }))
      .then((result) => {
        // Only a 'prepared' result vouches for a derivative.
        if (result.kind === 'prepared') this.prepared.set(absPath, result.path); else this.prepared.delete(absPath);
        return result;
      })
      .finally(() => { this.inFlight.delete(key); });
    this.inFlight.set(key, job);
    return job;
  }

  private async prepareUnguarded(absPath: string, limits: ImageLimits): Promise<PreparedImage> {
    const st = await fs.promises.stat(absPath);
    const dims = imageDimensions(await readHeader(absPath));
    if (!dims) return { kind: 'unchanged' };   // unmeasurable: the reader/provider decide
    if (dims.width * dims.height > MAX_DECODE_PIXELS) {
      return { kind: 'refused', ...dims, reason: `is ${dims.width}×${dims.height} px — too large to downscale for the model (over ${MAX_DECODE_PIXELS / 1_000_000} megapixels). Crop or shrink it with Bash (e.g. magick in.png -resize 4000x4000 out.png) and Read the copy.` };
    }
    if (withinImageLimits(dims, limits)) return { kind: 'unchanged', ...dims };
    const target = prepareTarget(dims.width, dims.height, limits);
    // Sending the original would only fail at the provider.
    if (!target) {
      return { kind: 'refused', ...dims, reason: `is ${dims.width}×${dims.height} px — too large to downscale for the model (no size fits this provider's picture limits). Crop it with Bash and Read the copy.` };
    }
    const file = (ext: 'png' | 'jpg') => path.join(this.cacheDir, derivativeName(absPath, st.size, st.mtimeMs, target, ext));
    const done = (p: string, mediaType: 'image/png' | 'image/jpeg'): PreparedImage =>
      ({ kind: 'prepared', path: p, mediaType, ...dims, preparedWidth: target.width, preparedHeight: target.height });
    for (const [p, mediaType] of [[file('png'), 'image/png'], [file('jpg'), 'image/jpeg']] as const) {
      try {
        await fs.promises.access(p);
        // Touch: sweepStale ages by mtime.
        const now = new Date(); await fs.promises.utimes(p, now, now).catch(() => { /* best-effort */ });
        return done(p, mediaType);
      } catch { /* not cached yet */ }
    }
    const run = this.chain.then(async (): Promise<PreparedImage> => {
      const bytes = await fs.promises.readFile(absPath);
      let res = await this.resize({ bytes, width: target.width, height: target.height, format: 'png' });
      let p = file('png'); let mediaType: 'image/png' | 'image/jpeg' = 'image/png';
      // PNG first (screenshots are text); JPEG only if over the byte cap.
      if (res.ok && res.bytes.length > MAX_ATTACHMENT_BYTES) { res = await this.resize({ bytes, width: target.width, height: target.height, format: 'jpeg' }); p = file('jpg'); mediaType = 'image/jpeg'; }
      // Never invent a cause: only the worker's format check may blame the decoder.
      if (!res.ok) {
        const size = `is ${dims.width}×${dims.height} px and`;
        if (res.reason === 'undecodable') {
          return { kind: 'refused', ...dims, reason: `${size} could not be downscaled for the model (the image decoder could not read it — only PNG and JPEG can be shrunk here). Convert or shrink it with Bash (e.g. magick in.gif[0] -resize 4000x4000 out.png) and Read the copy.` };
        }
        if (res.reason === 'timeout') {
          return { kind: 'refused', ...dims, reason: `${size} could not be downscaled for the model (shrinking it took longer than ${Math.round(res.afterMs / 1000)} s on this computer). Crop it or save a smaller copy with Bash and Read that.` };
        }
        if (res.reason === 'memory') {
          return { kind: 'refused', ...dims, reason: `${size} could not be downscaled for the model (opening a photo this large takes more memory than YouCoded allows for pictures on this device). Ask for a smaller copy, or make one with Bash if an image tool is installed.` };
        }
        return { kind: 'refused', ...dims, reason: `${size} could not be downscaled for the model (the shrinking step failed). Crop it or save a smaller copy with Bash and Read that.` };
      }
      const out = res.bytes;
      // Here the decoder worked; do not blame it.
      if (out.length > MAX_ATTACHMENT_BYTES) {
        return { kind: 'refused', ...dims, reason: `is ${dims.width}×${dims.height} px and still over ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB after shrinking; crop it or save a smaller copy with Bash and Read that.` };
      }
      await fs.promises.mkdir(this.cacheDir, { recursive: true });
      const tmp = `${p}.${process.pid}.tmp`;
      await fs.promises.writeFile(tmp, out);
      await fs.promises.rename(tmp, p);   // atomic
      return done(p, mediaType);
    });
    this.chain = run.catch(() => undefined);
    return run;
  }
}
