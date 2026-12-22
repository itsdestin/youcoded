/** The one field surface for every text entry (TextInput, Textarea, Select trigger). */

import { mergeClasses } from './Button';

/** Separate so InputGroup can put it on a wrapper. --edge-card outlines alike on every theme. */
export const FIELD_SURFACE = 'bg-inset border border-edge-card rounded-lg';

export const FIELD_TEXT = 'text-fg placeholder:text-fg-muted';

/** Focus is a border colour, never a ring. */
export const FIELD =
  `${FIELD_SURFACE} ${FIELD_TEXT} ` +
  'focus:outline-none focus:border-accent ' +
  'disabled:opacity-50 disabled:cursor-not-allowed';

/** Hover and press for a field that is a BUTTON. Text inputs do not take this. */
export const FIELD_TRIGGER_STATES = 'cursor-pointer transition-colors hover:border-fg-muted active:border-fg-dim';

export type FieldSize = 'sm' | 'md';

export const FIELD_SIZE: Record<FieldSize, string> = {
  md: 'text-xs px-3 py-2',
  sm: 'text-2xs px-2.5 py-1.5',
};

export function fieldClasses(size: FieldSize = 'md', className = ''): string {
  // mergeClasses: competing utilities resolve by CSS order, so a caller's `px-4` would
  // otherwise work by luck.
  return mergeClasses([FIELD, FIELD_SIZE[size]].join(' '), className).trim();
}
