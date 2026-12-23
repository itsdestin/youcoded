// Which kind of press came last, and whether a finger's hold belongs to the phone or to our menu.
let fingerLast = false;
if (typeof document !== 'undefined') {
  // Per press, never a media query: one computer can have a mouse and a touch screen.
  document.addEventListener('pointerdown', (e) => { fingerLast = e.pointerType === 'touch' || e.pointerType === 'pen'; }, { capture: true, passive: true });
}

export function lastPressWasTouch(): boolean {
  return fingerLast;
}

export const TEXT_FIELD = 'input, textarea, [contenteditable]:not([contenteditable="false"])';
// Pressed as a whole, so a hold on one opens our menu even though its words could be selected.
const THING = 'a[href], img, [data-file-path], [data-cell]';

/** A hold here is the phone's: it selects the word (or places the cursor) and shows its own Cut/Copy/Paste. */
export function isPhoneTextHold(target: Element): boolean {
  if (target.closest(TEXT_FIELD)) return true;
  if (target.closest(THING)) return false;
  return getComputedStyle(target).userSelect !== 'none';
}
