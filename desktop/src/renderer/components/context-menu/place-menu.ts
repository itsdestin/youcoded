// Where a menu goes: beside the point that was pressed, flipped or pushed back inside what can be seen.
const PAD = 8;

export interface VisibleArea { left: number; top: number; width: number; height: number }

/** What can be seen now: on a phone the keyboard and pinch zoom shrink this, not the window. */
export function visibleArea(): VisibleArea {
  const v = window.visualViewport;
  return v ? { left: v.offsetLeft, top: v.offsetTop, width: v.width, height: v.height }
    : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
}

/** `clear` is a strip the menu must not cover: selected words and their drag markers. */
export function placeMenu(at: { x: number; y: number }, size: { width: number; height: number }, area: VisibleArea, clear?: { top: number; bottom: number }): { left: number; top: number } {
  const minLeft = area.left + PAD;
  const minTop = area.top + PAD;
  const maxBottom = area.top + area.height - PAD;
  let left = at.x;
  if (left + size.width > area.left + area.width - PAD) left = Math.max(minLeft, at.x - size.width);
  if (clear) {
    const below = maxBottom - clear.bottom;
    const above = clear.top - minTop;
    if (below >= size.height) return { left, top: clear.bottom };
    if (above >= size.height) return { left, top: clear.top - size.height };
    // Words filling the screen: the roomier end, so at least one marker stays free.
    return { left, top: below >= above ? Math.max(minTop, maxBottom - size.height) : minTop };
  }
  let top = at.y;
  if (top + size.height > maxBottom) top = Math.max(minTop, at.y - size.height);
  // A hold low down, with the keyboard up: flipping alone can still leave it behind the keys.
  return { left, top: Math.min(top, Math.max(minTop, maxBottom - size.height)) };
}
