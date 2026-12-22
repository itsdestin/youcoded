// iPhone: a tap on the conversation closes the keyboard (the app removes iOS's "Done" bar, so there was no other way).
import { useEffect, type RefObject } from 'react';
import { phoneOs } from '../android-page';
import { isTypingTarget } from '../utils/is-typing-target';

/** A tap on a control, or during a text selection, keeps it: Send must not lose the keyboard. */
export function shouldDismissKeyboard(target: Element | null, active: Element | null, selectionCollapsed: boolean): boolean {
  if (!target || !active || !isTypingTarget(active)) return false;
  if (!selectionCollapsed) return false;
  if (isTypingTarget(target)) return false;
  return !target.closest('a, button, input, textarea, select, summary, label, [role="button"], [role="link"], [role="menuitem"], [contenteditable="true"], [tabindex]:not([tabindex="-1"])');
}

export function useTapOutsideClosesKeyboard(ref: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    if (phoneOs() !== 'ios') return;
    // On document: the conversation may not be drawn yet.
    const onClick = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) return;
      const active = document.activeElement;
      if (shouldDismissKeyboard(e.target as Element | null, active, window.getSelection()?.isCollapsed ?? true)) (active as HTMLElement).blur();
    };
    document.addEventListener('click', onClick);
    return () => document.removeEventListener('click', onClick);
  }, [ref]);
}
