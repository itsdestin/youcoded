// The hover / press / focus treatment for chrome controls, in ONE place: inside a `bg-inset` pill the standard
// hover fill (`inset`) is invisible, so buttons that hand-copy classes drift. The ladder itself is
// styles/motion.css → "Hover and press: one ladder". Looks are checked on the before/after
// screenshot review.
import { FOCUS_RING } from '../ui/Button';

/** The UNSELECTED state of a control inside a `bg-inset` pill: caption buttons,
 *  Session files, Games, the chat/terminal toggles, ScreenBand's back button.
 *  A selected (accent-filled) control must NOT carry it — see motion.css. */
export const ON_INSET_CONTROL = `text-fg-dim on-inset-control ${FOCUS_RING}`;

/** An icon button sitting directly on the header band: Settings, Projects, a
 *  pinned page. Press comes from motion.css's `.hover\:bg-inset:active` rule. */
export const HEADER_ICON_BUTTON =
  `relative p-1 rounded-sm hover:bg-inset transition-colors shrink-0 text-fg-muted hover:text-fg ${FOCUS_RING}`;

/** A session pill's border + fill. `chip` is the look the ACTIVE pill and a hover-PEEKED dot wear; everything else
 *  is an expanded, unselected name. That branch's hover is COLOUR ONLY (the border is already there, transparent),
 *  so no pill changes width and the packer never hears of it. Off while a pill is in hand (`dragging` is STATE,
 *  session-strip-motion.md). Same ladder as the rest of the header. */
export function pillSurfaceClass(chip: boolean, dragging: boolean): string {
  if (chip) return 'border-edge bg-panel';
  return `border-transparent ${dragging ? '' : 'hover:border-edge-dim hover:bg-inset active:bg-edge'}`;
}
