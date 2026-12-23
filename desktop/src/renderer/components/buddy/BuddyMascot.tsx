import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTheme } from '../../state/theme-context';
import { useThemeMascot } from '../../hooks/useThemeMascot';
import { useAttentionSummary } from '../../hooks/useAttentionSummary';
import { useMascotMood, MOOD_POSE } from './mascot-mood';
import { MascotRig, type RigMotion } from '../mascot/MascotRig';
import { purifySvgMarkup } from '../mascot/sanitize-rig-svg';
import type { PoseName } from '../mascot/mascot-poses';
import { defaultMascotPaint } from '../mascot/default-mascot-paint';
import { useCurrentPlatform } from '../../platform';

const DRAG_THRESHOLD_PX = 4;
// Slack around the drawn outline, so thin arms and feet are easy to grab.
const HIT_SLOP_PX = 4;
// 112px mascot window (main: MASCOT_SIZE).
const MASCOT_PX = 112;

/**
 * Is this point (window coordinates) on the DRAWN body, not the empty rest of the window? A
 * rig is hit-tested against its painted shapes with HIT_SLOP_PX around the point; flat art
 * uses the artwork's box (rig contract headroom: 5/30 above, 2/30 below, ~3/30 each side).
 */
function pointOnBody(x: number, y: number, rigHost: HTMLElement | null, size: number): boolean {
  if (!rigHost) {
    return x >= size * 3 / 30 && x <= size * 27 / 30 && y >= size * 5 / 30 && y <= size * 28 / 30;
  }
  // No hit-testing (jsdom): the whole window counts.
  if (typeof document.elementFromPoint !== 'function') return true;
  const S = HIT_SLOP_PX;
  for (const [dx, dy] of [[0, 0], [S, 0], [-S, 0], [0, S], [0, -S]]) {
    const el = document.elementFromPoint(x + dx, y + dy);
    if (el instanceof SVGElement && !(el instanceof SVGSVGElement) && rigHost.contains(el)) return true;
  }
  return false;
}
// Drag velocity is normalized to an 80px window before feeding the limb springs.
const DRAG_VELOCITY_GAIN = (80 / 112) * 2.4;
// Drag state, anchored in the window's OWN coordinates: each move sends the cursor's offset
// from the grab point and main adds it to the window position. Never use e.screenX/Y: on
// Wayland a window's origin never updates, so the buddy bounces. windowTravelX/Y (how far we
// have asked main to move) makes e.clientX differences exact for travel and velocity.
interface DragState {
  grabOffsetX: number;
  grabOffsetY: number;
  lastVirtualX: number;
  lastVirtualY: number;
  windowTravelX: number;
  windowTravelY: number;
  lastMoveTime: number;
  totalTravel: number;
  pointerId: number;
}

export interface MascotDockState { mode: 'free' | 'docked' | 'peeking'; edge: string | null; }

// No props: `window.claude.buddy` is the mascot's only input.
export function BuddyMascot() {
  const { theme, activeTheme, reducedEffects } = useTheme();
  // His pose follows the status dots (mascot-mood.ts). The summary hook pulls on mount.
  const summary = useAttentionSummary();
  const { mood, wake } = useMascotMood(summary, reducedEffects);
  const attention = mood === 'alert';

  // Theme rig, else theme flat art (wrapper effects only, no limbs or peek hands), else the
  // default rig.
  const rigUrl = activeTheme?.mascot?.rig ?? null;

  // Dock/peek state pushed from main; buddy.css transitions it by data attributes.
  const [dock, setIpcDock] = useState<MascotDockState>({ mode: 'free', edge: null });
  // Leaving a SIDE peek overshoots past vertical before settling.
  const [swing, setSwing] = useState<'left' | 'right' | null>(null);
  const swingTimerRef = useRef<NodeJS.Timeout | null>(null);
  const triggerSwing = useCallback((edge: 'left' | 'right') => {
    setSwing(edge);
    if (swingTimerRef.current) clearTimeout(swingTimerRef.current);
    swingTimerRef.current = setTimeout(() => setSwing(null), 230);
  }, []);
  const prevDockRef = useRef<MascotDockState>({ mode: 'free', edge: null });
  useEffect(() => {
    const off = window.claude?.buddy?.onMascotState?.((s: MascotDockState) => {
      const prev = prevDockRef.current;
      prevDockRef.current = s;
      if (
        prev.mode === 'peeking' && (prev.edge === 'left' || prev.edge === 'right') &&
        s.mode !== 'peeking'
      ) {
        triggerSwing(prev.edge as 'left' | 'right');
      }
      setIpcDock(s);
    });
    return off;
  }, [triggerSwing]);

  // Hovering a peeking buddy stands him up while the cursor stays on him. Not a dock change
  // (only a click brings him out), so it lives here and is hover-held, never timed.
  const [hopping, setHopping] = useState(false);
  // Hover is armed only after a real pointer leave; a press disarms it, so a drag that ends in
  // peek does not pop straight back out under the cursor.
  const hoverArmedRef = useRef(true);
  // Mirror of `hopping` for the pointer handlers.
  const hoppingRef = useRef(false);
  hoppingRef.current = hopping;
  // "Pointer is on his drawn body". Main is told, to make the rest click-through.
  const onBodyRef = useRef(false);
  // Body-only hits on Windows/macOS only: Linux cannot pass clicks through (Wayland), so a miss
  // there would just swallow the click. Linux and unknown platforms use the whole window.
  const platform = useCurrentPlatform();
  const bodyOnlyRef = useRef(false);
  bodyOnlyRef.current = platform === 'win32' || platform === 'darwin';
  const isOnBody = useCallback((x: number, y: number) =>
    !bodyOnlyRef.current || pointOnBody(x, y, rigHostRef.current, MASCOT_PX), []);
  const enterBody = useCallback(() => {
    if (dock.mode !== 'peeking') return;
    if (!hoverArmedRef.current) return; // still holding the post-drag/press state
    if (dock.edge === 'left' || dock.edge === 'right') triggerSwing(dock.edge);
    setHopping(true);
  }, [dock.mode, dock.edge, triggerSwing]);
  const leaveBody = useCallback(() => {
    hoverArmedRef.current = true; // a real leave: the next enter counts
    setHopping(false);
  }, []);
  const setOnBody = useCallback((over: boolean) => {
    if (over === onBodyRef.current) return;
    onBodyRef.current = over;
    window.claude?.buddy?.mascotHit?.(over);
    if (over) enterBody(); else leaveBody();
  }, [enterBody, leaveBody]);
  // Re-assert on mount so a reloaded renderer and main agree nothing is hovered.
  useEffect(() => { window.claude?.buddy?.mascotHit?.(false); }, []);
  // Any dock change ends a hop.
  useEffect(() => { setHopping(false); }, [dock.mode, dock.edge]);
  useEffect(() => () => {
    if (swingTimerRef.current) clearTimeout(swingTimerRef.current);
  }, []);

  const [grabbed, setGrabbed] = useState(false);
  // A press is a CLICK until it travels: the grab cursor and pressed face appear only once a
  // real drag starts, so he never reads as a drag handle only.
  const [dragging, setDragging] = useState(false);

  // Everything reads `peeking`, not dock.mode, so a hop stays consistent.
  const peeking = dock.mode === 'peeking' && !hopping;
  const sidePeek = peeking && (dock.edge === 'left' || dock.edge === 'right');
  // A tucked-in buddy never shows the notification pose (both at once draws over itself, and
  // he must stay dockable). It plays whenever he is out. Main's pop-out lands one message
  // after the attention broadcast, so one frame of tuck is expected.
  const showAttention = attention && !peeking;
  const variantMascot = useThemeMascot(showAttention ? 'shocked' : 'idle');
  const welcomeMascot = useThemeMascot('welcome');
  const flatMascot = variantMascot ?? welcomeMascot;
  const useRig = !!rigUrl || !flatMascot;
  // Resting is 'idle'; the chevron-eye face is 'pressed'.
  const pose: PoseName = peeking
    ? (dock.edge === 'left' ? 'peek-left' : dock.edge === 'right' ? 'peek-right' : 'peek')
    : showAttention
      ? 'shocked'
      : dragging // a press alone must not change the face
        ? 'pressed'
        : MOOD_POSE[mood];
  const dragRef = useRef<DragState | null>(null);
  // A ref: pointermove-rate state would re-render 60×/s.
  const motionRef = useRef<RigMotion>({ vx: 0, vy: 0, dragging: false });
  const rigHostRef = useRef<HTMLDivElement>(null);

  // rAF-coalesced move IPC, one per frame with the latest offset: unthrottled moves queue stale
  // positions in main and drag feels laggy.
  const pendingTargetRef = useRef<{ x: number; y: number } | null>(null);
  const rafIdRef = useRef<number | null>(null);

  const flushPendingMove = useCallback(() => {
    rafIdRef.current = null;
    const target = pendingTargetRef.current;
    if (!target) return;
    pendingTargetRef.current = null;
    window.claude?.buddy?.moveMascot?.({ localDx: target.x, localDy: target.y });
    // Counted here, not per pointermove: only the last offset in a frame is sent.
    const st = dragRef.current;
    if (st) { st.windowTravelX += target.x; st.windowTravelY += target.y; }
  }, []);

  const cancelPendingMove = useCallback(() => {
    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
    pendingTargetRef.current = null;
  }, []);

  // No stranded rAF callback sending IPCs after unmount.
  useEffect(() => cancelPendingMove, [cancelPendingMove]);

  const endDrag = useCallback((notifyMain: boolean) => {
    const wasDragging = !!dragRef.current && dragRef.current.totalTravel > DRAG_THRESHOLD_PX;
    dragRef.current = null;
    motionRef.current = { vx: 0, vy: 0, dragging: false };
    setGrabbed(false);
    setDragging(false);
    // Snap detection runs main-side.
    if (notifyMain && wasDragging) window.claude?.buddy?.dragEnded?.();
  }, []);

  const onPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    // Only the main button (touch and pen are 0 too): a right or middle click must not open the chat or drag him.
    if (e.button > 0) return;
    // A press on the empty part of the window is not a press on him (Windows/macOS only).
    if (!isOnBody(e.clientX, e.clientY)) return;
    hoverArmedRef.current = false;
    // Capture keeps move/up coming when a fast drag leaves the window.
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    dragRef.current = {
      // The cursor's offset inside the window: the fixed anchor for the whole drag.
      grabOffsetX: e.clientX,
      grabOffsetY: e.clientY,
      lastVirtualX: e.clientX,
      lastVirtualY: e.clientY,
      windowTravelX: 0,
      windowTravelY: 0,
      lastMoveTime: performance.now(),
      totalTravel: 0,
      pointerId: e.pointerId,
    };
    setGrabbed(true);
  }, [isOnBody]);

  const onPointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const st = dragRef.current;
    if (!st) {
      // While hopped out, the whole window holds him out, or standing up moves him off a still
      // cursor and he loops.
      setOnBody(hoppingRef.current || isOnBody(e.clientX, e.clientY));
      return;
    }
    // Only this window-independent position may be differenced (see DragState).
    const virtualX = st.windowTravelX + e.clientX;
    const virtualY = st.windowTravelY + e.clientY;
    const dx = virtualX - st.lastVirtualX;
    const dy = virtualY - st.lastVirtualY;
    if (dx === 0 && dy === 0) return;
    const now = performance.now();
    const dt = Math.max(1, now - st.lastMoveTime);
    st.lastVirtualX = virtualX;
    st.lastVirtualY = virtualY;
    st.lastMoveTime = now;
    st.totalTravel += Math.abs(dx) + Math.abs(dy);
    if (st.totalTravel > DRAG_THRESHOLD_PX) {
      setDragging(true);
      // Smoothed px per 16ms frame.
      const m = motionRef.current;
      m.dragging = true;
      m.vx = 0.7 * m.vx + 0.3 * (dx / dt) * 16 * DRAG_VELOCITY_GAIN;
      m.vy = 0.7 * m.vy + 0.3 * (dy / dt) * 16 * DRAG_VELOCITY_GAIN;
      // Recomputed from the anchor each time, so nothing accumulates.
      pendingTargetRef.current = { x: e.clientX - st.grabOffsetX, y: e.clientY - st.grabOffsetY };
      if (rafIdRef.current === null) {
        rafIdRef.current = requestAnimationFrame(flushPendingMove);
      }
    }
  }, [flushPendingMove, setOnBody, isOnBody]);

  const onPointerUp = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    // Flush the unsent move, or he ends one frame behind the cursor.
    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
    flushPendingMove(); // one send path keeps windowTravel right

    const st = dragRef.current;
    const wasClick = !!st && st.totalTravel <= DRAG_THRESHOLD_PX;
    if (st) { try { e.currentTarget.releasePointerCapture(st.pointerId); } catch { /* ignore */ } }
    endDrag(true);
    if (wasClick && window.claude?.buddy?.toggleChat) window.claude.buddy.toggleChat();
  }, [flushPendingMove, endDrag]);

  // The OS can revoke capture or send pointercancel, and then pointerup never fires.
  const onLostPointerCapture = useCallback(() => { cancelPendingMove(); endDrag(true); }, [cancelPendingMove, endDrag]);
  const onPointerCancel = useCallback(() => { cancelPendingMove(); endDrag(true); }, [cancelPendingMove, endDrag]);
  const onPointerLeave = useCallback(() => {
    if (dragRef.current) return; // a captured drag owns the pointer
    setOnBody(false);
  }, [setOnBody]);

  return (
    <div
      className={[
        'mascot-wrap',
        dragging ? 'mascot-grabbed' : '',
        // Flat art breathes at the wrapper; rigs breathe themselves, and both would compound.
        !useRig && !reducedEffects && !grabbed && !peeking ? 'mascot-breathing' : '',
      ].filter(Boolean).join(' ')}
      style={{
        width: MASCOT_PX,
        height: MASCOT_PX,
        // No -webkit-app-region: drag: on Windows the OS then eats every pointer event and the click
        // never fires. Drag goes through buddy.moveMascot. Arrow cursor until really dragging.
        cursor: dragging ? 'grabbing' : 'default',
        background: 'transparent',
        // No scroll/pan gestures.
        touchAction: 'none',
        // Theme tints for the default rig; rigs with authored fills ignore them.
        ['--rig-accent' as string]: 'var(--accent)',
        ['--rig-on-accent' as string]: 'var(--on-accent)',
        ['--rig-line' as string]: 'var(--fg)',
        // These also reach the cloned PeekHands and the fallback art.
        ...defaultMascotPaint(theme),
      }}
      onPointerEnter={wake}
      onPointerDown={(e) => { wake(); onPointerDown(e); }}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onLostPointerCapture={onLostPointerCapture}
      onPointerCancel={onPointerCancel}
      onPointerLeave={onPointerLeave}
    >
      {/* Sink layer: dock transforms and the lean, via data attributes in buddy.css. */}
      <div
        className="mascot-sink"
        // Force 'free' during a hop (dock.mode is still 'peeking'), or only the pose changes and he
        // stays sunk.
        data-dock-mode={dock.mode === 'peeking' && !peeking ? 'free' : dock.mode}
        data-dock-edge={dock.edge ?? ''}
        data-swing={swing ?? ''}
      >
        {/* Its own element INSIDE the sink: CSS applies `rotate` before `transform`, so one element
            would swing the translated body out of the window. */}
        <div className="mascot-lean" style={{ width: '100%', height: '100%' }}>
          {/* Toggle a class rather than remount by key, which would lose the rig's springs and the host
              PeekHands observes. */}
          <div className={showAttention && !reducedEffects ? 'mascot-bounce' : ''} style={{ width: '100%', height: '100%' }}>
            {useRig ? (
              <div ref={rigHostRef} style={{ width: '100%', height: '100%' }}>
                <MascotRig svgUrl={rigUrl} pose={pose} motionRef={motionRef} reducedEffects={reducedEffects} motionStyle={mood === 'sleep' && !peeking ? 'sleepy' : 'chill'} hitTestable />
              </div>
            ) : (
              <img
                src={flatMascot!}
                alt=""
                style={{ width: '100%', height: '100%', pointerEvents: 'none' }}
                // No native HTML drag of the image.
                draggable={false}
              />
            )}
          </div>
        </div>
      </div>
      {/* Grip mittens stay pinned to the screen edge, outside the sink/lean. Rig-only. */}
      {useRig && sidePeek && (
        // Keyed by rig so a theme switch never keeps the old theme's mittens.
        <PeekHands key={rigUrl ?? 'default'} side={dock.edge as 'left' | 'right'} rigHostRef={rigHostRef} />
      )}
    </div>
  );
}

/**
 * Clones the rig's `rig-hand-peek-<side>` art into two edge-pinned SVGs. Nothing if the rig
 * has none.
 */
function PeekHands({ side, rigHostRef }: { side: 'left' | 'right'; rigHostRef: React.RefObject<HTMLDivElement | null> }) {
  const [handSvg, setHandSvg] = useState<string | null>(null);

  // A theme switch swaps the rig inside the host without changing props, so observe the DOM.
  useEffect(() => {
    const host = rigHostRef.current;
    if (!host) return;
    let cancelled = false;
    const extract = () => {
      if (cancelled) return;
      const svg = host.querySelector('svg');
      const hand = svg?.querySelector<SVGGElement>(`#rig-hand-peek-${side}`) ?? null;
      // No rig yet, or no mittens: the observer fires again.
      if (!svg || !hand) return;
      // The group ships display:none and getBBox needs it rendered: flip, measure, flip back (we
      // observe childList only, so this does not re-trigger).
      const prevDisplay = hand.style.display;
      hand.style.display = '';
      let bbox: DOMRect | null = null;
      try { bbox = hand.getBBox(); } catch { /* detached or unrenderable: skip */ }
      hand.style.display = prevDisplay;
      if (!bbox || !bbox.width || !bbox.height) return;
      const clone = hand.cloneNode(true) as SVGGElement;
      clone.style.display = '';
      clone.removeAttribute('id'); // no duplicate ids
      const pad = 0.4; // room for the stroke
      // Re-serializing live DOM and re-parsing can change meaning, so sanitize again.
      setHandSvg(purifySvgMarkup(
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${bbox.x - pad} ${bbox.y - pad} ${bbox.width + pad * 2} ${bbox.height + pad * 2}" width="100%" height="100%">${clone.outerHTML}</svg>`,
      ));
    };
    extract(); // the rig may already be there
    const obs = new MutationObserver(extract);
    obs.observe(host, { childList: true, subtree: true });
    return () => { cancelled = true; obs.disconnect(); };
  }, [side, rigHostRef]);

  if (!handSvg) return null;
  // Grip geometry as fractions of the window.
  const H = 0.17;
  const mitten = (centerFrac: number, tilt: number) => (
    <div
      aria-hidden="true"
      style={{
        position: 'absolute',
        [side]: 0,
        top: `${(centerFrac - H / 2) * 100}%`,
        width: '15%',
        height: `${H * 100}%`,
        rotate: `${tilt}deg`,
        pointerEvents: 'none',
      }}
      dangerouslySetInnerHTML={{ __html: handSvg }}
    />
  );
  // Center the grips on the leaning BODY, not the window. The top edge
  // (GRIP_CENTER − HALF_GAP − H/2) must stay ≥ 0 or the top mitten clips.
  const GRIP_CENTER = 0.46;
  const HALF_GAP = 0.34;
  return (
    <>
      {mitten(GRIP_CENTER - HALF_GAP, side === 'right' ? -4 : 4)}
      {mitten(GRIP_CENTER + HALF_GAP, side === 'right' ? 4 : -4)}
    </>
  );
}
