import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChevronDown } from './ChevronDown';
import { createPortal } from 'react-dom';
import { OverlayPanel, POPOVER_Z } from '../overlays/Overlay';
import { useEscClose } from '../../hooks/use-esc-close';
import { fieldClasses, FIELD_TRIGGER_STATES, type FieldSize } from './field';
import { FOCUS_RING, mergeClasses } from './Button';

/** The one dropdown. No native <select>: its option list is OS-drawn and ignores the theme. */

export type SelectOption = {
  value: string;
  label: string;
  /** What the closed control says, where the list needs more to choose by. */
  chosen?: string;
  disabled?: boolean;
  /** Drawn before the label, in the box and in the list. */
  icon?: React.ReactNode;
};

export type SelectProps = {
  options: readonly SelectOption[];
  value: string;
  onChange: (value: string) => void;
  size?: FieldSize;
  placeholder?: string;
  disabled?: boolean;
  'aria-label'?: string;
  /** A width, gap or display class replaces the default (mergeClasses). */
  className?: string;
  /** Defaults to the trigger's width. */
  menuClassName?: string;
  /** Draw at POPOVER_Z, ONLY for a host in the z-9000 band, or the menu lands behind it. */
  escapeHost?: boolean;
  /** On a `bg-inset` card, where the default field fill is invisible: the model picker's fill. */
  onCard?: boolean;
  /** In a row that is already a surface: the words and the arrow, no box of its own. Its list wraps
   *  long options, since what tells them apart (a price) can come last. */
  plain?: boolean;
};

export function Select({
  options,
  value,
  onChange,
  size = 'md',
  placeholder = 'Select…',
  disabled,
  className = '',
  menuClassName = '',
  escapeHost = false,
  onCard = false,
  plain = false,
  'aria-label': ariaLabel,
}: SelectProps) {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [rect, setRect] = useState<{ left: number; top: number; width: number } | null>(null);

  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const activeRef = useRef<HTMLDivElement>(null);
  const typeahead = useRef({ buffer: '', at: 0 });

  const selected = options.find((o) => o.value === value);
  // Callers rebuild `options` every render, so effects and memoised rows read through refs.
  const optionsRef = useRef(options); optionsRef.current = options;
  const valueRef = useRef(value); valueRef.current = value;
  // Only keyboard and opening scroll the highlight into view, or hovering scrolls the list.
  const scrollToActive = useRef(false);
  // Keyboard scrolling fires mouseenter under a resting mouse; ignore it.
  const keyScrolledAt = useRef(0);

  // Centred under the trigger, clamped to the viewport with an 8px margin.
  const measure = () => {
    const el = triggerRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const margin = 8;
    const width = r.width;
    const centered = r.left + r.width / 2 - width / 2;
    const left = Math.min(
      Math.max(centered, margin),
      Math.max(margin, window.innerWidth - width - margin),
    );
    // A fresh object every call would redraw every row per scroll frame.
    setRect((cur) => (cur && cur.left === left && cur.top === r.bottom + 4 && cur.width === width ? cur : { left, top: r.bottom + 4, width }));
  };

  useLayoutEffect(() => {
    if (!open) return;
    measure();
    // Open on the current value. [open] only, or any caller redraw resets the highlight.
    const i = optionsRef.current.findIndex((o) => o.value === valueRef.current);
    scrollToActive.current = true;
    setActiveIndex(i === -1 ? 0 : i);
    // A stale rect would scroll to the OLD highlight on the next open.
    return () => setRect(null);
  }, [open]);

  // menuMounted is a dep because the list is drawn one pass after `open`.
  const menuMounted = open && rect !== null;
  useLayoutEffect(() => {
    if (menuMounted && scrollToActive.current && activeRef.current) { scrollToActive.current = false; activeRef.current.scrollIntoView?.({ block: 'nearest' }); }
  }, [menuMounted, activeIndex]);

  // Capture: any scrolling ancestor moves the trigger.
  useEffect(() => {
    if (!open) return;
    // Ignore the list's own scrolling, or every frame redraws all rows.
    const reposition = (e: Event) => { if (e.target instanceof Node && menuRef.current?.contains(e.target)) return; measure(); };
    window.addEventListener('scroll', reposition, true);
    window.addEventListener('resize', measure);
    return () => {
      window.removeEventListener('scroll', reposition, true);
      window.removeEventListener('resize', measure);
    };
  }, [open]);

  useEscClose(open, () => setOpen(false));

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (triggerRef.current?.contains(t) || menuRef.current?.contains(t)) return;
      // Another Select's portaled menu is not inside menuRef: do not swallow its clicks.
      if (t instanceof Element && t.closest('[data-select-portal]')) return;
      setOpen(false);
    };
    window.addEventListener('mousedown', onDown, true);
    return () => window.removeEventListener('mousedown', onDown, true);
  }, [open]);

  const commit = (i: number) => {
    const opt = options[i];
    if (!opt || opt.disabled) return;
    onChange(opt.value);
    setOpen(false);
    triggerRef.current?.focus();
  };

  const step = (from: number, dir: 1 | -1) => {
    for (let n = 1; n <= options.length; n++) {
      const i = (from + dir * n + options.length * n) % options.length;
      if (!options[i]?.disabled) return i;
    }
    return from;
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (open) keyScrolledAt.current = Date.now();
    if (!open) {
      if (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowDown') {
        e.preventDefault();
        setOpen(true);
      }
      return;
    }

    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        scrollToActive.current = true;
        setActiveIndex((i) => step(i, 1));
        return;
      case 'ArrowUp':
        e.preventDefault();
        scrollToActive.current = true;
        setActiveIndex((i) => step(i, -1));
        return;
      case 'Home':
        e.preventDefault();
        scrollToActive.current = true;
        setActiveIndex(step(options.length - 1, 1));
        return;
      case 'End':
        e.preventDefault();
        scrollToActive.current = true;
        setActiveIndex(step(0, -1));
        return;
      case 'Enter':
      case ' ':
        e.preventDefault();
        commit(activeIndex);
        return;
      case 'Tab':
        setOpen(false);
        return;
      default:
        break;
    }

    if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const now = Date.now();
      const ta = typeahead.current;
      // Keystrokes within 500ms accumulate.
      ta.buffer = now - ta.at < 500 ? ta.buffer + e.key.toLowerCase() : e.key.toLowerCase();
      ta.at = now;
      const hit = options.findIndex(
        (o) => !o.disabled && o.label.toLowerCase().startsWith(ta.buffer),
      );
      if (hit !== -1) { scrollToActive.current = true; setActiveIndex(hit); }
    }
  };

  // Stable handlers, so memoised rows redraw only when their own look changes.
  const commitRef = useRef(commit); commitRef.current = commit;
  const hoverRow = useCallback((i: number) => { if (Date.now() - keyScrolledAt.current < 100) return; if (!optionsRef.current[i]?.disabled) setActiveIndex(i); }, []);
  const pickRow = useCallback((i: number) => commitRef.current(i), []);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        onClick={() => setOpen((v) => !v)}
        onKeyDown={onKeyDown}
        // The caller's classes merge over the trigger's defaults, or `w-full` beats `w-32`.
        className={plain ? mergeClasses(`flex w-fit max-w-full items-center gap-2 text-left text-fg cursor-pointer rounded-sm coarse-hit disabled:opacity-50 ${FOCUS_RING}`, className) : fieldClasses(size, mergeClasses(`flex items-center justify-between gap-2 w-full text-left ${FIELD_TRIGGER_STATES}${onCard ? ' bg-well border-edge' : ''}`, className))}
      >
        <span className={`truncate ${selected ? '' : 'text-fg-muted'} ${selected?.icon ? 'flex items-center gap-1.5 min-w-0' : ''}`}>
          {selected?.icon}
          {selected?.icon ? <span className="truncate">{selected.label}</span> : selected?.chosen ?? selected?.label ?? placeholder}
        </span>
        <ChevronDown className="w-3 h-3 shrink-0 text-fg-muted" />
      </button>

      {open &&
        rect &&
        createPortal(
          // L4 so a menu from an L2 popup is not trapped; POPOVER_Z when escapeHost.
          <OverlayPanel
            ref={menuRef}
            layer={4}
            // Other Selects' and hosts' outside-click checks look for this marker.
            data-select-portal=""
            className={`fixed ${menuClassName}`}
            style={{
              left: rect.left,
              top: rect.top,
              width: rect.width,
              borderRadius: 'var(--radius-lg)',
              ...(escapeHost ? { zIndex: POPOVER_Z } : {}),
            }}
          >
            {/* Scroll on this inner div: unlayered .layer-surface sets overflow hidden and would beat
                overflow-y-auto on the panel. */}
            <div
              role="listbox"
              aria-label={ariaLabel}
              className="scroll-mask p-1 max-h-64 overflow-y-auto overscroll-contain"
              onKeyDown={onKeyDown}
            >
              {options.map((opt, i) => (
                <SelectRow
                  key={opt.value}
                  index={i}
                  label={opt.label}
                  icon={opt.icon}
                  disabled={!!opt.disabled}
                  wrap={plain}
                  selected={opt.value === value}
                  active={i === activeIndex}
                  rowRef={i === activeIndex ? activeRef : undefined}
                  onHover={hoverRow}
                  onPick={pickRow}
                />
              ))}
            </div>
          </OverlayPanel>,
          document.body,
        )}
    </>
  );
}

const SelectRow = React.memo(function SelectRow(p: {
  index: number; label: string; icon?: React.ReactNode; disabled: boolean; wrap: boolean; selected: boolean; active: boolean;
  rowRef?: React.Ref<HTMLDivElement>;
  onHover: (i: number) => void; onPick: (i: number) => void;
}) {
  const { index, label, disabled, selected, active } = p;
  return (
    <div
      ref={p.rowRef}
      role="option"
      aria-selected={selected}
      aria-disabled={disabled || undefined}
      onMouseEnter={() => p.onHover(index)}
      onClick={() => p.onPick(index)}
      className={[
        // coarse-roomy, not coarse-hit: rows are flush, so an overflowing hit box would steal taps.
        'px-2.5 py-1.5 coarse-roomy rounded-md text-2xs cursor-pointer',
        p.wrap ? 'break-words' : 'truncate',
        disabled ? 'opacity-50 cursor-not-allowed' : '',
        selected
          ? 'bg-accent text-on-accent font-medium'
          : `text-fg-2 ${active && !disabled ? 'bg-inset' : ''}`,
      ]
        .filter(Boolean)
        .join(' ')}
    >
      {p.icon ? <span className="flex items-center gap-1.5 min-w-0">{p.icon}<span className="truncate">{label}</span></span> : label}
    </div>
  );
});
