// The keyboard's place while a popup is up: it moves in on open, Tab stays inside, and a keyboard user is returned to
// whatever opened it. Without it Tab walked the covered controls behind.
import { useCallback, useEffect, useRef } from 'react';
import { fingerSized } from '../../device';
import { isTypingTarget } from '../../utils/is-typing-target';
import { lastInputWasPointer } from '../../utils/input-modality';

const TABBABLE = 'a[href], button, input, select, textarea, summary, iframe, [tabindex], [contenteditable="true"]';

function tabbable(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(TABBABLE)].filter((el) => el.tabIndex >= 0 && !el.hasAttribute('disabled')
    && !el.closest('[inert]') && (el.checkVisibility?.({ checkVisibilityCSS: true }) ?? true));
}

/** For what replaces the control just pressed: a keyboard user lands in it, not on the bare page. A stable ref. */
export function takeDroppedFocus(node: HTMLElement | null) {
  if (!node || lastInputWasPointer()) return;
  const at = document.activeElement;
  if (!at || at === document.body) tabbable(node)[0]?.focus({ preventScroll: true });
}

/** Returns the panel's ref. `external` is the caller's own ref to the same panel. `keyboardOnly`: a menu or
 *  drawer, which a mouse or finger opens without moving focus; the keyboard lands on its first control. */
export function useDialogFocus(open: boolean, isTop: () => boolean, external?: React.Ref<HTMLDivElement>, keyboardOnly = false) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  // Read while rendering: by the time an effect runs, a field's autoFocus has already moved focus in.
  const opener = useRef<HTMLElement | null>(null);
  const wasOpen = useRef(false);
  const openedByPointer = useRef(false);
  if (open !== wasOpen.current) {
    wasOpen.current = open;
    if (open) {
      opener.current = document.activeElement as HTMLElement | null;
      openedByPointer.current = lastInputWasPointer();
    }
  }

  useEffect(() => {
    const panel = panelRef.current;
    if (!open || !panel || (keyboardOnly && openedByPointer.current)) return;
    const back = opener.current;
    // Not the menu's own box: a letter typed at a plain box jumps to the message box behind.
    if (!panel.contains(document.activeElement)) ((keyboardOnly && tabbable(panel)[0]) || panel).focus({ preventScroll: true });
    const onTab = (e: KeyboardEvent) => {
      if (e.key !== 'Tab' || e.defaultPrevented || e.ctrlKey || e.altKey || e.metaKey || !isTop()) return;
      const at = document.activeElement as HTMLElement | null;
      // A floating card covers nothing: Tab pressed outside it stays the page's own.
      if (panel.hasAttribute('data-floating-card') && !panel.contains(at)) return;
      // A menu or list this popup opened is its own surface.
      if (at && at !== document.body && !panel.contains(at) && at.closest('.layer-surface, [role="menu"], [role="listbox"]')) return;
      // The tour's bubble covers nothing and stays usable over a popup, so it is part of the same Tab round.
      const bubble = document.querySelector<HTMLElement>('[data-guide-bubble]');
      const own = tabbable(panel);
      const all = bubble ? [...own, ...tabbable(bubble)] : own;
      const i = at ? all.indexOf(at) : -1;
      const inside = !!at && at !== panel && (panel.contains(at) || i >= 0);
      const wrap = !inside || at === (e.shiftKey ? all[0] : all[all.length - 1]);
      // Between the popup and the bubble the page's own order would walk the controls behind.
      const crosses = !!bubble && i >= 0 && at === (e.shiftKey ? all[own.length] : own[own.length - 1]);
      if (!wrap && !crosses) return;
      e.preventDefault();
      const next = wrap ? (e.shiftKey ? all[all.length - 1] : all[0]) : all[e.shiftKey ? i - 1 : i + 1];
      (next ?? panel).focus();
    };
    window.addEventListener('keydown', onTab);
    return () => {
      window.removeEventListener('keydown', onTab);
      // After the panel has left the page (a re-run of this effect leaves it there).
      queueMicrotask(() => {
        // A drawer closes by going inert and stays in the page.
        if ((panel.isConnected && !panel.closest('[inert]')) || !back?.isConnected) return;
        const at = document.activeElement;
        if (at && at !== document.body && !panel.contains(at)) return;
        if (isTypingTarget(back)) {
          // On a phone, focusing a text box again raises the keyboard.
          if (fingerSized()) return;
        // WHY: a button given focus back after a mouse click swallows the next words typed, and Space reopens
        // the popup. With the focus left alone, typing goes to the message box as before.
        } else if (openedByPointer.current || lastInputWasPointer()) return;
        back.focus({ preventScroll: true });
      });
    };
  }, [open, isTop, keyboardOnly]);

  return useCallback((node: HTMLDivElement | null) => {
    panelRef.current = node;
    if (typeof external === 'function') external(node);
    else if (external) external.current = node;
  }, [external]);
}
