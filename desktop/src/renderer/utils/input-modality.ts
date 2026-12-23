// Is the person using the keyboard, or the mouse/finger? A clicked button keeps focus, so "a button is focused" alone
// does not mean they walked there with Tab. (:focus-visible cannot answer: it flips on the next key press.)
let pointerLast = false;
let pointerFocus = false;

if (typeof window !== 'undefined') {
  window.addEventListener('pointerdown', () => { pointerLast = true; pointerFocus = true; }, true);
  window.addEventListener('keydown', (e) => { if (!['Shift', 'Control', 'Alt', 'Meta'].includes(e.key)) pointerLast = false; }, true);
  window.addEventListener('focusin', () => { pointerFocus = pointerLast; }, true);
}

/** The most recent press was a mouse, finger or pen. */
export const lastInputWasPointer = (): boolean => pointerLast;
/** Focus is where a click put it, or the mouse has been used since. */
export const focusCameFromPointer = (): boolean => pointerFocus;
