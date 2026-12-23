import { isAppleTouch } from './android-page';

// Which kind of press came last, and what a finger's hold is on.
let fingerLast = false;
if (typeof document !== 'undefined') {
  // Per press, never a media query: one computer can have a mouse and a touch screen.
  document.addEventListener('pointerdown', (e) => { fingerLast = e.pointerType === 'touch' || e.pointerType === 'pen'; }, { capture: true, passive: true });
}

export function lastPressWasTouch(): boolean {
  return fingerLast;
}

const TEXT_FIELD = 'input, textarea, [contenteditable]:not([contenteditable="false"])';
// Pressed as a whole, so a hold on one opens our menu even though its words could be selected.
const THING = 'a[href], img, [data-file-path], [data-cell]';

/** Apple's markers and menu appear for any selectable words, and no page can turn them off. So there the words are
 *  not selectable to the phone (globals.css), and the app selects and paints them. Needs CSS highlights (iOS 17.2). */
export function ownsSelection(): boolean {
  return isAppleTouch() && typeof CSS !== 'undefined' && 'highlights' in CSS;
}

/** Runs `read` with the words selectable for that moment: a browser reports unselectable words as an empty selection.
 *  The phone never sees it, because nothing is drawn before this returns. */
export function withSelectableWords<T>(read: () => T): T {
  if (!ownsSelection()) return read();
  const root = document.documentElement;
  delete root.dataset.ownSelection;
  try { return read(); } finally { root.dataset.ownSelection = ''; }
}

/** What a finger's hold is on: a typing box (the phone's own cursor and paste), words to select, or a whole thing. */
export function holdKind(target: Element): 'field' | 'words' | 'thing' {
  if (target.closest(TEXT_FIELD)) return 'field';
  if (target.closest(THING)) return 'thing';
  if (ownsSelection()) return target.closest('button, [role="button"], summary, .select-none') ? 'thing' : 'words';
  return getComputedStyle(target).userSelect === 'none' ? 'thing' : 'words';
}
