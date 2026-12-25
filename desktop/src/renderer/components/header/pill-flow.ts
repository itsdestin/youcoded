// The dots flowing around the pill in hand: DOM-only, written each frame, never through React.
import { PILL_GAP } from './pack-sessions';

/** How close (px) a dot may be drawn to the pill in hand before it is hidden: near contact, since every px is
 *  empty space beside the pill. It can be this small because the veil is decided on EVERY pointer move against
 *  where the pill is about to be drawn (handlePointerMove), not only by the rAF loop. */
export const VEIL_PX = 1;

/** The row's gap between pills, in px. The dot flowing around the pill in
 *  hand keeps exactly this much clear of it on both sides. */
const FLOW_GAP_PX = PILL_GAP;


/** A collapsed pill: pl-1.5 (6) + dot (10) + gap-1.5 (6, its right padding) + border (2). */
export const COLLAPSED_PILL_PX = 24;

/** One frame of the flow (see dragOffsetsRef): scale every dot the pill covers and draw each one's ghost across
 *  the pill. A covered dot has TWO images, at its box and at the mirror spot one pill-width away, each shrinking
 *  towards its own far edge, so their sizes sum to about one. The yield (nextSlotId) swaps which image is the real
 *  dot, which changes nothing on screen, so it can fire at the dot's centre, as Chrome's does, not its far edge.
 *  Direction plays no part: which side of the pill an image is on says which way it shrinks. */
export function flowDots(bar: HTMLElement, t: DOMRect, heldId: string, offsets: ReadonlyMap<string, number>, dotIds: ReadonlySet<string>) {
  const barL = bar.getBoundingClientRect().left;
  const G = FLOW_GAP_PX;
  // Scale of a dot drawn at bar-local `left`: 1 when clear of the pill,
  // shrinking towards its far edge as the pill covers it, 0 under the pill.
  const scaleAt = (left: number, w: number): { k: number; origin: string } | null => {
    const dl = barL + left, dr = dl + w;
    if (!(dl < t.right + G && dr > t.left - G)) return null;   // not covered
    const onRight = dl + w / 2 > t.left + t.width / 2;
    return onRight
      ? { k: Math.min(1, Math.max(0, (dr - (t.right + G)) / w)), origin: 'right center' }
      : { k: Math.min(1, Math.max(0, ((t.left - G) - dl) / w)), origin: 'left center' };
  };
  const wanted = new Map<string, { src: HTMLElement; left: number; k: number; origin: string }>();
  bar.querySelectorAll<HTMLElement>('[data-session-id]').forEach((el) => {
    const id = el.dataset.sessionId;
    if (!id || id === heldId || !dotIds.has(id)) return;
    // Where the dot is drawn this frame WITHOUT its scale: layout position
    // plus its step-aside offset (the transform React set).
    const off = offsets.get(id) ?? 0;
    const left = el.offsetLeft + off;
    const w = el.offsetWidth;
    // Only a dot-SIZED pill flows: the old active pill is called a dot the moment another is pressed but is still
    // wide and closing, and shaping it draws a ghost of its NAME.
    if (w > COLLAPSED_PILL_PX + 1) { el.style.removeProperty('--flow'); el.style.removeProperty('--flow-origin'); return; }
    const at = scaleAt(left, w);
    if (at === null || at.k >= 1) {
      el.style.removeProperty('--flow');
      el.style.removeProperty('--flow-origin');
      return;
    }
    el.style.setProperty('--flow', String(at.k));
    el.style.setProperty('--flow-origin', at.origin);
    // Its other image, one pill-width across, on the side the box is not. A mirror the pill does not reach is
    // drawn WHOLE: the box is covered, so the dot's mass is over there; dropping it blinks the dot out for the
    // frame before its yield.
    const mirror = at.origin === 'right center' ? left - (t.width + G) : left + (t.width + G);
    const m = scaleAt(mirror, w) ?? { k: 1, origin: at.origin === 'right center' ? 'left center' : 'right center' };
    if (m.k > 0) wanted.set(id, { src: el, left: mirror, k: m.k, origin: m.origin });
  });
  bar.querySelectorAll<HTMLElement>(':scope > [data-ghost]').forEach((g) => {
    if (!wanted.has(g.dataset.ghost ?? '')) g.remove();
  });
  wanted.forEach(({ src, left, k, origin }, id) => {
    let ghost = bar.querySelector<HTMLElement>(`:scope > [data-ghost="${CSS.escape(id)}"]`);
    if (!ghost) {
      // A copy of the dot itself (same colour, same size), stripped of
      // everything that names it: nothing that walks the row by
      // `[data-session-id]` may find it.
      ghost = src.cloneNode(true) as HTMLElement;
      ghost.removeAttribute('data-session-id');
      ghost.removeAttribute('data-session-idx');
      ghost.removeAttribute('title');
      ghost.setAttribute('aria-hidden', 'true');
      ghost.dataset.ghost = id;
      ghost.classList.remove('session-pill--veiled');
      bar.appendChild(ghost);
    }
    ghost.style.cssText = `position:absolute; top:50%; left:${left}px; width:${src.offsetWidth}px; transform:translateY(-50%) scale(${k}); transform-origin:${origin}; pointer-events:none; opacity:1; visibility:visible; transition:none; margin:0;`;
  });
}
