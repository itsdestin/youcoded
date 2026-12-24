import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { OverlayPanel } from '../overlays/Overlay';
import { useEscClose } from '../../hooks/use-esc-close';
import { MenuIcon } from './menu-icons';
import type { MenuEntry } from './build-menu';
import { ScreenMark } from '../../shoot-mode';
import { placeMenu, visibleArea, type KeepClear } from './place-menu';
import { lastPressWasTouch } from '../../touch-press';

// The themed right-click menu: a .layer-surface popover (L4) portaled to <body>. The host owns
// entries and position; this owns look, edge flip, keyboard nav and dismissal.

// The tap's click arrives after the menu has gone, so this outlives the component.
function swallowNextClick(): void {
  const eat = (e: Event) => { e.preventDefault(); e.stopPropagation(); };
  window.addEventListener('click', eat, { capture: true, once: true });
  setTimeout(() => window.removeEventListener('click', eat, true), 400);
}

export function ContextMenu({
  x,
  y,
  entries,
  onClose,
  screen,
  anchor,
  closeIfAnchorGone = false,
  clear,
}: {
  x: number;
  y: number;
  entries: MenuEntry[];
  onClose: () => void;
  /** What was right-clicked. Only a scroll that moves it closes the menu. */
  anchor?: Node;
  /** Once `anchor` has left the page, close on ANY scroll. Opt-in (the selection menu): a
   *  streaming reply may redraw what was right-clicked, and chat scroll must not close that. */
  closeIfAnchorGone?: boolean;
  /** A finger's selection and its drag markers, for the menu to stay off. */
  clear?: KeepClear;
  /** Photo-only build: names the mark when `shoot` opened this menu. */
  screen?: string;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const menuElRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });

  // Indices of focusable (enabled) items, for arrow-key navigation.
  const enabledIndices = useMemo(
    () => entries.map((e, i) => (e.type === 'item' && !e.disabled ? i : -1)).filter((i) => i >= 0),
    [entries],
  );
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);

  // Flip left / up when the menu would overflow what can be seen (edges, a phone's keyboard).
  useLayoutEffect(() => {
    const el = panelRef.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    setPos(placeMenu({ x, y }, { width, height }, visibleArea(), clear));
  }, [x, y, entries, clear]);

  const touch = lastPressWasTouch();

  // Over a text box, don't take focus. WHY: many boxes treat blur as "done" (rename closes,
  // settings save) before Paste could run. So arrows move the caret there, not the highlight.
  const fieldOwnsFocus = anchor instanceof Element && !!anchor.closest('input, textarea, [contenteditable="true"]');

  // Elsewhere focus the CONTAINER for arrow keys, so nothing looks pre-selected.
  useEffect(() => {
    if (!fieldOwnsFocus) menuElRef.current?.focus();
  }, [fieldOwnsFocus]);

  // A long list opens at its chosen row.
  useEffect(() => {
    const at = entries.findIndex((e) => e.type === 'item' && e.current);
    if (at >= 0) itemRefs.current[at]?.scrollIntoView?.({ block: 'center' });
  }, [entries]);

  useEscClose(true, onClose);

  // Listeners attach after paint, so the opening right-click can't close the menu.
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (panelRef.current?.contains(e.target as Node)) return;
      onClose();
      // A finger's tap outside only puts the menu away; a mouse's click also lands, as it always has.
      if (!lastPressWasTouch()) return;
      e.preventDefault();
      e.stopPropagation();
      swallowNextClick();
    };
    // Only scrolls that move what was right-clicked: the chat auto-scrolling beside a file must
    // not close it (a page scroll contains everything and still does).
    const onScroll = (e: Event) => {
      // Scrolling a long menu's own rows is not the page moving.
      if (e.target instanceof Node && panelRef.current?.contains(e.target)) return;
      if (!anchor || (closeIfAnchorGone && !anchor.isConnected) || !(e.target instanceof Node) || e.target.contains(anchor)) onClose();
    };
    // Over a text box, typing means the person moved on: close before Paste acts on stale state.
    const onKey = () => { if (fieldOwnsFocus) onClose(); };
    window.addEventListener('mousedown', onDown, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onClose);
    window.addEventListener('blur', onClose);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onClose);
      window.removeEventListener('blur', onClose);
    };
  }, [onClose, anchor, fieldOwnsFocus, closeIfAnchorGone]);

  const run = (entry: MenuEntry) => {
    if (entry.type !== 'item' || entry.disabled) return;
    // Close first so the action's focus/selection changes don't fight the open menu.
    onClose();
    void entry.run();
  };

  const moveFocus = (dir: 1 | -1) => {
    if (enabledIndices.length === 0) return;
    const active = document.activeElement;
    const current = enabledIndices.findIndex((i) => itemRefs.current[i] === active);
    const next = current === -1 ? (dir === 1 ? 0 : enabledIndices.length - 1) : (current + dir + enabledIndices.length) % enabledIndices.length;
    itemRefs.current[enabledIndices[next]]?.focus();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        moveFocus(1);
        break;
      case 'ArrowUp':
        e.preventDefault();
        moveFocus(-1);
        break;
      case 'Home':
        e.preventDefault();
        itemRefs.current[enabledIndices[0]]?.focus();
        break;
      case 'End':
        e.preventDefault();
        itemRefs.current[enabledIndices[enabledIndices.length - 1]]?.focus();
        break;
      default:
        break;
    }
  };

  return createPortal(
    <OverlayPanel
      ref={panelRef}
      layer={4}
      className="fixed select-none"
      style={{ left: pos.left, top: pos.top, minWidth: 200, borderRadius: 'var(--radius-lg)' }}
    >
      {screen && <ScreenMark name={screen} />}
      {/* Keys on this inner div: OverlayPanel's props don't include onKeyDown. Over a text box,
          preventDefault on mousedown so pressing an item doesn't blur the box. */}
      <div ref={menuElRef} role="menu" tabIndex={-1} className="p-1 outline-none overflow-y-auto scroll-mask" style={{ maxHeight: '60vh' }} onKeyDown={onKeyDown} onMouseDown={fieldOwnsFocus ? (e) => e.preventDefault() : undefined}>
      {entries.map((entry, i) => {
        if (entry.type === 'sep') {
          return <div key={`sep-${i}`} className="h-px my-1 mx-1.5" style={{ background: 'var(--edge-dim)' }} role="separator" />;
        }
        return (
          <button
            key={entry.id}
            ref={(el) => {
              itemRefs.current[i] = el;
            }}
            type="button"
            role="menuitem"
            disabled={entry.disabled}
            aria-disabled={entry.disabled || undefined}
            tabIndex={-1}
            onClick={() => run(entry)}
            className={[
              'flex items-center gap-2.5 w-full text-left px-2.5 py-1.5 rounded-md text-2xs coarse-roomy',
              entry.disabled
                ? 'opacity-50 cursor-not-allowed'
                : entry.primary
                  ? 'text-fg font-medium hover:bg-inset focus:bg-inset'
                  : 'text-fg-2 hover:bg-inset focus:bg-inset',
            ].join(' ')}
          >
            <span
              className={entry.primary && !entry.disabled ? '' : 'text-fg-muted'}
              style={entry.primary && !entry.disabled ? { color: 'var(--accent)' } : undefined}
            >
              <MenuIcon name={entry.icon} />
            </span>
            <span className="flex-1 truncate">{entry.label}</span>
            {entry.kbd && !touch && <span className="text-fg-muted text-3xs tracking-wide">{entry.kbd}</span>}
          </button>
        );
      })}
      </div>
    </OverlayPanel>,
    document.body,
  );
}
