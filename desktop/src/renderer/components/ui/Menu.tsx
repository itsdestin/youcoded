import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { useEscClose } from '../../hooks/use-esc-close';

/**
 * The small menu under its trigger (status pill, account chip): no scrim; closes on outside
 * press, Escape (the app's Escape stack) and on choose; arrow/Home/End keys; focus returns to
 * the trigger. Not for long or searchable lists (Select, the model picker), nor for menus at a
 * screen edge (hooks/useAnchoredMenu). The caller owns `open` and the trigger's toggle.
 */

const MENU = 'layer-surface absolute top-full mt-1 rounded-md p-1.5 text-xs shadow-md';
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

/** Closes the menu after an item's own action (and gives focus back to the trigger). */
const ChooseContext = createContext<(fn: () => void) => void>((fn) => fn());

interface MenuProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Should toggle `open` on click. */
  trigger: ReactNode;
  align?: 'left' | 'right';
  label: string;
  className?: string;
  children: ReactNode;
}

export function Menu({ open, onOpenChange, trigger, align = 'left', label, className = '', children }: MenuProps) {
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
    const onDoc = (e: MouseEvent) => { if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) onOpenChange(false); };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [open, onOpenChange]);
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
      revealInScroller(menuRef.current);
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
    else if (e.key === 'Tab') onOpenChange(false);
  };

  const choose = useCallback((fn: () => void) => { const back = focusInside(); fn(); close(back); }, [close]);

  return (
    <div ref={wrapRef} className="relative shrink-0 flex" onKeyDown={onKeyDown}>
      {trigger}
      {open && (
        // 62: one above L2 popup content.
        <div
          ref={menuRef}
          role="menu"
          aria-label={label}
          className={`${MENU} ${align === 'right' ? 'right-0' : 'left-0'} ${className}`.trim()}
          style={{ zIndex: 62 }}
        >
          <ChooseContext.Provider value={choose}>{children}</ChooseContext.Provider>
        </div>
      )}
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

export function MenuRadioItem({ checked, onSelect, hint, disabled, children }: { checked: boolean; onSelect: () => void; hint?: ReactNode; disabled?: boolean; children: ReactNode }) {
  const choose = useContext(ChooseContext);
  return (
    <button type="button" role="menuitemradio" aria-checked={checked} disabled={disabled} onClick={() => choose(onSelect)} className={ITEM}>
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
