// ONE answer to "is the user typing here?" for every window-level key handler. Tag checks miss the CodeMirror editor (a
// contenteditable DIV), where a stray key could reach a permission prompt.
export function isTypingTarget(el: Element | null | undefined): boolean {
  const h = el as HTMLElement | null;
  if (!h) return false;
  const tag = h.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA') return true;
  if (h.isContentEditable) return true;
  // closest(): editor gutters and panels; [data-keyboard-owner] surfaces send every key on.
  return !!h.closest?.('.cm-editor, [data-keyboard-owner]');
}

/** A control or composite widget with its own keyboard behaviour: Enter and arrows aimed at it are its own, so
 *  window-level listeners (the message box's auto-focus, the answer cards) leave them alone. */
export function isInteractiveTarget(el: Element | null | undefined): boolean {
  // `?.`: a key pressed with nothing focused can arrive with the window as its target, which has no closest().
  return !!el?.closest?.(
    'button, a[href], input, textarea, select, summary, [role="application"], [role="button"], [role="link"], [role="menu"], [role="menuitem"], [role="listbox"], [role="option"], [role="checkbox"], [role="radio"], [role="switch"], [role="tab"]',
  );
}

/** For a card's own text box: Esc with words in it leaves the box. Unhandled, the chat reads it as "stop the reply",
 *  which cancels the question and throws the words away. */
export function keepTypedTextOnEsc(e: { key: string; currentTarget: HTMLInputElement | HTMLTextAreaElement; preventDefault: () => void }): void {
  if (e.key !== 'Escape' || !e.currentTarget.value) return;
  e.preventDefault();
  e.currentTarget.blur();
}
