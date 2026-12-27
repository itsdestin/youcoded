import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useEscClose } from '../../hooks/use-esc-close';

/**
 * The small menu under its trigger (status pill, account chip): no scrim; closes on outside
 * press, Escape (the app's Escape stack) and on choose; arrow/Home/End keys; focus returns to
 * the trigger. Not for long or searchable lists (Select, the model picker), nor for menus at a
 * screen edge (hooks/useAnchoredMenu). The caller owns `open` and the trigger's toggle.
 */

// WHY two sides (Mesh device menu, watching deck 2 T-3): a chip at the foot of the window (the status bar) has no room below it, so its menu opens ABOVE it, as the model picker does.
// Every existing menu keeps hanging under its trigger (the default).
const MENU = 'layer-surface rounded-md p-1.5 text-xs shadow-md';
const ITEM = 'w-full text-left px-2 py-1.5 rounded text-fg-2 hover:text-fg hover:bg-inset focus:outline-none focus-visible:text-fg focus-visible:bg-inset disabled:opacity-40 transition-colors';
const ITEMS = '[role="menuitem"]:not(:disabled), [role="menuitemradio"]:not(:disabled)';

/** A menu opened near the foot of a scrolling popup hung past its edge, so its last rows were cut off (UX
 *  review U4). This scrolls that popup just far enough to show the whole menu.
 *  WHY not `scrollIntoView`: it also shifts ancestors that hide their overflow (the app shell), which never
 *  scroll back. Only the nearest area the person can scroll themselves is moved. Runs once per open. */
function revealInScroller(menu: HTMLElement | null): void {
  if (!menu || typeof getComputedStyle !== 'function') return;
  for (let el = menu.parentElement; el; el = el.parentElement) {
    const flow = getComputedStyle(el).overflowY;
    if (flow !== 'auto' && flow !== 'scroll') continue;
    const over = menu.getBoundingClientRect().bottom - el.getBoundingClientRect().bottom;
    if (over > 0) el.scrollTop += over + 8;
    return;
  }
}

/** Puts an upward menu, which is drawn in the page body, above its trigger and inside the window. */
function placeAbove(menu: HTMLElement, trigger: DOMRect, align: 'left' | 'right'): void {
  const left = align === 'right' ? trigger.right - menu.offsetWidth : trigger.left;
  menu.style.left = `${Math.max(8, Math.min(left, window.innerWidth - menu.offsetWidth - 8))}px`;
  menu.style.bottom = `${window.innerHeight - trigger.top + 4}px`;
  menu.style.maxHeight = `${Math.max(0, trigger.top - 12)}px`;
}

/** Closes the menu after an item's own action (and gives focus back to the trigger). */
const ChooseContext = createContext<(fn: () => void) => void>((fn) => fn());

interface MenuProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Should toggle `open` on click. */
  trigger: ReactNode;
  align?: 'left' | 'right';
  /** Which side of the trigger it opens on: under it (default) or above it (a chip at the foot of the window). */
  side?: 'down' | 'up';
  /** The menu's name for a screen reader, e.g. "Your status". */
  label: string;
  className?: string;
  children: ReactNode;
}

export function Menu({ open, onOpenChange, trigger, align = 'left', side = 'down', label, className = '', children }: MenuProps) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const items = () => [...(menuRef.current?.querySelectorAll<HTMLElement>(ITEMS) ?? [])];
  const trig = () => wrapRef.current?.querySelector<HTMLElement>('button, [tabindex]') ?? null;
  // So closing hands focus back only to someone who was in the menu.
  const focusInside = () => !!menuRef.current?.contains(document.activeElement);
  const close = useCallback((restore: boolean) => {
    onOpenChange(false);
    if (restore) trig()?.focus();
  }, [onOpenChange]);

  // mousedown, so the menu is gone before the pressed thing reacts.
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => { if (wrapRef.current && !wrapRef.current.contains(e.target as Node) && !menuRef.current?.contains(e.target as Node)) onOpenChange(false); };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [open, onOpenChange]);
  // An upward menu does not move with its trigger, so it closes when the row scrolls or the window changes.
  useEffect(() => {
    if (!open || side !== 'up') return;
    const moved = (e: Event) => { if (!menuRef.current?.contains(e.target as Node)) onOpenChange(false); };
    const resized = () => onOpenChange(false);
    // (capture: the scroll of a row does not bubble)
    document.addEventListener('scroll', moved, true);
    window.addEventListener('resize', resized);
    return () => { document.removeEventListener('scroll', moved, true); window.removeEventListener('resize', resized); };
  }, [open, side, onOpenChange]);
  // Declared before the focus effect below: the menu is placed before anything in it takes focus.
  useLayoutEffect(() => {
    const t = trig();
    if (open && side === 'up' && menuRef.current && t) placeAbove(menuRef.current, t.getBoundingClientRect(), align);
  });
  useEscClose(open, () => close(focusInside()));

  // Opened from the trigger: focus the chosen item (else first).
  const wasOpen = useRef(open);
  useLayoutEffect(() => {
    if (open && !wasOpen.current) {
      const t = trig();
      if (t && document.activeElement === t) {
        const all = items();
        (all.find((el) => el.getAttribute('aria-checked') === 'true') ?? all[0])?.focus({ preventScroll: true });
      }
      if (side === 'down') revealInScroller(menuRef.current);
    }
    wasOpen.current = open;
  }, [open]);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const inMenu = menuRef.current?.contains(e.target as Node);
    if (!inMenu) {
      if (!open && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) { e.preventDefault(); onOpenChange(true); }
      return;
    }
    const all = items();
    if (!all.length) return;
    const at = all.indexOf(document.activeElement as HTMLElement);
    const go = (i: number) => { e.preventDefault(); all[(i + all.length) % all.length].focus(); };
    if (e.key === 'ArrowDown') go(at + 1);
    else if (e.key === 'ArrowUp') go(at < 0 ? all.length - 1 : at - 1);
    else if (e.key === 'Home') go(0);
    else if (e.key === 'End') go(all.length - 1);
    // (from a menu drawn in the body, Tab would go on from the end of the page: it goes on from the trigger instead)
    else if (e.key === 'Tab') { if (side === 'up') trig()?.focus(); onOpenChange(false); }
  };

  const choose = useCallback((fn: () => void) => { const back = focusInside(); fn(); close(back); }, [close]);

  const menu = open && (
    // 62: one above L2 popup content.
    <div
      ref={menuRef}
      role="menu"
      aria-label={label}
      className={`${MENU} ${side === 'up' ? 'fixed overflow-y-auto scroll-mask' : `absolute top-full mt-1 ${align === 'right' ? 'right-0' : 'left-0'}`} ${className}`.trim()}
      style={{ zIndex: 62 }}
    >
      <ChooseContext.Provider value={choose}>{children}</ChooseContext.Provider>
    </div>
  );

  return (
    <div ref={wrapRef} className="relative shrink-0 flex" onKeyDown={onKeyDown}>
      {trigger}
      {/* WHY the body for an upward menu: its chip sits in a row that scrolls sideways, which would clip it away */}
      {menu && side === 'up' ? createPortal(menu, document.body) : menu}
    </div>
  );
}

export function MenuItem({ onSelect, hint, disabled, children }: { onSelect: () => void; hint?: ReactNode; disabled?: boolean; children: ReactNode }) {
  const choose = useContext(ChooseContext);
  return (
    <button type="button" role="menuitem" disabled={disabled} onClick={() => choose(onSelect)} className={ITEM}>
      <ItemText hint={hint}>{children}</ItemText>
    </button>
  );
}

/** One of a set of choices in a `Menu` where exactly one is current (Online / Incognito). */
export function MenuRadioItem({ checked, onSelect, hint, disabled, showCurrent, children }: { checked: boolean; onSelect: () => void; hint?: ReactNode; disabled?: boolean; /** Draw the chosen row filled, the way the model picker's chosen model is (a light accent fill), with the picker's corner (every row of the menu, so hover and chosen share one shape). Off by default: the status menus (Online / Incognito) are unchanged. */ showCurrent?: boolean; children: ReactNode }) {
  const choose = useContext(ChooseContext);
  return (
    // WHY the same box as every other row, only the fill added: the owner (watching deck 2, T-3b) found a highlight that was its own shape "janky"; here the chosen row and a hovered row share one set of corners and margins.
    <button type="button" role="menuitemradio" aria-checked={checked} disabled={disabled} onClick={() => choose(onSelect)} className={showCurrent ? `${ITEM.replace(' rounded ', ' rounded-md ')}${checked ? ' bg-accent/15 text-fg font-medium' : ''}` : ITEM}>
      <ItemText hint={hint}>{children}</ItemText>
    </button>
  );
}

export function MenuNote({ children }: { children: ReactNode }) {
  return <div role="none" className="px-2 py-1.5 text-fg-2 truncate">{children}</div>;
}

function ItemText({ hint, children }: { hint?: ReactNode; children: ReactNode }) {
  if (!hint) return <>{children}</>;
  return (
    <>
      <span className="block text-fg">{children}</span>
      <span className="block text-2xs text-fg-muted">{hint}</span>
    </>
  );
}
