import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChevronDown } from './ChevronDown';
import { createPortal } from 'react-dom';
import { OverlayPanel, POPOVER_Z } from '../overlays/Overlay';
import { useEscClose } from '../../hooks/use-esc-close';
import { fieldClasses, FIELD_TRIGGER_STATES, type FieldSize } from './field';
import { mergeClasses } from './Button';

/**
 * The one dropdown (change 21, §1.3). NO native <select> anywhere.
 *
 * Styling the trigger alone is not enough and that's the whole point: a native
 * <select>'s option list stays OS-rendered, so you get the OS blue-highlight menu
 * dropping out of a themed app. This renders the list itself.
 *
 * Product call sites include ProvidersSection's add-provider type (ThemeScreen's
 * particles and the SkillEditor's category went with those screens, 2026-10-01;
 * plus three in the dev workbench toolbar). RuntimeBinding's provider + model pair used to be here too; both
 * were replaced by model/ModelPicker.tsx's one merged list. (SessionDrawer's
 * sort select folds into FileFilterPopover instead — change 38.)
 */

export type SelectOption = {
  value: string;
  label: string;
  disabled?: boolean;
};

export type SelectProps = {
  options: readonly SelectOption[];
  value: string;
  onChange: (value: string) => void;
  size?: FieldSize;
  placeholder?: string;
  disabled?: boolean;
  'aria-label'?: string;
  /** Classes for the trigger. It is full width by default; a width class (`w-32`) replaces
   *  that, as do gap and display classes (the shared `mergeClasses` conflict groups). */
  className?: string;
  /** Tailwind class for the menu width. Defaults to matching the trigger. */
  menuClassName?: string;
  /**
   * Render the menu at POPOVER_Z instead of the default L4 (z-100). Needed ONLY
   * when this Select lives inside a host in the z-9000 exception band (the
   * SessionStrip new-session form) — at L4 the portaled menu lands behind that
   * host and is invisible/unclickable. Leave unset everywhere else; the normal
   * layer scale is correct for the settings panels.
   */
  escapeHost?: boolean;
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
  'aria-label': ariaLabel,
}: SelectProps) {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [rect, setRect] = useState<{ left: number; top: number; width: number } | null>(null);

  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const activeRef = useRef<HTMLDivElement>(null);
  // First-character typeahead ("g" jumps to the next option starting with g).
  const typeahead = useRef({ buffer: '', at: 0 });

  const selected = options.find((o) => o.value === value);
  // WHY latest-value refs: callers rebuild `options` on every render (the Read-aloud card does), so effects and memoised rows read the newest through these instead of depending on it.
  const optionsRef = useRef(options); optionsRef.current = options;
  const valueRef = useRef(value); valueRef.current = value;
  // WHY a flag: only the keyboard (and opening) should scroll the highlighted row into view. Doing it for every highlight change made hovering near an edge scroll the list under the mouse.
  const scrollToActive = useRef(false);
  // WHY: scrolling the list under a resting mouse fires mouseenter on whatever slides beneath it, which stole the highlight from the keyboard.
  const keyScrolledAt = useRef(0);

  // The menu is exactly the trigger's width and centered under it — for equal
  // widths that means aligning their horizontal centers (left = center -
  // width/2), clamped to the viewport with FolderSwitcher's 8px margin so a
  // trigger near the screen edge never pushes the menu off-screen.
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
    // WHY the equal-value check: a fresh object every call redrew every row each time it ran (once per scroll frame, see below).
    setRect((cur) => (cur && cur.left === left && cur.top === r.bottom + 4 && cur.width === width ? cur : { left, top: r.bottom + 4, width }));
  };

  useLayoutEffect(() => {
    if (!open) return;
    measure();
    // Open with focus on the current value, not the top of the list.
    // WHY [open] only: this used to depend on `options` and `value`, so any redraw of the caller reset the highlight to the selected row and re-measured.
    const i = optionsRef.current.findIndex((o) => o.value === valueRef.current);
    scrollToActive.current = true;
    setActiveIndex(i === -1 ? 0 : i);
    // WHY the rect is dropped on close: a stale one made the list mount in the same pass as the highlight reset, so it scrolled to the OLD highlighted row on a second open.
    return () => setRect(null);
  }, [open]);

  // The selected option can be dozens deep — RuntimeBinding's model select
  // renders whatever a provider's catalog returns, and OpenRouter-style
  // providers return a lot. Without this the menu opens scrolled to the top with
  // the current value nowhere in sight.
  // WHY menuMounted in the deps: the list is drawn one pass AFTER `open` (it waits for the trigger's measurement), so on the first open the row did not exist yet when this ran,
  // the flag was spent on nothing, and the list opened at the top.
  const menuMounted = open && rect !== null;
  useLayoutEffect(() => {
    if (menuMounted && scrollToActive.current && activeRef.current) { scrollToActive.current = false; activeRef.current.scrollIntoView?.({ block: 'nearest' }); }
  }, [menuMounted, activeIndex]);

  // All six call sites live inside scrollable settings panels, so a menu
  // positioned once on open drifts away from its trigger as soon as the panel
  // scrolls. Capture-phase catches scrolls on any ancestor, not just window.
  useEffect(() => {
    if (!open) return;
    // WHY ignore the list's own scrolling: this is a capture listener on the whole window, so scrolling the open list fired it every frame: a layout read plus a redraw of every row.
    // Only a scroll of something ELSE (the Settings panel the trigger sits in) can move the trigger.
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
      // Don't swallow a mousedown that lands inside ANOTHER Select's portaled
      // menu. The menus portal to document.body, so this capture listener can't
      // see them via menuRef — without the marker check, opening Select B while
      // Select A is open (or vice versa) has A eat the event and close, and B's
      // option click never fires.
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

  /** Next selectable index in `dir`, skipping disabled options and wrapping. */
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
      // Keystrokes within 500ms accumulate ("mo" -> "model-b"); after that the
      // buffer resets so a new letter starts a fresh jump.
      ta.buffer = now - ta.at < 500 ? ta.buffer + e.key.toLowerCase() : e.key.toLowerCase();
      ta.at = now;
      const hit = options.findIndex(
        (o) => !o.disabled && o.label.toLowerCase().startsWith(ta.buffer),
      );
      if (hit !== -1) { scrollToActive.current = true; setActiveIndex(hit); }
    }
  };

  // WHY stable handlers that read the latest through refs: every row is memoised (SelectRow), so a hover redraws only the two rows whose look changes, not all of
  // them (150 voices in the Read-aloud list). Fresh closures per render would defeat that.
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
        // WHY mergeClasses here too (games-social friction, proposal 11): fieldClasses only
        // merges the caller's string over the FIELD base, so the trigger's own `w-full` and a
        // caller's `w-32` both survived and Tailwind's source order picked `w-full` — the
        // dropdown silently filled its row. Merging the caller over the trigger's defaults
        // first lets a width (or gap, display) replace them, as on Button.
        className={fieldClasses(size, mergeClasses(`flex items-center justify-between gap-2 w-full text-left ${FIELD_TRIGGER_STATES}`, className))}
      >
        <span className={`truncate ${selected ? '' : 'text-fg-muted'}`}>
          {selected?.label ?? placeholder}
        </span>
        <ChevronDown className="w-3 h-3 shrink-0 text-fg-muted" />
      </button>

      {open &&
        rect &&
        createPortal(
          // L4 so a menu opened from inside an L2 popup (z-61) isn't trapped
          // behind the panel that owns it. When escapeHost is set, POPOVER_Z
          // overrides L4 via the style spread (a popover spawned from a z-9000
          // host must clear it — see Overlay.tsx).
          <OverlayPanel
            ref={menuRef}
            layer={4}
            // Marker so OTHER Selects' outside-click handlers (and host menus'
            // contains() checks) can see this portaled menu on document.body.
            data-select-portal=""
            className={`fixed ${menuClassName}`}
            // width (not minWidth) locks the menu to exactly the field's width,
            // centered under it (see measure) — Destin: match the field, centered.
            style={{
              left: rect.left,
              top: rect.top,
              width: rect.width,
              borderRadius: 'var(--radius-lg)',
              ...(escapeHost ? { zIndex: POPOVER_Z } : {}),
            }}
          >
            {/* The scroll lives on this inner div, NOT on the OverlayPanel.
                .layer-surface sets `overflow: hidden` as unlayered CSS, and
                Tailwind emits overflow-y-auto inside @layer utilities — unlayered
                beats layered, so an overflow-y-auto on the panel itself would be
                silently ignored and the menu would clip instead of scroll. */}
            <div
              role="listbox"
              aria-label={ariaLabel}
              // overscroll-contain: wheeling or swiping past the end of the list must not scroll the Settings panel behind it.
              className="scroll-mask p-1 max-h-64 overflow-y-auto overscroll-contain"
              onKeyDown={onKeyDown}
            >
              {options.map((opt, i) => (
                <SelectRow
                  key={opt.value}
                  index={i}
                  label={opt.label}
                  disabled={!!opt.disabled}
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

/** One row of the open list. Memoised on what it draws; its handlers are stable (see `hoverRow` above). */
const SelectRow = React.memo(function SelectRow(p: {
  index: number; label: string; disabled: boolean; selected: boolean; active: boolean;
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
        // coarse-roomy grows the row on touch. Options sit flush
        // against each other, so they can't use coarse-hit's
        // overflowing box — it would steal the neighbour's taps.
        'px-2.5 py-1.5 coarse-roomy rounded-md text-2xs cursor-pointer truncate',
        disabled ? 'opacity-50 cursor-not-allowed' : '',
        selected
          ? 'bg-accent text-on-accent font-medium'
          : `text-fg-2 ${active && !disabled ? 'bg-inset' : ''}`,
      ]
        .filter(Boolean)
        .join(' ')}
    >
      {label}
    </div>
  );
});
