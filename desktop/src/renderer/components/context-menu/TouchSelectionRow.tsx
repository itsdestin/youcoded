import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { OverlayPanel } from '../overlays/Overlay';
import { lastPressWasTouch, TEXT_FIELD } from '../../touch-press';
import { buildContextMenu, type MenuEntry } from './build-menu';
import { MenuIcon } from './menu-icons';
import { visibleArea } from './place-menu';

// A finger's selection gets no mouseup, so this waits for it to hold still.
const SETTLE_MS = 250;
const GAP = 6;
// The phone's own bar already offers these, and works where the page's clipboard can't (plain http).
const PHONE_DOES = new Set(['cut', 'copy', 'paste']);
const SURFACES = '.chat-scroll, [data-conversation-id], [data-artifact-viewer]';
const SHORT: Record<string, string> = { ask: 'Ask about this', comment: 'Comment' };

type Item = Extract<MenuEntry, { type: 'item' }>;
type Row = { items: Item[]; bottom: number };

function rowForSelection(): Row | null {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed || !sel.toString().trim()) return null;
  const node = sel.getRangeAt(0).startContainer;
  const el = node instanceof Element ? node : node.parentElement;
  const surface = el?.closest(SURFACES);
  if (!el || !surface || el.closest(TEXT_FIELD)) return null;
  // The phone's "Select all" takes the whole screen; ours names what it takes.
  const whole = el.closest('[data-artifact-viewer]') ? 'Whole file' : 'Whole message';
  const items = (buildContextMenu(el as HTMLElement) ?? []).filter((e): e is Item => e.type === 'item' && !e.disabled && !PHONE_DOES.has(e.id))
    .map((e) => ({ ...e, label: e.id === 'select-all' ? whole : SHORT[e.id] ?? e.label }));
  if (!items.length) return null;
  // Over the quick chips and just above the message box: the one strip near a chat with no words to select.
  const box = surface.classList.contains('chat-scroll') ? document.querySelector('.input-bar-textarea')?.closest('form') : null;
  const area = visibleArea();
  const edge = Math.min(box?.getBoundingClientRect().top ?? surface.getBoundingClientRect().bottom, area.top + area.height);
  return { items, bottom: Math.max(GAP, window.innerHeight - edge + GAP) };
}

/** The app's own actions for a finger's selection. Docked, never beside the words: the phone draws its
 *  drag handles and its own bar there, and anything near them is under the finger that drags.
 *  It only reads the selection: changing one from code takes the phone's handles away. */
export function TouchSelectionRow() {
  const [row, setRow] = useState<Row | null>(null);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const update = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      if (window.getSelection()?.isCollapsed !== false || !lastPressWasTouch()) { setRow(null); return; }
      timer = setTimeout(() => { timer = null; setRow(rowForSelection()); }, SETTLE_MS);
    };
    document.addEventListener('selectionchange', update);
    window.addEventListener('resize', update);
    return () => {
      if (timer) clearTimeout(timer);
      document.removeEventListener('selectionchange', update);
      window.removeEventListener('resize', update);
    };
  }, []);

  if (!row) return null;
  return createPortal(
    <div className="fixed inset-x-2 flex justify-center pointer-events-none" style={{ bottom: row.bottom, zIndex: 100 }}>
      <OverlayPanel layer={4} className="pointer-events-auto select-none max-w-full" style={{ borderRadius: 'var(--radius-lg)' }}>
        {/* preventDefault: a press here must not drop the selection it acts on. */}
        <div role="menu" aria-label="Selected text" className="scroll-mask-x flex p-1 overflow-x-auto scrollbar-none" onMouseDown={(e) => e.preventDefault()}>
          {row.items.map((item) => (
            <button key={item.id} type="button" role="menuitem" tabIndex={-1}
              onClick={() => { void item.run(); if (item.id !== 'select-all') { window.getSelection()?.removeAllRanges(); setRow(null); } }}
              className={`flex shrink-0 items-center gap-2 px-2.5 py-1.5 rounded-md text-2xs coarse-roomy whitespace-nowrap active:bg-inset ${item.primary ? 'text-fg font-medium' : 'text-fg-2'}`}>
              <span className={item.primary ? '' : 'text-fg-muted'} style={item.primary ? { color: 'var(--accent)' } : undefined}><MenuIcon name={item.icon} /></span>
              {item.label}
            </button>
          ))}
        </div>
      </OverlayPanel>
    </div>,
    document.body,
  );
}
