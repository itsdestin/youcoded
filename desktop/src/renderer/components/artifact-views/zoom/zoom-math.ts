// Pure geometry for zoom and pan. DOM-free: jsdom reports every rect as zeros.

/** The scales the +/- buttons walk. 12.5 and 25 are for large pictures that fit at 10-20%.
 *  Deliberately round numbers, not a constant ratio. */
export const ZOOM_RUNGS: readonly number[] = [0.125, 0.25, 0.5, 0.75, 1, 1.5, 2, 4, 8];

/** A rung this close to the fit scale would look like the button did nothing. */
const MIN_STEP_RATIO = 1.08;

export interface Sizes { containerW: number; containerH: number; contentW: number; contentH: number }
export interface Offset { x: number; y: number }

/** Scale at which the content just fits; never upscales. */
export function fitScale(s: Sizes): number {
  if (!(s.contentW > 0) || !(s.contentH > 0) || !(s.containerW > 0) || !(s.containerH > 0)) return 1;
  return Math.min(1, s.containerW / s.contentW, s.containerH / s.contentH);
}

/** Rungs above fit only, so a small image cannot zoom out past the pane. */
export function ladderFor(fit: number): number[] {
  return ZOOM_RUNGS.filter((r) => r > fit * MIN_STEP_RATIO);
}

/** The next stop above or below `scale`; `fit` is the floor and a stop itself. */
export function stepScale(scale: number, fit: number, dir: 1 | -1): number {
  const stops = [fit, ...ladderFor(fit)];
  if (dir === 1) return stops.find((s) => s > scale + 1e-6) ?? stops[stops.length - 1];
  const below = stops.filter((s) => s < scale - 1e-6);
  return below.length ? below[below.length - 1] : fit;
}

/** Keep content overlapping the container: a CSS transform has no scroll extent, so a drag
 *  could otherwise lose the picture. */
export function clampOffset(o: Offset, scale: number, s: Sizes): Offset {
  const slackX = Math.max(0, (s.contentW * scale - s.containerW) / 2);
  const slackY = Math.max(0, (s.contentH * scale - s.containerH) / 2);
  return {
    x: noNegZero(Math.max(-slackX, Math.min(slackX, o.x))),
    y: noNegZero(Math.max(-slackY, Math.min(slackY, o.y))),
  };
}

/** Normalise -0 (prints "-0px"). */
function noNegZero(n: number): number {
  return n === 0 ? 0 : n;
}

/** Zoom keeping the point under the pointer; `anchor` is container-relative. */
export function zoomAtPoint(
  prev: { scale: number; offset: Offset },
  nextScale: number,
  anchor: { x: number; y: number },
  s: Sizes,
): { scale: number; offset: Offset } {
  const cx = s.containerW / 2;
  const cy = s.containerH / 2;
  const ratio = nextScale / prev.scale;
  // Re-scale the centre→anchor vector so that point keeps its screen position.
  const offset = {
    x: anchor.x - cx - (anchor.x - cx - prev.offset.x) * ratio,
    y: anchor.y - cy - (anchor.y - cy - prev.offset.y) * ratio,
  };
  return { scale: nextScale, offset: clampOffset(offset, nextScale, s) };
}

/** Is this client point inside this rect? Decides whether the lens shows. */
export function pointInRect(x: number, y: number, r: { left: number; top: number; right: number; bottom: number }): boolean {
  return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
}
