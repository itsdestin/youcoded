// The session pill's name label: how wide it may get and how it gets there.
//
// The label is a clipping box around a name laid out ONCE at full width
// (.session-pill__name in globals.css). Only the box's `max-width` animates,
// between two NUMBERS (the strip's measurement): animating the text would
// re-ellipsise every frame, and `maxWidth: undefined` would snap. Clipped text
// is faded by a mask, as Chrome fades a tab title.
import type React from 'react';

/** How wide a name may get when it shows ONLY because you are pointing at it.
 *  Not a cap on pills the packer expanded (it measured room for the full name)
 *  or on the active pill. */
export const HOVER_CAP_PX = 120;

/** Trailing room inside the label box past the text, which the fade mask fades
 *  over. Must match `.session-pill__name`'s padding-right and mask stop in
 *  globals.css (pinned by animation-frame-budget.test.ts). It is also the
 *  pill's right padding. */
export const LABEL_TAIL_PX = 7;

/** Extra px past text + tail: canvas and layout can differ by a fraction, and a
 *  box one px too narrow fades the last letter. */
export const LABEL_SLACK_PX = 2;

export interface LabelStyleInput {
  /** The name is meant to be visible at all (hovered, pack-expanded, or active). */
  showName: boolean;
  isActive: boolean;
  /** `pack.expanded.has(id)` — the packer decided this pill shows its name. */
  packExpanded: boolean;
  /** True only inside the short window armed by a change of active session id. */
  animateExpand: boolean;
  /** The name's measured text width in px — the same canvas measurement the
   *  packer budgets with, so the box opens to exactly the room reserved. */
  nameWidth: number;
  /** Hover peek only: px free beside the packed row. The packer reserves no room
   *  for a peek, so a wider one would squeeze the active pill's name.
   *  Absent = unlimited (tests). */
  room?: number;
}

// Never animate width-like properties on an overshoot curve: every sibling
// re-lays-out each frame, so the whole row overshoots and returns.
// Guard: pill-label-style.test.ts.
const REVEAL_TRANSITION =
  'max-width var(--dur-reveal) var(--ease-reveal), opacity var(--dur-hover) var(--ease-reveal)';

/** The pixel width the label box opens to for this pill. Exported so the
 *  badge can wait for exactly this reveal (SessionStrip) and tests can pin it. */
export function labelTargetWidth(input: Pick<LabelStyleInput, 'isActive' | 'packExpanded' | 'nameWidth' | 'room'>): number {
  const { isActive, packExpanded, nameWidth, room } = input;
  // Capped only when the name is a HOVER PEEK — neither the active pill nor
  // one the packer measured room for. See HOVER_CAP_PX, and `room`.
  const hoverPeek = !isActive && !packExpanded;
  const natural = Math.ceil(nameWidth) + LABEL_TAIL_PX + LABEL_SLACK_PX;
  return hoverPeek ? Math.max(0, Math.min(natural, HOVER_CAP_PX, room ?? Infinity)) : natural;
}

export function pillLabelStyle(input: LabelStyleInput): React.CSSProperties {
  const { showName, packExpanded, animateExpand } = input;

  // `none` stops every pill sliding when the packer reruns. The active pill is
  // always pack-expanded, so the armed window is what lets the clicked one move.
  const transition = packExpanded && !animateExpand ? 'none' : REVEAL_TRANSITION;

  return {
    maxWidth: showName ? `${labelTargetWidth(input)}px` : '0px',
    opacity: showName ? 1 : 0,
    transition,
  };
}
