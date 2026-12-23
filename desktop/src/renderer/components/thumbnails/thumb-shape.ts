// Pure helpers for the picture-preview worker (image-thumb.worker.ts): how big a preview is, and whether a picture moves.

/** Cards crop to fill and reach ~400 px wide on a high-density screen: keep the shorter edge at this many pixels. */
const SHORT_EDGE = 640;
/** ...and never make the longer edge more than this (a very long strip). */
const LONG_EDGE_CAP = 2048;

const ascii = (b: Uint8Array, at: number, s: string) => { for (let i = 0; i < s.length; i++) if (b[at + i] !== s.charCodeAt(i)) return false; return true; };

/** An animated WebP (VP8X header, animation flag) or animated PNG (an acTL chunk before the first IDAT). Header bytes only. */
export function isAnimated(b: Uint8Array): boolean {
  if (b.length > 21 && ascii(b, 0, 'RIFF') && ascii(b, 8, 'WEBP') && ascii(b, 12, 'VP8X')) return (b[20] & 0x02) !== 0;
  if (b.length > 16 && b[0] === 0x89 && ascii(b, 1, 'PNG')) {
    let p = 8;
    while (p + 8 <= b.length) {
      const len = ((b[p] << 24) | (b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3]) >>> 0;
      if (ascii(b, p + 4, 'acTL')) return true;
      if (ascii(b, p + 4, 'IDAT')) return false;
      p += 12 + len;
    }
  }
  return false;
}

/** The preview's scale: shorter edge to SHORT_EDGE, longer edge at most LONG_EDGE_CAP, never above 1. */
export function previewScale(width: number, height: number): number {
  return Math.min(1, SHORT_EDGE / Math.min(width, height), LONG_EDGE_CAP / Math.max(width, height));
}

