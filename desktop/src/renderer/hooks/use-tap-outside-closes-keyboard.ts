// On the iPhone, a tap on the conversation puts the keyboard away.
// WHY: the app removes iOS's own "Done" bar above the keyboard (AppWebView.hideInputAccessoryBar) and iOS never closes
// a keyboard because of a tap on a plain area, so there was no visible way to put it away. Android has its own hide key.
import { useEffect, type RefObject } from 'react';
import { phoneOs } from '../android-page';
import { isTypingTarget } from '../utils/is-typing-target';

/** True when a tap on `target` should close the keyboard that `active` holds open. A tap on a control (button, link,
 *  field, anything pressable) or while text is being selected is left alone: Send must not lose the keyboard. */
export function shouldDismissKeyboard(target: Element | null, active: Element | null, selectionCollapsed: boolean): boolean {
  if (!target || !active || !isTypingTarget(active)) return false;
  if (!selectionCollapsed) return false;
  if (isTypingTarget(target)) return false;
  return !target.closest('a, button, input, textarea, select, summary, label, [role="button"], [role="link"], [role="menuitem"], [contenteditable="true"], [tabindex]:not([tabindex="-1"])');
}

export function useTapOutsideClosesKeyboard(ref: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    if (phoneOs() !== 'ios') return;
    // WHY on document, not on the element: the conversation may not be drawn yet when this effect runs.
    const onClick = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) return;
      const active = document.activeElement;
      if (shouldDismissKeyboard(e.target as Element | null, active, window.getSelection()?.isCollapsed ?? true)) (active as HTMLElement).blur();
    };
    document.addEventListener('click', onClick);
    return () => document.removeEventListener('click', onClick);
  }, [ref]);
}
