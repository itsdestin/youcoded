// The colour arithmetic themes, syntax highlighting and the editor share.

export type RGB = [number, number, number];

/** #RRGGBB → [r, g, b] (0-255). An unreadable channel is 0; #RGB is not expanded (expandHex first). */
export function parseHex(hex: string): RGB {
  const clean = hex.replace(/^#/, '');
  return [0, 2, 4].map((i) => parseInt(clean.slice(i, i + 2), 16) || 0) as RGB;
}

/** #abc → aabbcc; anything longer passes through without its '#'. */
export function expandHex(hex: string): string {
  const h = hex.replace('#', '');
  return h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
}

/** WCAG relative luminance of 0-255 channels, 0 (black) to 1 (white). */
export function rgbLuminance(r: number, g: number, b: number): number {
  const toLinear = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

/** WCAG contrast of two luminances, 1 to 21. */
export function contrastOfLuminance(a: number, b: number): number {
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

/** Linear RGB blend, unrounded. t=0 returns a, t=1 returns b. */
export function mixRgb(a: RGB, b: RGB, t: number): RGB {
  return [0, 1, 2].map((i) => a[i] + (b[i] - a[i]) * t) as RGB;
}

/** Rounded and clamped, lower case. */
export function toHex(rgb: RGB): string {
  return '#' + rgb.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
}
