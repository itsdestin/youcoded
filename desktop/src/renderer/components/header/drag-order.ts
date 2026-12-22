// Where a dragged session pill lands, and how the pills around it make room.
// Pure, so it tests without mounting SessionStrip.
//
// Everything is keyed by session id, never by index: the strip draws only the
// pills that fit, so a visible index and an index into `sessions` differ.
//
// The pill in hand follows the cursor; its target is the SLOT its centre is
// nearest (where it would sit if dropped there, from frozen widths and order).
// Nearest slot, not nearest neighbour: pill widths are very mixed, and only this
// keeps both the pill under the cursor and the gap under the pill.
import { PILL_GAP } from './pack-sessions';

export { PILL_GAP };

/** One pill's horizontal extent, in client coordinates. */
export interface PillRect {
  id: string;
  left: number;
  right: number;
}

const width = (r: PillRect) => r.right - r.left;

/** A pill's SETTLED width — what it will be once its label transition ends. */
export interface PillSize { id: string; width: number }

/** Where each pill will sit once the row has settled. A drag is judged against
 *  this, never the DOM: the row is often still reshaping when the drag starts. */
export function layoutRects(
  sizes: readonly PillSize[],
  originLeft: number,
  gap: number = PILL_GAP,
): PillRect[] {
  const out: PillRect[] = [];
  let left = originLeft;
  for (const s of sizes) {
    out.push({ id: s.id, left, right: left + s.width });
    left += s.width + gap;
  }
  return out;
}

/** The centre x the dragged pill would have at each position k in the row
 *  (k = 0 … rects.length − 1), with the other pills keeping their order. */
export function slotCentres(
  rects: readonly PillRect[],
  draggedId: string,
  gap: number = PILL_GAP,
): number[] {
  const dragged = rects.find(r => r.id === draggedId);
  if (!dragged || rects.length === 0) return [];
  const others = rects.filter(r => r.id !== draggedId);
  const half = width(dragged) / 2;
  const out: number[] = [];
  let left = rects[0].left;
  for (let k = 0; k <= others.length; k++) {
    out.push(left + half);
    if (k < others.length) left += width(others[k]) + gap;
  }
  return out;
}

/** Which pill's slot the dragged pill is heading for — the one whose slot
 *  centre is nearest `draggedCentreX` — or null when that is its own slot.
 *  The answer is an id in `rects` order, which is what neighbourOffsets takes. */
export function nearestSlotId(
  rects: readonly PillRect[],
  draggedId: string,
  draggedCentreX: number,
  gap: number = PILL_GAP,
): string | null {
  const centres = slotCentres(rects, draggedId, gap);
  if (centres.length === 0) {
    // The pill in hand is not in the row — a drag from the All Sessions menu
    // onto the strip. It has no slot of its own, so the target is simply the
    // strip pill whose centre is nearest the cursor.
    let best: string | null = null;
    let bestDist = Infinity;
    for (const r of rects) {
      const d = Math.abs(draggedCentreX - (r.left + r.right) / 2);
      if (d < bestDist) { bestDist = d; best = r.id; }
    }
    return best;
  }
  let best = 0;
  for (let k = 1; k < centres.length; k++) {
    if (Math.abs(draggedCentreX - centres[k]) < Math.abs(draggedCentreX - centres[best])) best = k;
  }
  const from = rects.findIndex(r => r.id === draggedId);
  return best === from ? null : rects[best].id;
}

/** How early a neighbour gets out of the way, in px.
 *  - `margin`: the neighbour ahead yields when the pill's leading edge is this far
 *    short of its near edge. −12 is a 24px dot's centre, so a drop never travels
 *    more than half a dot and the end slot stays reachable.
 *  - `early`: a WIDE neighbour triggers at its centre minus this instead, so a dot
 *    does not send a long pill sliding the moment it touches it.
 *  - `deadband`: how far the cursor must come back to count as reversing, so a
 *    hand at rest does not flip direction every other frame. */
export const DRAG_TUNE = { margin: -12, early: 20, deadband: 4 };

/** The slot the pill in hand is heading for, given its current slot and direction.
 *  Only the neighbour AHEAD ever yields, so it cannot oscillate while the
 *  direction holds. A drag from All Sessions (not in the row) uses nearest.
 *  Returns the id occupying that slot in `rects` order, or null for its own slot. */
export function nextSlotId(
  rects: readonly PillRect[],
  draggedId: string,
  currentOverId: string | null,
  draggedCentreX: number,
  direction: -1 | 0 | 1,
  gap: number = PILL_GAP,
  tune: { margin: number; early: number } = DRAG_TUNE,
): string | null {
  const centres = slotCentres(rects, draggedId, gap);
  if (centres.length === 0) return nearestSlotId(rects, draggedId, draggedCentreX, gap);
  const from = rects.findIndex(r => r.id === draggedId);
  const others = rects.filter(r => r.id !== draggedId);
  let ins = currentOverId === null ? -1 : rects.findIndex(r => r.id === currentOverId);
  if (ins < 0) ins = from;
  // With the pill at position k, neighbour k sits just to its right at
  // centres[k] + w/2 + gap. Moving right it yields when the pill's leading edge
  // is `margin` short of it — a pill-centre line independent of the pill's own
  // width — but never before the neighbour's centre minus `early`.
  const lineRight = (k: number) =>
    centres[k] + Math.max(gap - tune.margin, (width(others[k]) + gap) / 2 - tune.early);
  // With the pill at position k+1, neighbour k sits just to its LEFT, ending at
  // centres[k] - w/2 + w_k. Moving left it yields when the pill's leading (left)
  // edge is `margin` short of that end, never before its centre plus `early`.
  const lineLeft = (k: number) =>
    centres[k] + Math.min(width(others[k]) + tune.margin, width(others[k]) / 2 + tune.early);
  if (direction > 0) {
    while (ins < others.length && draggedCentreX > lineRight(ins)) ins++;
  } else if (direction < 0) {
    while (ins > 0 && draggedCentreX < lineLeft(ins - 1)) ins--;
  }
  return ins === from ? null : rects[ins].id;
}

/** Where the pill in hand may be drawn: it rides the strip, never past the
 *  first pill's left edge or the last pill's right. `left` is the wanted left
 *  edge in client px, `width` the pill's settled width. */
export function clampFloatLeft(rects: readonly PillRect[], left: number, width: number): number {
  if (rects.length === 0) return left;
  const min = rects[0].left;
  const max = rects[rects.length - 1].right - width;
  return Math.min(max, Math.max(min, left));
}

/** Canonical from/to for `onReorderSessions`, which splices into the full
 *  sessions array. Null when either id is unknown — a session can close
 *  mid-drag, and reordering against a stale list is worse than not reordering. */
export function reorderIndices(
  sessionIds: readonly string[],
  fromId: string,
  toId: string,
): { from: number; to: number } | null {
  const from = sessionIds.indexOf(fromId);
  const to = sessionIds.indexOf(toId);
  if (from === -1 || to === -1) return null;
  return { from, to };
}

/** How far each pill slides to open the gap the dragged pill is heading for,
 *  in CSS px (negative = left). The dragged pill is absent from the map: it is
 *  positioned by the cursor, not by this.
 *
 *  Every pill between the dragged pill's origin and its target steps over by
 *  exactly the dragged pill's width (plus one gap), so the row never changes
 *  total width and the gap IS the insertion indicator. */
export function neighbourOffsets(
  rects: readonly PillRect[],
  draggedId: string,
  overId: string | null,
  gap: number = PILL_GAP,
): Map<string, number> {
  const out = new Map<string, number>();
  if (overId === null || overId === draggedId) return out;

  const from = rects.findIndex(r => r.id === draggedId);
  const to = rects.findIndex(r => r.id === overId);
  if (from === -1 || to === -1) return out;

  const shift = width(rects[from]) + gap;

  if (to > from) {
    // Dragging right: everything from just after the origin through the target
    // steps LEFT into the space the dragged pill vacated.
    for (let i = from + 1; i <= to; i++) out.set(rects[i].id, -shift);
  } else {
    for (let i = to; i < from; i++) out.set(rects[i].id, shift);
  }
  return out;
}

/** An x in the row AS DRAWN (transforms removed) mapped to the same place in the
 *  SETTLED row: linear between pill left edges, a plain shift beyond the ends.
 *  A drag usually starts while the row is still sliding after the press; without
 *  this, many dots would yield at once, ahead of anything visible. */
export function mapToSettled(
  now: readonly PillRect[],
  settled: readonly PillRect[],
  x: number,
): number {
  const settledLeft = new Map(settled.map((r) => [r.id, r.left]));
  const pairs = now
    .filter((r) => settledLeft.has(r.id))
    .map((r) => ({ from: r.left, to: settledLeft.get(r.id)! }))
    .sort((a, b) => a.from - b.from);
  if (pairs.length === 0) return x;
  if (x <= pairs[0].from) return x + (pairs[0].to - pairs[0].from);
  const last = pairs[pairs.length - 1];
  if (x >= last.from) return x + (last.to - last.from);
  for (let k = 0; k + 1 < pairs.length; k++) {
    const a = pairs[k], b = pairs[k + 1];
    if (x >= a.from && x <= b.from) {
      const t = b.from === a.from ? 0 : (x - a.from) / (b.from - a.from);
      return a.to + t * (b.to - a.to);
    }
  }
  return x;
}
