// Masks ThemeEffects' particle canvas around the glass chrome panels. No React/DOM imports.

export interface ChromeRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** A `clip-path: path(evenodd, …)` covering the viewport with a hole per chrome rect. */
export function buildChromeClipPath(
  viewport: { width: number; height: number },
  rects: ChromeRect[],
): string {
  if (rects.length === 0) return 'none';
  const outer = `M 0 0 H ${viewport.width} V ${viewport.height} H 0 Z`;
  const holes = rects
    .map(
      (r) =>
        `M ${r.left} ${r.top} H ${r.left + r.width} V ${r.top + r.height} H ${r.left} Z`,
    )
    .join(' ');
  return `path(evenodd, '${outer} ${holes}')`;
}

/** Particle opacity by distance to the nearest chrome rect: 0 on a rect, 1 beyond
 *  `fadeDistance`, linear between. */
export function chromeEdgeFalloff(
  x: number,
  y: number,
  rects: ChromeRect[],
  fadeDistance: number,
): number {
  if (rects.length === 0) return 1;
  let minMultiplier = 1;
  for (const r of rects) {
    const right = r.left + r.width;
    const bottom = r.top + r.height;
    const dx = Math.max(r.left - x, 0, x - right);
    const dy = Math.max(r.top - y, 0, y - bottom);
    const outside = Math.sqrt(dx * dx + dy * dy);
    if (outside === 0) return 0; // inside this rect
    if (outside < fadeDistance) {
      const m = outside / fadeDistance;
      if (m < minMultiplier) minMultiplier = m;
    }
  }
  return minMultiplier;
}
