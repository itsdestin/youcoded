import { useEffect, useRef, type RefObject } from 'react';
import { OverlayPanel } from '../../overlays/Overlay';
import { pointInRect } from './zoom-math';

/** Lens diameter in CSS pixels. Also the floor for showing it at all: a source
 *  smaller than the lens has nothing to reveal. */
export const LOUPE_DIAMETER = 180;

/** Crosshair at the lens centre marking the exact point magnified (the OS cursor alone is
 *  ambiguous). Dark under light so it reads on any picture. */
function drawCentreMark(ctx: CanvasRenderingContext2D, c: number) {
  const arm = 7;
  const gap = 3;
  for (const [width, colour] of [[3, 'rgba(0,0,0,0.55)'], [1, 'rgba(255,255,255,0.95)']] as const) {
    ctx.lineWidth = width;
    ctx.strokeStyle = colour;
    ctx.beginPath();
    ctx.moveTo(c - arm - gap, c); ctx.lineTo(c - gap, c);
    ctx.moveTo(c + gap, c); ctx.lineTo(c + arm + gap, c);
    ctx.moveTo(c, c - arm - gap); ctx.lineTo(c, c - gap);
    ctx.moveTo(c, c + gap); ctx.lineTo(c, c + arm + gap);
    ctx.stroke();
  }
}

/** Is a modal scrim SHOWING? Scrim elements stay mounted and fade, so presence is not enough. */
function scrimIsUp(): boolean {
  for (const el of Array.from(document.querySelectorAll('.layer-scrim'))) {
    const cs = getComputedStyle(el);
    if (cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity || '1') > 0.01) return true;
  }
  return false;
}

export interface LoupeSource { el: CanvasImageSource & Element }

export interface LoupeProps {
  /** The element under this point, or null to hide the lens. A callback because a PDF is one
   *  canvas per page (and jsdom has no elementFromPoint). */
  resolveSource(clientX: number, clientY: number): LoupeSource | null;
  /** Current display scale of the content, so magnification compounds correctly. */
  displayScale: number;
  diameter?: number;
  magnification?: number;
  /** Vector sources (SVG) skip the "no more detail" clamp. */
  vector?: boolean;
  /** The element that visibly clips the content; needed when the source can exceed the screen. */
  clipTo?: RefObject<HTMLElement | null>;
}

/**
 * Cursor-following magnifier. Load-bearing rules:
 * 1. Move by CSS transform through a ref, not React state (stutters on large images).
 * 2. Redraw on rAF while open, or an animated GIF freezes under a still cursor.
 * 3. Draw with the destination-rect drawImage, never a source sub-rect: a viewBox-only SVG
 *    reports 300x150, and sampling past it gives a blank lens.
 * 4. Normalise against getBoundingClientRect: app zoom on Android/remote scales the rects.
 * 5. The pointer must be inside `clipTo` too: a zoomed picture's rect extends past its pane.
 *
 * Never call getImageData/toDataURL: canvas tainting blocks read-back.
 */
export function Loupe({
  resolveSource, displayScale, diameter = LOUPE_DIAMETER, magnification = 2.5, vector = false,
  clipTo,
}: LoupeProps) {
  const lensRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const pointer = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    const onMove = (e: PointerEvent) => { pointer.current = { x: e.clientX, y: e.clientY }; };
    const onLeave = () => { pointer.current = null; };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerleave', onLeave);

    let raf = requestAnimationFrame(function draw() {
      raf = requestAnimationFrame(draw);
      const lens = lensRef.current;
      const canvas = canvasRef.current;
      if (!lens || !canvas) return;

      // Hide (not switch off) under a dialog's scrim. Not gated on document.hasFocus(), which
      // is false in iframes and headless pages.
      if (scrimIsUp()) {
        lens.style.visibility = 'hidden';
        return;
      }

      const p = pointer.current;
      // A lens over its own off button or the find bar is a trap: controls mark
      // themselves `data-loupe-block`.
      if (p) {
        for (const el of Array.from(document.querySelectorAll('[data-loupe-block]'))) {
          if (pointInRect(p.x, p.y, el.getBoundingClientRect())) {
            lens.style.visibility = 'hidden';
            return;
          }
        }
      }
      // Outside the clipping pane there is nothing on screen to magnify.
      if (p && clipTo?.current && !pointInRect(p.x, p.y, clipTo.current.getBoundingClientRect())) {
        lens.style.visibility = 'hidden';
        return;
      }

      const hit = p ? resolveSource(p.x, p.y) : null;
      if (!p || !hit) { lens.style.visibility = 'hidden'; return; }

      const rect = hit.el.getBoundingClientRect();
      if (rect.width < diameter || rect.height < diameter) {
        lens.style.visibility = 'hidden';
        return;
      }

      lens.style.visibility = 'visible';
      lens.style.transform = `translate(${p.x - diameter / 2}px, ${p.y - diameter / 2}px)`;

      const ctx = canvas.getContext('2d');
      if (!ctx) return;   // jsdom, and a real defense on a context-starved device

      // Don't magnify a raster past its native resolution; vectors magnify freely.
      const naturalW = (hit.el as HTMLImageElement).naturalWidth || rect.width;
      const shownRatio = rect.width / naturalW;          // <1 when already downscaled
      const factor = vector
        ? magnification
        : Math.max(1, Math.min(magnification, (8 * shownRatio) / Math.max(displayScale, 0.01)));

      const w = rect.width * factor;
      const h = rect.height * factor;
      const nx = (p.x - rect.left) / rect.width;         // 0..1 across the source
      const ny = (p.y - rect.top) / rect.height;

      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(hit.el, diameter / 2 - nx * w, diameter / 2 - ny * h, w, h);
      drawCentreMark(ctx, diameter / 2);
    });

    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerleave', onLeave);
    };
  }, [resolveSource, displayScale, diameter, magnification, vector, clipTo]);

  return (
    <OverlayPanel
      layer={2}
      ref={lensRef}
      aria-hidden
      // L2 so the lens floats over the pill (L1) it was switched on from.
      className="fixed top-0 left-0 pointer-events-none p-0"
      style={{
        width: diameter,
        height: diameter,
        borderRadius: '50%',
        visibility: 'hidden',
        // The panel's 1px border vanishes on pictures: a dark ring plus a light inner line.
        boxShadow: '0 0 0 1px rgba(0,0,0,0.55), inset 0 0 0 1px rgba(255,255,255,0.35), 0 6px 18px rgba(0,0,0,0.4)',
      }}
    >
      <canvas ref={canvasRef} width={diameter} height={diameter} />
    </OverlayPanel>
  );
}
