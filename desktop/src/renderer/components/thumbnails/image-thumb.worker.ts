// Shrinks one picture into a small preview, off the page's thread (image-thumbs.ts sends the work here).
//
// WHY (2026-12-21, owner report: "opening the session files pane with a lot of image files" freezes the app): every
// preview card read the WHOLE picture as base64 text, turned it back into bytes with a character loop on the page's
// thread, and the browser then decoded and drew a full-size screenshot (often 4-20 MB) into a small card, for every
// card at once. Here the decode and the shrink happen in a worker; the page only receives a small WebP.
//
// Looks the same as before:
//   - SIZE: cards crop to fill (object-cover) and can stretch to ~400 px wide on a high-density screen, so the SHORTER
//     edge is kept at SHORT_EDGE (cropping keeps the full height or width of that edge) and the longer one capped at
//     LONG_EDGE_CAP. A picture already smaller is never enlarged.
//   - ORIENTATION: photos are turned upright from their camera tag, as <img> does (explicit: some WebViews default off).
//   - TRANSPARENCY: WebP keeps it.
//   - MOTION: an animated WebP or PNG (and every GIF, decided by the loader) is passed through as it is, so it still moves.
import { isAnimated, previewScale } from './thumb-shape';

export interface ThumbRequest {
  id: number;
  /** Raw bytes (desktop) or base64 text (a phone over remote access, whose bridge carries JSON only). */
  bytes?: ArrayBuffer;
  base64?: string;
  mime: string;
  /** true: no shrinking, only build the picture (SVG cannot be decoded in a worker; a GIF would lose its motion). */
  passthrough: boolean;
}
export type ThumbReply = { id: number; ok: true; blob: Blob } | { id: number; ok: false; error: string };

/** A picture within the size limits and this light is shown as it is: no re-encode, exact original. */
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
    // The loader then builds the picture on the page as before, so a format this worker cannot decode still shows.
    scope.postMessage({ id: req.id, ok: false, error: String(e?.message ?? e) });
  }
};
