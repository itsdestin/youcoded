// Shared plumbing for a button-anchored dropdown: position (measured once per open, clamped
// to the viewport), outside-dismiss in the CAPTURE phase (content underneath stops
// propagation) and Escape.

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useEscClose } from './use-esc-close';

const EDGE_MARGIN = 8;

export interface AnchoredMenu<T extends HTMLElement> {
  open: boolean;
  setOpen: (v: boolean) => void;
  toggle: () => void;
  anchorRef: React.RefObject<T | null>;
  menuRef: React.RefObject<HTMLDivElement | null>;
  /** null until measured; render the menu only once set. */
  pos: { top: number; left: number } | null;
  /** Wraps an item's handler to also close the menu. */
  choose: (fn: () => void) => () => void;
}

export function useAnchoredMenu<T extends HTMLElement>(
  width: number,
  align: 'left' | 'right' = 'left',
): AnchoredMenu<T> {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const anchorRef = useRef<T | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    if (!open) { setPos(null); return; }
    const r = anchorRef.current?.getBoundingClientRect();
    if (!r) return;
    const raw = align === 'right' ? r.right - width : r.left;
    const left = Math.min(raw, window.innerWidth - width - EDGE_MARGIN);
    setPos({ top: r.bottom + 4, left: Math.max(EDGE_MARGIN, left) });
  }, [open, width, align]);

  // Android's Back only dismisses what is on the Esc stack.
  useEscClose(open, () => setOpen(false));

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (menuRef.current?.contains(t) || anchorRef.current?.contains(t)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      // stopPropagation, or one Escape also closes the overlay behind.
      if (e.key === 'Escape') { e.stopPropagation(); setOpen(false); }
    };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [open]);

  const toggle = useCallback(() => setOpen(o => !o), []);
  const choose = useCallback((fn: () => void) => () => { setOpen(false); fn(); }, []);

  return { open, setOpen, toggle, anchorRef, menuRef, pos, choose };
}
