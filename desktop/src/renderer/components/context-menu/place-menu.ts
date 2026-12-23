// Where a menu goes: beside the point that was pressed, flipped or pushed back inside what can be seen.
const PAD = 8;

export interface VisibleArea { left: number; top: number; width: number; height: number }

/** What can be seen now: on a phone the keyboard and pinch zoom shrink this, not the window. */
export function visibleArea(): VisibleArea {
  const v = window.visualViewport;
  return v ? { left: v.offsetLeft, top: v.offsetTop, width: v.width, height: v.height }
    : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
}

export interface Box { left: number; top: number; right: number; bottom: number }
/** What a menu for a finger's selection must stay off: each drag marker always, the words when it can. */
export interface KeepClear { words: Box; markers: Box[] }

const overlap = (a: Box, b: Box) =>
  Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) * Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));

export function placeMenu(at: { x: number; y: number }, size: { width: number; height: number }, area: VisibleArea, clear?: KeepClear): { left: number; top: number } {
  const minLeft = area.left + PAD;
  const minTop = area.top + PAD;
  const maxLeft = area.left + area.width - PAD - size.width;
  const maxBottom = area.top + area.height - PAD;
  let left = at.x;
  if (left > maxLeft) left = Math.max(minLeft, at.x - size.width);
  if (clear) {
    const maxTop = Math.max(minTop, maxBottom - size.height);
    const { words } = clear;
    // Best first: under the words, over them, beside them, then wherever hides least.
    const tops = [words.bottom, words.top - size.height, (minTop + maxTop) / 2, maxTop, minTop];
    let best = { left, top: minTop };
    let least = Infinity;
    for (const t of tops) {
      if (t < minTop || t > maxTop) continue;
      for (const l of [left, maxLeft, minLeft]) {
        const box = { left: l, top: t, right: l + size.width, bottom: t + size.height };
        const hidden = overlap(box, words) + clear.markers.reduce((n, m) => n + overlap(box, m), 0) * 1000;
        if (hidden < least) { least = hidden; best = { left: l, top: t }; }
      }
    }
    return best;
  }
  let top = at.y;
  if (top + size.height > maxBottom) top = Math.max(minTop, at.y - size.height);
  // A hold low down, with the keyboard up: flipping alone can still leave it behind the keys.
  return { left, top: Math.min(top, Math.max(minTop, maxBottom - size.height)) };
}
