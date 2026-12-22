import { prefersTouchInput } from '../utils/touch-input';
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { OverlayPanel, CONTENT_Z } from './overlays/Overlay';
import { CloseButton } from './ui';

/**
 * Coach mark pointing at the chat/terminal toggle: the way back for someone the slow-start overlay sent to terminal
 * view. Anchors to whatever carries `data-view-toggle`, so it follows the toggle across widths and platforms.
 */

export const VIEW_TOGGLE_ANCHOR_ATTR = 'data-view-toggle';

const GAP_PX = 8;      // toggle to bubble
const MARGIN_PX = 8;   // minimum from the window edges
const ARROW_PX = 12;   // side of the rotated square

// Fill and edge are one theme colour at two strengths, so theme packs get a matching outline. Exported: the
// first-run guide's bubble (GuideBubble.tsx) must match.
export const HINT_FILL = 'var(--accent)';
export const HINT_EDGE = 'color-mix(in srgb, var(--on-accent) 55%, var(--accent))';

interface Props {
  onDismiss: () => void;
}

type Geometry = { top: number; left: number; arrowLeft: number };

export default function ViewToggleHint({ onDismiss }: Props) {
  const [geo, setGeo] = useState<Geometry | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const measure = useCallback(() => {
    const anchor = document.querySelector(`[${VIEW_TOGGLE_ANCHOR_ATTR}]`);
    const panel = panelRef.current;
    if (!anchor || !panel) { setGeo(null); return; }
    const a = anchor.getBoundingClientRect();
    // A zero-sized toggle (mid-remount) would pin the bubble to the corner: skip.
    if (a.width <= 0 || a.height <= 0) return;
    const width = panel.offsetWidth;

    // Aim at the first button (the one to press), not the middle of the pill.
    const target = (anchor.querySelector('button') ?? anchor).getBoundingClientRect();
    const aim = target.left + target.width / 2;

    // Clamped to the window; the arrow moves within the box.
    const maxLeft = Math.max(MARGIN_PX, window.innerWidth - width - MARGIN_PX);
    const left = Math.min(Math.max(a.left, MARGIN_PX), maxLeft);
    setGeo({ top: a.bottom + GAP_PX, left, arrowLeft: aim - left });
  }, []);

  useLayoutEffect(() => {
    measure();
    // The toggle animates for 300ms after a switch, so re-measure.
    const settle = setTimeout(measure, 350);
    window.addEventListener('resize', measure);
    return () => { clearTimeout(settle); window.removeEventListener('resize', measure); };
  }, [measure]);

  // The header re-lays-out when session pills change, with no window resize.
  useEffect(() => {
    const anchor = document.querySelector(`[${VIEW_TOGGLE_ANCHOR_ATTR}]`);
    if (!anchor || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => measure());
    observer.observe(anchor);
    observer.observe(document.body);
    return () => observer.disconnect();
  }, [measure]);

  return createPortal(
    // The wrapper carries the layer: the arrow must sit outside the bubble, since .layer-surface clips its children.
    <div
      className="fixed"
      style={{
        top: geo?.top ?? 0,
        left: geo?.left ?? 0,
        zIndex: CONTENT_Z[4],
        visibility: geo ? 'visible' : 'hidden',
      }}
    >
      <OverlayPanel
        ref={panelRef}
        layer={4}
        role="status"
        className="relative flex items-center gap-1 pl-3 pr-1 py-1 text-on-accent max-w-[calc(100vw-1rem)]"
        // Inline styles: .layer-surface is unlayered CSS and beats utility classes (see globals.css).
        style={{
          // zIndex auto overrides the layer's own, so document order paints the arrow on top.
          zIndex: 'auto',
          background: HINT_FILL,
          borderColor: HINT_EDGE,
          borderRadius: 'var(--radius-lg)',
        }}
      >
        <span className="text-2xs font-medium leading-snug whitespace-nowrap">
          {/* "Tap" on touch devices. */}
          {prefersTouchInput() ? 'Tap here to switch back to chat view' : 'Click here to switch back to chat view'}
        </span>
        <CloseButton
          label="Dismiss hint"
          size="icon-sm"
          variant="on-accent"
          onClick={onDismiss}
          className="shrink-0"
        />
      </OverlayPanel>
      {/* AFTER the bubble on purpose, so the arrow hides the bubble's border under its base. */}
      <div
        aria-hidden="true"
        className="absolute rotate-45"
        style={{
          width: ARROW_PX,
          height: ARROW_PX,
          left: (geo?.arrowLeft ?? 0) - ARROW_PX / 2,
          top: -ARROW_PX / 2,
          background: HINT_FILL,
          borderTop: `1px solid ${HINT_EDGE}`,
          borderLeft: `1px solid ${HINT_EDGE}`,
        }}
      />
    </div>,
    document.body,
  );
}
