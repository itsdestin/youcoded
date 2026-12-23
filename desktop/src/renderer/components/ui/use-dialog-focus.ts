// The keyboard's place while a popup is up: it moves in on open, Tab stays inside, and it returns to whatever
// opened the popup. Without it Tab walked the covered controls behind.
import { useCallback, useEffect, useRef } from 'react';
import { fingerSized } from '../../device';
import { isTypingTarget } from '../../utils/is-typing-target';

const TABBABLE = 'a[href], button, input, select, textarea, summary, iframe, [tabindex], [contenteditable="true"]';

function tabbable(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(TABBABLE)].filter((el) => el.tabIndex >= 0 && !el.hasAttribute('disabled')
    && !el.closest('[inert]') && (el.checkVisibility?.({ checkVisibilityCSS: true }) ?? true));
}

/** Returns the panel's ref. `external` is the caller's own ref to the same panel. */
export function useDialogFocus(open: boolean, isTop: () => boolean, external?: React.Ref<HTMLDivElement>) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  // Read while rendering: by the time an effect runs, a field's autoFocus has already moved focus in.
  const opener = useRef<HTMLElement | null>(null);
  const wasOpen = useRef(false);
  if (open !== wasOpen.current) {
    wasOpen.current = open;
    if (open) opener.current = document.activeElement as HTMLElement | null;
  }

  useEffect(() => {
    const panel = panelRef.current;
    if (!open || !panel) return;
    const back = opener.current;
    if (!panel.contains(document.activeElement)) panel.focus({ preventScroll: true });
    const onTab = (e: KeyboardEvent) => {
      if (e.key !== 'Tab' || e.defaultPrevented || e.ctrlKey || e.altKey || e.metaKey || !isTop()) return;
      const at = document.activeElement as HTMLElement | null;
      // A menu or list this popup opened is its own surface.
      if (at && at !== document.body && !panel.contains(at) && at.closest('.layer-surface, [role="menu"], [role="listbox"]')) return;
      const all = tabbable(panel);
      const inside = !!at && at !== panel && panel.contains(at);
      const wrap = !inside || at === (e.shiftKey ? all[0] : all[all.length - 1]);
      if (!wrap) return;
      e.preventDefault();
      ((e.shiftKey ? all[all.length - 1] : all[0]) ?? panel).focus();
    };
    window.addEventListener('keydown', onTab);
    return () => {
      window.removeEventListener('keydown', onTab);
      // After the panel has left the page (a re-run of this effect leaves it there).
      queueMicrotask(() => {
        if (panel.isConnected || !back?.isConnected) return;
        if (document.activeElement && document.activeElement !== document.body) return;
        // On a phone, focusing a text box again raises the keyboard.
        if (fingerSized() && isTypingTarget(back)) return;
        back.focus({ preventScroll: true });
      });
    };
  }, [open, isTop]);

  return useCallback((node: HTMLDivElement | null) => {
    panelRef.current = node;
    if (typeof external === 'function') external(node);
    else if (external) external.current = node;
  }, [external]);
}
