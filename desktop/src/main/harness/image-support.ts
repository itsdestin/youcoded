// The one extension table and disk reader for image delivery: a second table once let Read promise
// formats that could not be delivered.
import * as fs from 'fs';
import * as path from 'path';
import type { ImageLimits } from './capability-profile';

// Only formats every mainstream vision model accepts.
const IMAGE_MEDIA_TYPES: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp',
};

// Real formats providers reject or mishandle; Read names them honestly.
export const UNDELIVERABLE_IMAGE_EXTENSIONS = new Set(['.bmp', '.svg', '.avif']);

// Attachments are base64'd into the request: request size and token bill.
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

// Budget for model-initiated picture fetches (tunable).
export const MAX_IMAGES_PER_TURN = 8;
export const MAX_IMAGE_BYTES_PER_TURN = 20 * 1024 * 1024;

export function deliverableImageMediaType(p: string): string | null {
  return IMAGE_MEDIA_TYPES[path.extname(p).toLowerCase()] ?? null;
}

// OpenAI counts 32-px tiles: ceil(w/32)*ceil(h/32).
export const IMAGE_PATCH_PX = 32;
export function patchCount(width: number, height: number): number {
  return Math.ceil(width / IMAGE_PATCH_PX) * Math.ceil(height / IMAGE_PATCH_PX);
}
export function withinImageLimits(dims: { width: number; height: number }, limits: ImageLimits): boolean {
  return Math.max(dims.width, dims.height) <= limits.maxEdgePx && patchCount(dims.width, dims.height) <= limits.maxPatches;
}
// Narrow `limits` to a stricter edge the provider named mid-conversation. Never loosens.
export function withEdgeCap(limits: ImageLimits, edgePx: number | null): ImageLimits {
  return edgePx === null || edgePx >= limits.maxEdgePx ? limits : { ...limits, maxEdgePx: edgePx };
}

// Size from the first bytes, or null; never throws. Hand-parsed so a huge file is judged without
// decoding pixels on the main thread.
export function imageDimensions(buf: Buffer): { width: number; height: number } | null {
  if (buf.length >= 24 && buf.readUInt32BE(0) === 0x89504e47 && buf.toString('ascii', 12, 16) === 'IHDR') {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (buf.length >= 10 && buf.toString('ascii', 0, 4) === 'GIF8') {
    return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  }
  if (buf.length >= 30 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    const chunk = buf.toString('ascii', 12, 16);
    if (chunk === 'VP8 ') return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    if (chunk === 'VP8L') { const bits = buf.readUInt32LE(21); return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }; }
    if (chunk === 'VP8X') return { width: buf.readUIntLE(24, 3) + 1, height: buf.readUIntLE(27, 3) + 1 };
    return null;
  }
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    // SOF usually sits behind EXIF/APPn segments.
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const marker = buf[i + 1];
      if (marker === 0xff) { i++; continue; }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
      if (marker === 0xd9 || marker === 0xda) return null;
      const len = buf.readUInt16BE(i + 2);
      // SOF0..SOF15 minus DHT, JPG and DAC.
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
      }
      i += 2 + len;
    }
    return null;
  }
  return null;
}

// The one wording family for a picture the model did not get (or got smaller: `downscaled`).
// Labelled by basename, so live and resumed histories are byte-identical. parseImageNote must stay the
// exact inverse of imageNote (the store recomputes notes on restore).
export type ImageNote =
  | { kind: 'oversized'; label: string; width: number; height: number }
  | { kind: 'unavailable'; label: string; reason: 'missing' | 'too-many-bytes' | 'undeliverable' | 'prepare-failed' | 'over-count'; detail?: string }
  | { kind: 'downscaled'; label: string; width: number; height: number; shownWidth: number; shownHeight: number };
const UNAVAILABLE_TEXT = {
  'missing': 'could not be read',
  'too-many-bytes': `exceeds the ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB per-image size limit`,
  'undeliverable': 'is not a deliverable image format',
  'prepare-failed': 'could not be downscaled for the model',
  // Over the provider's per-request picture count.
  'over-count': 'is no longer sent: this conversation holds more pictures than this model accepts in one request — open it again if you still need it',
} as const;
export function imageNote(n: ImageNote): string {
  if (n.kind === 'oversized') return `[image not attached: ${n.label} is ${n.width}×${n.height} px, above this model's image size limit]`;
  if (n.kind === 'downscaled') {
    // Derived, not stored: the recompute check rejects a tampered percentage.
    const pct = Math.round((100 * Math.max(n.shownWidth / Math.max(1, n.width), n.shownHeight / Math.max(1, n.height))));
    return `[image downscaled: ${n.label} was ${n.width}×${n.height} px, shown at ${n.shownWidth}×${n.shownHeight} px (${pct}%); small text may be unreadable]`;
  }
  // `detail` carries the preparer's reason.
  const detail = n.reason === 'prepare-failed' && n.detail ? `: ${n.detail}` : '';
  return `[image not attached: ${n.label} ${UNAVAILABLE_TEXT[n.reason]}${detail}]`;
}
const OVERSIZED_RE = /^\[image not attached: (.+) is (\d+)×(\d+) px, above this model's image size limit\]$/;
const PREPARE_FAILED_RE = /^\[image not attached: (.+?) could not be downscaled for the model(?:: (.+))?\]$/;
// One helper for live send and reopen, so both write the identical sentence.
export function downscaledNote(original: { path: string; width: number; height: number }, shown: { width?: number; height?: number }): string | null {
  if (shown.width === undefined || shown.height === undefined) return null;
  if (shown.width >= original.width && shown.height >= original.height) return null;
  return imageNote({ kind: 'downscaled', label: path.basename(original.path), width: original.width, height: original.height, shownWidth: shown.width, shownHeight: shown.height });
}
const DOWNSCALED_RE = /^\[image downscaled: (.+) was (\d+)×(\d+) px, shown at (\d+)×(\d+) px \(\d+%\); small text may be unreadable\]$/;
export function parseImageNote(line: string): ImageNote | null {
  const m = OVERSIZED_RE.exec(line);
  if (m) return { kind: 'oversized', label: m[1], width: Number(m[2]), height: Number(m[3]) };
  const d = DOWNSCALED_RE.exec(line);
  if (d) return { kind: 'downscaled', label: d[1], width: Number(d[2]), height: Number(d[3]), shownWidth: Number(d[4]), shownHeight: Number(d[5]) };
  const f = PREPARE_FAILED_RE.exec(line);
  if (f) return { kind: 'unavailable', label: f[1], reason: 'prepare-failed', ...(f[2] !== undefined ? { detail: f[2] } : {}) };
  for (const reason of ['missing', 'too-many-bytes', 'undeliverable', 'over-count'] as const) {
    const suffix = ` ${UNAVAILABLE_TEXT[reason]}]`;
    if (line.startsWith('[image not attached: ') && line.endsWith(suffix)) {
      const label = line.slice('[image not attached: '.length, line.length - suffix.length);
      if (label.length) return { kind: 'unavailable', label, reason };
    }
  }
  return null;
}

export type ImageReadResult =
  | { ok: true; mediaType: string; data: Buffer; width?: number; height?: number }
  | { ok: false; reason: 'undeliverable' | 'missing' | 'too-many-bytes' | 'oversized'; width?: number; height?: number };

// Deliverable image bytes, or a named refusal. Never throws. `limits` turns on the pixel gate (an
// over-limit picture poisons the conversation). Exactly one stat and one read
// (main-blocking-calls.allowlist.json counts them). Unparseable headers pass unmeasured.
export function readImageFromDisk(absPath: string, limits?: ImageLimits): ImageReadResult {
  const mediaType = deliverableImageMediaType(absPath);
  if (!mediaType) return { ok: false, reason: 'undeliverable' };
  try {
    const st = fs.statSync(absPath);
    if (st.size > MAX_ATTACHMENT_BYTES) return { ok: false, reason: 'too-many-bytes' };
    return judgeImage(absPath, mediaType, fs.readFileSync(absPath), limits);
  } catch { return { ok: false, reason: 'missing' }; }
}

// Shared with the async preloader so both answer alike.
function judgeImage(absPath: string, mediaType: string, data: Buffer, limits?: ImageLimits): ImageReadResult {
  const dims = imageDimensions(data);
  if (dims && limits && !withinImageLimits(dims, limits)) return { ok: false, reason: 'oversized', ...dims };
  // Touch our own copies (never a user's original) so reopened chats keep them past the sweep.
  if (isImageCacheCopy(absPath)) { const now = new Date(); void fs.promises.utimes(absPath, now, now).catch(() => { /* benign: best-effort touch; a missed one only shortens the copy's life */ }); }
  return { ok: true, mediaType, data, ...(dims ?? {}) };
}

const PRELOAD_CONCURRENCY = 4;

// A chat moved from another device names its pictures by that device's paths; this answers with the copy held here. Set by the app (it needs the Mesh, which the harness does not).
let travelledCopy: ((absPath: string, sessionId: string) => Promise<string | null>) | null = null;
export const setTravelledCopy = (find: typeof travelledCopy): void => { travelledCopy = find; };

// Reads pictures off the engine thread before a resume, answering like readImageFromDisk; unseen paths
// fall back to the sync reader.
export async function preloadImages(paths: Iterable<string>, limits?: ImageLimits, stopped: () => boolean = () => false, sessionId = ''): Promise<(absPath: string) => ImageReadResult> {
  const done = new Map<string, ImageReadResult>();
  const queue = [...new Set(paths)].filter((p) => deliverableImageMediaType(p));
  const worker = async () => {
    // `stopped`: the chat was closed while reopening.
    for (let p = queue.shift(); p !== undefined && !stopped(); p = queue.shift()) {
      const mediaType = deliverableImageMediaType(p)!;
      try {
        let file = p;
        const st = await fs.promises.stat(p).catch(async (e) => {
          const copy = await travelledCopy?.(p, sessionId); if (!copy) throw e;
          file = copy; return fs.promises.stat(copy);
        });
        if (st.size > MAX_ATTACHMENT_BYTES) { done.set(p, { ok: false, reason: 'too-many-bytes' }); continue; }
        const data = await fs.promises.readFile(file);
        done.set(p, judgeImage(file, mediaType, data, limits));
      } catch { done.set(p, { ok: false, reason: 'missing' }); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(PRELOAD_CONCURRENCY, queue.length) }, worker));
  return (absPath) => done.get(absPath) ?? readImageFromDisk(absPath, limits);
}

// Where ImagePreparer writes (create-runtime: userData/image-cache).
export const IMAGE_CACHE_DIR_NAME = 'image-cache';
// derivativeName's shape or its `.tmp`.
export const IMAGE_CACHE_FILE_RE = /^[0-9a-f]{16}-.+\.(png|jpg)(\.\d+\.tmp)?$/;
export function isImageCacheCopy(absPath: string): boolean {
  return path.basename(path.dirname(absPath)) === IMAGE_CACHE_DIR_NAME && IMAGE_CACHE_FILE_RE.test(path.basename(absPath));
}
