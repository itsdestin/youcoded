import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { OverlayPanel, TOOLTIP_Z } from '../overlays/Overlay';
import { useEscClose } from '../../hooks/use-esc-close';
import { placeBubble } from './anchor-position';

/**
 * The app's own hover hint, replacing the unthemeable `title=` bubble. It CLONES its child,
 * never wraps it, so the DOM and layout are unchanged; disabled buttons still emit pointer
 * events. Paragraph-length or click-open copy belongs in `AnchorTip`.
 */

/** 800ms is the owner's chosen delay; do not shorten it without asking. */
const HOVER_DELAY = 800;

/** After one hint, neighbours open faster for this long. Module-level: warmth is app-wide. */
const WARM_MS = 400;
let warmUntil = 0;

/** Not zero, or the bubble hard-cuts from button to button. Pairs with the `.tooltip-in` fade. */
const WARM_DELAY = 130;

/** Press-and-hold is how touch reaches a hint. */
const LONG_PRESS = 450;

/** Finger travel that means a scroll, not a hold. */
const MOVE_CANCEL = 10;

const GAP = 6;

export type TooltipProps = {
  /** A few words; a sentence belongs in `AnchorTip`. */
  text: string;
  /** Flips when the side does not fit. */
  placement?: 'top' | 'bottom';
  /** Place the bubble against the control's PARENT (its whole button group) instead of the control itself, so a hint on one of several stacked buttons hangs outside the group and covers none of their labels. */
  anchorToParent?: boolean;
  /** A short tap opens the hint too: for a greyed control, where the hint is the only answer a tap can get. */
  tapOpens?: boolean;
  /** The single control the hint describes. */
  children: React.ReactElement<Record<string, unknown>>;
};

function hasTextContent(node: React.ReactNode): boolean {
  if (typeof node === 'string') return node.trim().length > 0;
  if (typeof node === 'number') return true;
  if (Array.isArray(node)) return node.some(hasTextContent);
  if (React.isValidElement(node)) {
    return hasTextContent((node.props as { children?: React.ReactNode }).children);
  }
  return false;
}

export function Tooltip({ text, placement = 'top', anchorToParent = false, tapOpens = false, children }: TooltipProps) {
  const [open, setOpen] = useState(false);
  const [byTouch, setByTouch] = useState(false);
  const [pos, setPos] = useState({ left: 0, top: 0 });
  const triggerRef = useRef<HTMLElement | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pressStart = useRef<{ x: number; y: number } | null>(null);
  // True between press and release: focus caused by a press must not open the hint, or a click
  // leaves it stuck open.
  const pressing = useRef(false);
  const lastPointerAt = useRef(0);
  const id = useId();

  const child = React.Children.only(children) as React.ReactElement<Record<string, unknown>>;
  const childProps = child.props as Record<string, unknown> & { children?: React.ReactNode };
  // Empty (or, at runtime, undefined) text renders no bubble; an undefined once crashed the
  // whole window. Not an early return: hooks.
  const armed = (text ?? '').trim().length > 0;

  const cancelTimer = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };

  const close = useCallback(() => {
    cancelTimer();
    setOpen((was) => {
      // Warm the row only if a hint was actually shown.
      if (was) warmUntil = Date.now() + WARM_MS;
      return false;
    });
    setByTouch(false);
  }, []);

  const measure = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return;
    const { left, top } = placeBubble(anchorToParent ? el.parentElement ?? el : el, panelRef.current, {
      placement,
      align: 'center',
      gapBelow: GAP,
      gapAbove: GAP,
      // WHY the window as the bounds when anchored to the group: the dialog's own edge is exactly where the bubble must hang past, so keeping it inside the dialog flipped it back over the words
    }, anchorToParent ? document.body : undefined);
    setPos((prev) => (prev.left === left && prev.top === top ? prev : { left, top }));
  }, [placement, anchorToParent]);

  // Layout effect, so it moves off 0,0 before paint.
  useLayoutEffect(() => {
    if (open) measure();
  }, [open, measure]);

  // Esc / Android back closes a finger-opened hint; a hovered one closes by moving away.
  useEscClose(open && byTouch, close);

  useEffect(() => {
    if (!open) return;
    const reposition = () => measure();
    // Capture: any scrolling ancestor detaches the bubble.
    window.addEventListener('scroll', reposition, true);
    window.addEventListener('resize', reposition);
    // The bubble lives in the window, so it closes on blur.
    window.addEventListener('blur', close);
    return () => {
      window.removeEventListener('scroll', reposition, true);
      window.removeEventListener('resize', reposition);
      window.removeEventListener('blur', close);
    };
  }, [open, measure, close]);

  // A tap elsewhere dismisses a long-pressed hint.
  useEffect(() => {
    if (!open || !byTouch) return;
    const onDown = (e: Event) => {
      if (triggerRef.current?.contains(e.target as Node)) return;
      close();
    };
    window.addEventListener('pointerdown', onDown, true);
    return () => window.removeEventListener('pointerdown', onDown, true);
  }, [open, byTouch, close]);

  useEffect(() => cancelTimer, []);

  // Held in a ref so `setRef` stays stable: a new ref callback each render detaches mid-hover.
  const childRef = useRef<React.Ref<HTMLElement> | undefined>(undefined);
  childRef.current = (childProps as { ref?: React.Ref<HTMLElement> }).ref;

  const setRef = useCallback((node: HTMLElement | null) => {
    triggerRef.current = node;
    // Forward to the caller's own ref.
    const ref = childRef.current;
    if (typeof ref === 'function') ref(node);
    else if (ref && typeof ref === 'object') (ref as React.MutableRefObject<HTMLElement | null>).current = node;
  }, []);

  /** WHY pointer events: touch replays mouse events, which would open and close it in one frame. */
  const handlers = {
    onPointerEnter: (e: React.PointerEvent) => {
      if (!armed || e.pointerType !== 'mouse') return;
      cancelTimer();
      const wait = Date.now() < warmUntil ? WARM_DELAY : HOVER_DELAY;
      timer.current = setTimeout(() => setOpen(true), wait);
    },
    onPointerLeave: (e: React.PointerEvent) => {
      if (e.pointerType !== 'mouse') return;
      close();
    },
    onPointerDown: (e: React.PointerEvent) => {
      pressing.current = true;
      lastPointerAt.current = Date.now();
      if (e.pointerType === 'mouse') {
        close();
        return;
      }
      // Pressing the control again puts a shown hint away: it may be about to leave the screen.
      setOpen(false);
      if (!armed) return;
      pressStart.current = { x: e.clientX, y: e.clientY };
      cancelTimer();
      timer.current = setTimeout(() => {
        setByTouch(true);
        setOpen(true);
      }, LONG_PRESS);
    },
    onPointerMove: (e: React.PointerEvent) => {
      const from = pressStart.current;
      if (!from || !timer.current) return;
      if (Math.abs(e.clientX - from.x) > MOVE_CANCEL || Math.abs(e.clientY - from.y) > MOVE_CANCEL) {
        cancelTimer();
      }
    },
    onPointerUp: (e: React.PointerEvent) => {
      pressing.current = false;
      if (e.pointerType === 'mouse') return;
      // An unfired hold that did not turn into a scroll is a tap.
      const tapped = !!pressStart.current && !!timer.current;
      pressStart.current = null;
      // Cancel an unfired hold; a shown hint stays until the next tap.
      cancelTimer();
      if (tapped && tapOpens) {
        setByTouch(true);
        setOpen(true);
      }
    },
    onPointerCancel: () => {
      pressing.current = false;
      pressStart.current = null;
      cancelTimer();
    },
    // Keyboard focus only: after a tap, focus can land late, so also require :focus-visible and
    // no recent press.
    onFocus: () => {
      if (!armed || pressing.current) return;
      if (Date.now() - lastPointerAt.current < 1000) return;
      setOpen(true);
    },
    onBlur: close,
  };

  /**
   * A named control gets the hint as its description, an unnamed one as its name. NOT a
   * `{...handlers}` spread: that would silently replace the child's own handlers (drag-to-reorder
   * uses onPointer*). The child's runs first.
   */
  const composed: Record<string, unknown> = {};
  for (const [key, mine] of Object.entries(handlers)) {
    const theirs = childProps[key];
    composed[key] = typeof theirs === 'function'
      ? (e: React.SyntheticEvent) => { (theirs as (ev: React.SyntheticEvent) => void)(e); (mine as (ev: never) => void)(e as never); }
      : mine;
  }

  const named = childProps['aria-label'] != null || childProps['aria-labelledby'] != null;
  const describes = named || hasTextContent(childProps.children);

  /**
   * data-hint keeps the words on the control while the bubble is closed, so tests can assert
   * copy without hovering.
   */
  const aria: Record<string, unknown> = {
    'data-hint': armed ? text : undefined,
    'aria-describedby': describes && open ? id : (childProps['aria-describedby'] as string | undefined),
  };
  if (!describes && armed) aria['aria-label'] = text;

  return (
    <>
      {React.cloneElement(child, { ...aria, ...composed, ref: setRef })}

      {open && armed &&
        createPortal(
          <OverlayPanel
            ref={panelRef}
            layer={4}
            role="tooltip"
            id={id}
            // Never swallows a click.
            className="tooltip-in fixed pointer-events-none px-2 py-1 max-w-[min(20rem,calc(100vw-1.5rem))] text-2xs text-fg-2 leading-snug"
            // TOOLTIP_Z: above the z-9000 menus it can open from (Overlay.tsx).
            style={{ left: pos.left, top: pos.top, zIndex: TOOLTIP_Z }}
          >
            {text}
          </OverlayPanel>,
          document.body,
        )}
    </>
  );
}
