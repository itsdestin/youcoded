/**
 * Where an anchored bubble goes: one copy of the bounds, flip and clamp, shared by AnchorTip
 * and Tooltip.
 */

/** Room kept from the panel's edge. */
export const EDGE = 8;

export type BubblePlacement = 'top' | 'bottom';
export type BubbleAlign = 'center' | 'start';

/**
 * The box a bubble may not leave: the dialog around its trigger (else the window), always
 * intersected with the window. `host` is the file viewer's content element; use its VISIBLE
 * rect, since it is the whole document inside a scroller.
 */
export function boundsFor(el: HTMLElement, host?: HTMLElement | null) {
  // `?.`: a bare-rect anchor passes a stand-in with no `closest`.
  const dialogHost = host ?? el.closest?.('[role="dialog"]');
  const h = host ? visibleRectOf(host) : dialogHost ? dialogHost.getBoundingClientRect() : null;
  return {
    left: Math.max(EDGE, h ? h.left + EDGE : EDGE),
    right: Math.min(window.innerWidth - EDGE, h ? h.right - EDGE : window.innerWidth - EDGE),
    top: Math.max(EDGE, h ? h.top + EDGE : EDGE),
    bottom: Math.min(window.innerHeight - EDGE, h ? h.bottom - EDGE : window.innerHeight - EDGE),
  };
}

/** `el`'s rect cut down by every clipping ancestor. */
export function visibleRectOf(el: HTMLElement): DOMRect {
  const r = el.getBoundingClientRect();
  let { left, top, right, bottom } = r;
  for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
    const cs = getComputedStyle(p);
    if (cs.overflowX === 'visible' && cs.overflowY === 'visible') continue;
    const c = p.getBoundingClientRect();
    left = Math.max(left, c.left);
    top = Math.max(top, c.top);
    right = Math.min(right, c.right);
    bottom = Math.min(bottom, c.bottom);
  }
  return new DOMRect(left, top, Math.max(0, right - left), Math.max(0, bottom - top));
}

/**
 * left/top, not a transform, so it can be clamped. `panel` is null on the first render, so
 * callers re-run this in a layout effect.
 */
export function placeBubble(
  trigger: HTMLElement,
  panel: HTMLElement | null,
  opts: {
    placement: BubblePlacement;
    align: BubbleAlign;
    gapBelow: number;
    gapAbove: number;
    /** Extra bottom band to keep clear (the file viewer's floating Edit button). */
    reserveBottom?: number;
  },
  // See boundsFor.
  boundsHost?: HTMLElement | null,
): { left: number; top: number } {
  const rect = trigger.getBoundingClientRect();
  const box = panel?.getBoundingClientRect();
  const w = box?.width ?? 0;
  const h = box?.height ?? 0;
  const b = boundsFor(trigger, boundsHost);
  if (opts.reserveBottom) b.bottom = Math.max(b.top, b.bottom - opts.reserveBottom);

  // Flip only when the preferred side does not fit and the other does.
  const belowTop = rect.bottom + opts.gapBelow;
  const aboveTop = rect.top - opts.gapAbove - h;
  let side = opts.placement;
  if (h > 0) {
    if (side === 'bottom' && belowTop + h > b.bottom && aboveTop >= b.top) side = 'top';
    else if (side === 'top' && aboveTop < b.top && belowTop + h <= b.bottom) side = 'bottom';
  }

  const wantLeft = opts.align === 'start' ? rect.left : rect.left + rect.width / 2 - w / 2;
  const left = w > 0 ? Math.min(Math.max(wantLeft, b.left), Math.max(b.left, b.right - w)) : wantLeft;
  const wantTop = side === 'bottom' ? belowTop : aboveTop;
  // A bubble taller than its bounds is pinned to the top: the first line matters.
  const top = h > 0 ? Math.min(Math.max(wantTop, b.top), Math.max(b.top, b.bottom - h)) : wantTop;
  return { left, top };
}
