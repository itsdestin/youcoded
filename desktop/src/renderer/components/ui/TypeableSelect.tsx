import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { OverlayPanel as PopoverPanel } from '../overlays/Overlay';
import { fieldClasses } from './field';
import { useEscClose } from '../../hooks/use-esc-close';
import type { SelectOption } from './Select';

export interface TypeableSelectProps {
  options: readonly SelectOption[];
  value: string;
  onCommit: (value: string) => boolean | void;
  disabled?: boolean;
  placeholder?: string;
  'aria-label': string;
  /**
   * Search mode: the box shows the chosen LABEL and typing filters. The caller defines a match
   * (an "Other address…" row must survive every query). Absent: raw value, whole list.
   */
  filter?: (option: SelectOption, query: string) => boolean;
}

const MENU_MAX = 256;
const MENU_MIN = 120;

export function TypeableSelect({ options, value, onCommit, disabled, placeholder = 'None', 'aria-label': label, filter }: TypeableSelectProps) {
  const labelOf = (v: string) => (filter ? options.find((o) => o.value === v)?.label ?? v : v);
  const [draft, setDraft] = useState(labelOf(value));
  // Filter only once the text differs from the chosen label, so reopening shows everything.
  const shownFor = (text: string): readonly SelectOption[] => {
    const q = text.trim().toLowerCase();
    return filter && q && text !== labelOf(value) ? options.filter((o) => filter(o, q)) : options;
  };
  const shown = shownFor(draft);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(shown.findIndex((o) => o.value === value && !o.disabled));
  const inputRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const listboxId = useId();
  const [rect, setRect] = useState<{ left: number; top?: number; bottom?: number; width: number; maxHeight: number }>({ left: 0, top: 0, width: 0, maxHeight: MENU_MAX });
  const scrollToActive = useRef(false);

  const measure = () => {
    const r = inputRef.current?.getBoundingClientRect();
    if (!r) return;
    const margin = 8;
    const left = Math.min(Math.max(r.left, margin), Math.max(margin, window.innerWidth - r.width - margin));
    // Never past the window's edge: shorter below the box, or above it when below has room for only a few rows.
    const below = window.innerHeight - r.bottom - 4 - margin;
    const above = r.top - 4 - margin;
    const up = below < MENU_MIN && above > below;
    const maxHeight = Math.max(0, Math.min(MENU_MAX, up ? above : below));
    setRect(up ? { left, bottom: window.innerHeight - r.top + 4, width: r.width, maxHeight } : { left, top: r.bottom + 4, width: r.width, maxHeight });
  };
  const restore = () => { setDraft(labelOf(value)); setOpen(false); };

  useEffect(() => setDraft(labelOf(value)), [value]);
  // The app's Escape stack, or Escape would close the dialog behind.
  useEscClose(open && !disabled, () => restore());
  useEffect(() => { if (disabled) restore(); }, [disabled, value]);
  useLayoutEffect(() => {
    if (!open) return;
    measure();
    const selected = shown.findIndex((option) => option.value === value && !option.disabled);
    const first = shown.findIndex((option) => !option.disabled);
    setActive(selected >= 0 ? selected : first);
  }, [open, options, value, shown.length]);
  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => {
      const node = event.target as Node;
      if (!inputRef.current?.contains(node) && !menuRef.current?.contains(node)) restore();
    };
    window.addEventListener('mousedown', close, true);
    window.addEventListener('scroll', measure, true);
    window.addEventListener('resize', measure);
    return () => {
      window.removeEventListener('mousedown', close, true);
      window.removeEventListener('scroll', measure, true);
      window.removeEventListener('resize', measure);
    };
  }, [open, value]);

  // Arrow keys only: scrolling on hover would move the row from under the pointer.
  useLayoutEffect(() => {
    if (!open || !scrollToActive.current) return;
    scrollToActive.current = false;
    document.getElementById(`${listboxId}-${active}`)?.scrollIntoView?.({ block: 'nearest' });
  }, [open, active, listboxId]);

  const commitValue = (next: string) => {
    setOpen(false);
    // The parent validates; a rejected draft visibly reverts.
    if (onCommit(next) === false) setDraft(labelOf(value));
    else setDraft(labelOf(next));
  };
  const commitOption = (index: number, list: readonly SelectOption[] = shown) => {
    const option = list[index];
    if (!option || option.disabled) return;
    commitValue(option.value);
  };
  const step = (direction: 1 | -1) => {
    const start = active >= 0 ? active : (direction === 1 ? -1 : 0);
    for (let n = 1; n <= shown.length; n++) {
      const index = (start + direction * n + shown.length * n) % shown.length;
      if (!shown[index]?.disabled) return index;
    }
    return active;
  };
  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') { restore(); return; }
    if (event.key === 'Tab') { restore(); return; }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setOpen(true);
      scrollToActive.current = true;
      setActive(step(event.key === 'ArrowDown' ? 1 : -1));
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      // Read the DOM value: change + Enter can beat the rerender.
      const currentDraft = event.currentTarget.value;
      if (filter) {
        // Search mode picks from the list, never commits typed words.
        const list = shownFor(currentDraft);
        const at = active >= 0 && active < list.length && !list[active]?.disabled ? active : list.findIndex((o) => !o.disabled);
        if (at >= 0) commitOption(at, list); else restore();
        return;
      }
      const exact = options.findIndex((option) => option.value === currentDraft && !option.disabled);
      if (open && currentDraft === value) commitOption(active);
      else if (exact >= 0) commitOption(exact);
      else commitValue(currentDraft);
    }
  };

  return <div className="relative w-full">
    <input ref={inputRef} role="combobox" aria-label={label} aria-expanded={open} aria-autocomplete="list"
      aria-controls={open ? listboxId : undefined} aria-activedescendant={open && active >= 0 ? `${listboxId}-${active}` : undefined}
      disabled={disabled} placeholder={placeholder} value={draft}
      onFocus={() => { if (!disabled) setOpen(true); }}
      onBlur={(event) => {
        const next = event.relatedTarget as Node | null;
        if (!next || (!inputRef.current?.contains(next) && !menuRef.current?.contains(next))) restore();
      }}
      onChange={(event) => { setDraft(event.target.value); setOpen(true); }} onKeyDown={onKeyDown}
      className={fieldClasses('md', 'w-full')} />
    {open && !disabled && createPortal(
      // Custom because native menus cannot follow the theme. The inner listbox scrolls:
      // .layer-surface's unlayered `overflow: hidden` beats a utility on the panel. Looks like Select.
      <PopoverPanel ref={menuRef} layer={4} data-select-portal="" className="fixed flex flex-col"
        style={{ ...rect, borderRadius: 'var(--radius-lg)' }}>
        <div id={listboxId} role="listbox" aria-label={label} className="scroll-mask min-h-0 p-1 overflow-y-auto">{shown.map((option, index) => <div id={`${listboxId}-${index}`} key={option.value || 'none'} role="option"
          aria-selected={option.value === value} aria-disabled={option.disabled || undefined}
          onMouseEnter={() => { if (!option.disabled) setActive(index); }} onMouseDown={(event) => event.preventDefault()}
          onClick={() => commitOption(index)} className={[
            'px-2.5 py-1.5 coarse-roomy rounded-md text-2xs truncate',
            option.disabled ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer',
            option.value === value
              ? 'bg-accent text-on-accent font-medium'
              : `text-fg-2 ${index === active && !option.disabled ? 'bg-inset' : ''}`,
          ].join(' ')}>
          {option.label}
        </div>)}</div>
      </PopoverPanel>, document.body)}
  </div>;
}
