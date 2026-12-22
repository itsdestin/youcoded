import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { OverlayPanel, TOOLTIP_Z } from '../overlays/Overlay';
import { useEscClose } from '../../hooks/use-esc-close';
import { useScrollFade } from '../../hooks/useScrollFade';
import { EDGE, placeBubble } from './anchor-position';

/**
 * Anchored info bubble for rich or click-open info (plain hover hints are Tooltip). L4 so it
 * floats above the L2 popup it explains.
 */

const GAP_BELOW = 6;
const GAP_ABOVE = 10;

type AnchorTipTrigger = 'click' | 'hover';
type AnchorTipPlacement = 'top' | 'bottom';

export type AnchorTipProps = {
  /** Accessible name for the trigger. */
  label: string;
  title?: string;
  children: React.ReactNode;
  /** click (default) = toggled and dismissible; hover = transient. */
  trigger?: AnchorTipTrigger;
  placement?: AnchorTipPlacement;
  /** Tailwind width class. */
  widthClass?: string;
  className?: string;
  /** Use this as the trigger instead of the (i) glyph. */
  anchor?: React.ReactNode;
  /** `start` aligns left edges, for triggers at the left of a row. */
  align?: 'center' | 'start';
};

export function AnchorTip({
  label,
  title,
  children,
  trigger = 'click',
  placement = 'bottom',
  widthClass = 'w-72',
  className = '',
  anchor,
  align = 'center',
}: AnchorTipProps) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState({ left: 0, top: 0 });
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const scrollRef = useScrollFade<HTMLDivElement>();
  // The window is too short, so the bubble scrolls and must take the pointer.
  const [scrolls, setScrolls] = useState(false);
  const leaveTimer = useRef<number | null>(null);
  const stay = () => { if (leaveTimer.current !== null) window.clearTimeout(leaveTimer.current); leaveTimer.current = null; };
  useEffect(() => stay, []);

  /**
   * Two passes: rendered at 0,0, then measured and moved in a layout effect, before paint.
   * Arithmetic shared with Tooltip (anchor-position.ts).
   */
  const measure = () => {
    const el = triggerRef.current;
    if (!el) return;
    const placed = placeBubble(el, panelRef.current, {
      placement,
      align,
      gapBelow: GAP_BELOW,
      gapAbove: GAP_ABOVE,
    });
    // Popup bounds can still run off the window: lift it back on.
    const height = panelRef.current?.offsetHeight ?? 0;
    const { left } = placed;
    const top = height ? Math.max(EDGE, Math.min(placed.top, window.innerHeight - EDGE - height)) : placed.top;
    const body = panelRef.current?.querySelector('[data-tip-body]');
    setScrolls(!!body && body.scrollHeight > body.clientHeight + 1);
    setPos((prev) => (prev.left === left && prev.top === top ? prev : { left, top }));
  };

  useLayoutEffect(() => {
    if (open) measure();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, placement, align]);

  /** The shared Esc stack: the tip pushes after its host popup, so it closes first. */
  useEscClose(open && (trigger === 'click' || scrolls), () => setOpen(false));

  // Outside press closes hover tips too (a finger cannot move away). Both events are needed:
  // jsdom tests fire mousedown.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: Event) => {
      const t = e.target as Node;
      if (triggerRef.current?.contains(t) || panelRef.current?.contains(t)) return;
      setOpen(false);
    };
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('mousedown', onDown, true);
    return () => {
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('mousedown', onDown, true);
    };
  }, [open, trigger]);

  // Capture: any scrolling ancestor detaches the bubble.
  useEffect(() => {
    if (!open) return;
    const reposition = () => measure();
    window.addEventListener('scroll', reposition, true);
    window.addEventListener('resize', reposition);
    return () => {
      window.removeEventListener('scroll', reposition, true);
      window.removeEventListener('resize', reposition);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, placement, align]);

  /**
   * POINTER events, not mouse events: after a touch the browser replays mouseenter and
   * mouseleave, which opens and closes the bubble in one frame. A finger's pointerdown flips
   * it; focus opens it (keyboard); blur closes it.
   */
  const hoverProps =
    trigger === 'hover'
      ? {
          onPointerEnter: (e: React.PointerEvent) => { if (e.pointerType === 'mouse') { stay(); setOpen(true); } },
          onPointerLeave: (e: React.PointerEvent) => {
            if (e.pointerType !== 'mouse') return;
            // A scrolling bubble gives the mouse a moment to reach it.
            if (scrolls) leaveTimer.current = window.setTimeout(() => setOpen(false), 300);
            else setOpen(false);
          },
          onPointerDown: (e: React.PointerEvent) => { if (e.pointerType !== 'mouse') setOpen((v) => !v); },
          onFocus: () => setOpen(true),
          onBlur: () => setOpen(false),
        }
      : {};

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-label={label}
        aria-expanded={trigger === 'click' ? open : undefined}
        onClick={(e) => {
          e.stopPropagation();
          if (trigger === 'click') setOpen((v) => !v);
        }}
        {...hoverProps}
        className={`inline-flex items-center justify-center shrink-0 ${anchor ? '' : 'text-fg-muted hover:text-fg'} transition-colors ${className}`.trim()}
      >
        {anchor ?? (
          <svg
            className="w-3.5 h-3.5 opacity-60 hover:opacity-100 transition-opacity"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
            strokeWidth={2}
            aria-hidden="true"
          >
            <circle cx="12" cy="12" r="9" />
            <path strokeLinecap="round" strokeLinejoin="round" d="M12 11v5" />
            <circle cx="12" cy="8" r="0.5" fill="currentColor" />
          </svg>
        )}
      </button>

      {open &&
        createPortal(
          <OverlayPanel
            ref={panelRef}
            layer={4}
            role={trigger === 'hover' ? 'tooltip' : 'dialog'}
            className={`fixed flex flex-col p-3 text-left max-h-[calc(100dvh-1rem)] max-w-[calc(100vw-1.5rem)] ${widthClass} ${
              trigger === 'hover' && !scrolls ? 'pointer-events-none' : ''
            }`}
            // left/top, no transform: a transformed bubble cannot be clamped.
            style={{ left: pos.left, top: pos.top, zIndex: TOOLTIP_Z }}
            onClick={(e) => e.stopPropagation()}
            // Keeps focus on the trigger, so a hover bubble stays open. A clicked one must let its text be selected.
            onMouseDown={trigger === 'hover' ? (e: React.MouseEvent) => e.preventDefault() : undefined}
            onPointerEnter={stay}
            onPointerLeave={(e: React.PointerEvent) => { if (trigger === 'hover' && e.pointerType === 'mouse') setOpen(false); }}
          >
            {title && <p className="text-xs font-semibold text-fg mb-1.5 shrink-0">{title}</p>}
            <div ref={scrollRef} data-tip-body className="scroll-mask min-h-0 overflow-y-auto scrollbar-none text-2xs text-fg-2 leading-snug space-y-2">{children}</div>
          </OverlayPanel>,
          document.body,
        )}
    </>
  );
}
