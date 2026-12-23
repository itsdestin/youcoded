// Where a menu goes: beside a point (mouse, or a hold on a thing), or clear of a finger's selection.
const PAD = 8;
// Room for the selection handles below the words, and for the phone's own Copy bar above them.
const HANDLE_GAP = 40;
const PHONE_BAR_GAP = 72;

export interface VisibleArea { left: number; top: number; width: number; height: number }

/** What can be seen now: on a phone the keyboard and pinch zoom shrink this, not the window. */
export function visibleArea(): VisibleArea {
  const v = window.visualViewport;
  return v ? { left: v.offsetLeft, top: v.offsetTop, width: v.width, height: v.height }
    : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
}

export function placeMenu(
  at: { x: number; y: number; selectionTop?: number },
  size: { width: number; height: number },
  area: VisibleArea,
): { left: number; top: number } {
  const minLeft = area.left + PAD;
  const minTop = area.top + PAD;
  const maxRight = area.left + area.width - PAD;
  const maxBottom = area.top + area.height - PAD;
  let left = at.x;
  if (left + size.width > maxRight) left = at.x - size.width;
  left = Math.max(minLeft, Math.min(left, maxRight - size.width));
  if (at.selectionTop === undefined) {
    let top = at.y;
    if (top + size.height > maxBottom) top = at.y - size.height;
    return { left, top: Math.max(minTop, Math.min(top, maxBottom - size.height)) };
  }
  // `y` is the selection's bottom here.
  let top = at.y + HANDLE_GAP;
  if (top < minTop || top + size.height > maxBottom) top = at.selectionTop - PHONE_BAR_GAP - size.height;
  if (top < minTop || top + size.height > maxBottom) top = maxBottom - size.height;
  return { left, top: Math.max(minTop, top) };
}
