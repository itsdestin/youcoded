// Shrinks one picture into a small WebP off the page's thread (sent by image-thumbs.ts).
//  - SIZE: cards crop to fill, so the SHORTER edge is kept at SHORT_EDGE, the longer capped;
//    never enlarged.
//  - ORIENTATION: from the camera tag, explicitly (some WebViews default off).
//  - MOTION: animated WebP/PNG (and every GIF, per the loader) pass through unchanged.
import { isAnimated, previewScale } from './thumb-shape';

export interface ThumbRequest {
  id: number;
  /** Raw bytes (desktop) or base64 (a phone, whose bridge carries only JSON). */
  bytes?: ArrayBuffer;
  base64?: string;
  mime: string;
  /** true: no shrinking, only build the picture (SVG cannot be decoded in a worker; a GIF would lose its motion). */
  passthrough: boolean;
}
export type ThumbReply = { id: number; ok: true; blob: Blob } | { id: number; ok: false; error: string };

/** A picture this small is shown as is, with no re-encode. */
const KEEP_ORIGINAL_BYTES = 256 * 1024;

const scope = globalThis as unknown as {
  onmessage: (event: MessageEvent<ThumbRequest>) => void;
  postMessage: (reply: ThumbReply) => void;
};

function toBytes(req: ThumbRequest): Uint8Array<ArrayBuffer> {
  if (req.bytes) return new Uint8Array(req.bytes);
  const bin = atob(req.base64 ?? '');
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

scope.onmessage = async ({ data: req }) => {
  try {
    const bytes = toBytes(req);
    const original = new Blob([bytes], { type: req.mime });
    if (req.passthrough || isAnimated(bytes)) { scope.postMessage({ id: req.id, ok: true, blob: original }); return; }
    const bitmap = await createImageBitmap(original, { imageOrientation: 'from-image' });
    const { width, height } = bitmap;
    const scale = previewScale(width, height);
    if (scale === 1 && original.size <= KEEP_ORIGINAL_BYTES) { bitmap.close(); scope.postMessage({ id: req.id, ok: true, blob: original }); return; }
    const w = Math.max(1, Math.round(width * scale)), h = Math.max(1, Math.round(height * scale));
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('no 2d context');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0, w, h);
    bitmap.close();
    const blob = await canvas.convertToBlob({ type: 'image/webp', quality: 0.85 });
    scope.postMessage({ id: req.id, ok: true, blob });
  } catch (e: any) {
    // The loader then builds the picture on the page, so an unsupported format still shows.
    scope.postMessage({ id: req.id, ok: false, error: String(e?.message ?? e) });
  }
};
