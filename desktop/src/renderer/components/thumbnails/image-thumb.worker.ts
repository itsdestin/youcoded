// Shrinks one picture into a small preview, off the page's thread (image-thumbs.ts sends the work here).
//
// WHY (2026-12-21, owner report: "opening the session files pane with a lot of image files" freezes the app): every
// preview card read the WHOLE picture as base64 text, turned it back into bytes with a character loop on the page's
// thread, and the browser then decoded and drew a full-size screenshot (often 4-20 MB) into a ~200 px card, for every
// card at once. Here the decode and the shrink happen in a worker; the page only ever receives a small WebP.
export interface ThumbRequest {
  id: number;
  /** Raw bytes (desktop) or base64 text (a phone over remote access, whose bridge carries JSON only). */
  bytes?: ArrayBuffer;
  base64?: string;
  mime: string;
  /** Longest edge of the preview, in pixels. */
  max: number;
  /** true: no shrinking, only build the picture (SVG and GIF: SVG cannot be decoded in a worker, and a GIF would lose its motion). */
  passthrough: boolean;
}
export type ThumbReply = { id: number; ok: true; blob: Blob } | { id: number; ok: false; error: string };

/** A picture this small (both edges within the limit) and this light is shown as it is: no re-encode, exact original. */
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
    const original = new Blob([toBytes(req)], { type: req.mime });
    if (req.passthrough) { scope.postMessage({ id: req.id, ok: true, blob: original }); return; }
    const bitmap = await createImageBitmap(original);
    const { width, height } = bitmap;
    const scale = Math.min(1, req.max / Math.max(width, height));
    if (scale === 1 && original.size <= KEEP_ORIGINAL_BYTES) { bitmap.close(); scope.postMessage({ id: req.id, ok: true, blob: original }); return; }
    const w = Math.max(1, Math.round(width * scale)), h = Math.max(1, Math.round(height * scale));
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('no 2d context');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0, w, h);
    bitmap.close();
    // WebP keeps transparency (screenshots of windows, icons) and is a fraction of the size of PNG.
    const blob = await canvas.convertToBlob({ type: 'image/webp', quality: 0.85 });
    scope.postMessage({ id: req.id, ok: true, blob });
  } catch (e: any) {
    scope.postMessage({ id: req.id, ok: false, error: String(e?.message ?? e) });
  }
};
