// The one way Enter confirms a popup (`<Dialog onEnter>`; tests/enter-to-confirm-authority.test.ts). Not for: a focused
// control (it answers Enter itself), typing, a covered popup (isTop), or a handled, repeated, IME or modified Enter.
import { useEffect, useRef } from 'react';
import { isTypingTarget } from '../utils/is-typing-target';

const OWNS_ENTER = 'button, a[href], select, summary, [role="button"], [role="switch"], [role="checkbox"], [role="radio"], [role="menuitem"], [role="option"], [role="tab"], [role="link"], [contenteditable="true"]';

function isConfirmEnter(e: KeyboardEvent): boolean {
  if (e.key !== 'Enter' || e.defaultPrevented || e.repeat || e.isComposing) return false;
  if (e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return false;
  const el = e.target instanceof Element ? e.target : null;
  if (el && (isTypingTarget(el) || el.closest(OWNS_ENTER))) return false;
  return true;
}

export function useEnterToConfirm(active: boolean, isTop: () => boolean, onEnter: (() => void) | undefined): void {
  // Latest handler without re-subscribing.
  const ref = useRef(onEnter);
  useEffect(() => { ref.current = onEnter; });
  const enabled = active && !!onEnter;
  useEffect(() => {
    if (!enabled) return;
    const handler = (e: KeyboardEvent) => {
      if (!isConfirmEnter(e) || !isTop()) return;
      e.preventDefault();
      ref.current?.();
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [enabled, isTop]);
}
