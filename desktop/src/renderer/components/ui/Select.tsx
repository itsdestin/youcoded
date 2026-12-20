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
  /**
   * A small play/stop button at the right of the row (the Read-aloud voice list: "play a sample of this voice"). WHY here and not a second control beside the list:
   * the person tries voices without choosing them, so the button must sit on the row it belongs to and must never choose the row.
   * Mouse and touch: click/tap the button. Keyboard: Right Arrow on the highlighted row (the button itself is not a tab stop, so Tab still leaves the list in one step).
   * A row that cannot be chosen (`disabled`) shows no button.
   */
  action?: { label: string; onClick: () => void; /** true while it is doing its thing: drawn as Stop and exposed as pressed */ active?: boolean };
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
  /** Told when the list opens or closes (the Read-aloud card stops a playing sample when it closes). */
  onOpenChange?: (open: boolean) => void;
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
  onOpenChange,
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

  const onOpenChangeRef = useRef(onOpenChange); onOpenChangeRef.current = onOpenChange;
  const firstRun = useRef(true);
  useEffect(() => { if (firstRun.current) { firstRun.current = false; return; } onOpenChangeRef.current?.(open); }, [open]);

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
    if (open && e.key !== 'ArrowRight') keyScrolledAt.current = Date.now();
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
      case 'ArrowRight': {
        // WHY only when the highlighted row has a button: otherwise Right Arrow keeps doing nothing here, as before.
        const a = options[activeIndex];
        if (a?.action && !a.disabled) { e.preventDefault(); a.action.onClick(); }
        return;
      }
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
        // WHY the part after "·" too: rows read "Engine · Voice", and people type the voice's name.
        (o) => { if (o.disabled) return false; const l = o.label.toLowerCase(); return l.startsWith(ta.buffer) || l.split(' · ').slice(1).join(' · ').startsWith(ta.buffer); },
      );
      if (hit !== -1) { scrollToActive.current = true; setActiveIndex(hit); }
    }
  };

  // WHY stable handlers that read the latest through refs: every row is memoised (SelectRow), so a hover redraws only the two rows whose look changes, not all of
  // them (150 voices in the Read-aloud list). Fresh closures per render would defeat that.
  const commitRef = useRef(commit); commitRef.current = commit;
  const hoverRow = useCallback((i: number) => { if (Date.now() - keyScrolledAt.current < 100) return; if (!optionsRef.current[i]?.disabled) setActiveIndex(i); }, []);
  const pickRow = useCallback((i: number) => commitRef.current(i), []);
  const actionRow = useCallback((i: number) => optionsRef.current[i]?.action?.onClick(), []);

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
              aria-description={options.some((o) => o.action) ? 'Press Right Arrow on a voice to hear a sample.' : undefined}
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
                  actionLabel={opt.action?.label}
                  actionActive={!!opt.action?.active}
                  rowRef={i === activeIndex ? activeRef : undefined}
                  onHover={hoverRow}
                  onPick={pickRow}
                  onAction={actionRow}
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
  actionLabel?: string; actionActive: boolean; rowRef?: React.Ref<HTMLDivElement>;
  onHover: (i: number) => void; onPick: (i: number) => void; onAction: (i: number) => void;
}) {
  const { index, label, disabled, selected, active, actionLabel, actionActive } = p;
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
      {actionLabel !== undefined && !disabled ? (
        <span className="flex items-center justify-between gap-2">
          <span className="truncate">{label}</span>
          <button
            type="button"
            tabIndex={-1}
            aria-label={actionLabel}
            aria-pressed={actionActive}
            aria-keyshortcuts="ArrowRight"
            // WHY mousedown is stopped: it would move focus off the trigger (and the list's keys), and the row's own handlers must never see this press.
            onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); }}
            onClick={(e) => { e.stopPropagation(); p.onAction(index); }}
            // -my-1 keeps the row the height of its text; pointer-coarse:w-9 gives a finger a real target on touch screens.
            className="shrink-0 -my-1 w-6 h-6 pointer-coarse:w-9 pointer-coarse:h-9 inline-flex items-center justify-center rounded-full hover:bg-inset/60 focus-visible:outline-none"
          >
            {actionActive
              ? <svg viewBox="0 0 24 24" className="w-3 h-3" fill="currentColor" aria-hidden><rect x="6" y="6" width="12" height="12" rx="1.5" /></svg>
              : <svg viewBox="0 0 24 24" className="w-3 h-3" fill="currentColor" aria-hidden><path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.5-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5z" /></svg>}
          </button>
        </span>
      ) : label}
    </div>
  );
});
