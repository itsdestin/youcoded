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
