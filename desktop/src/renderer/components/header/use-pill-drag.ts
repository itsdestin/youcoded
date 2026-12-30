// The session strip's drag: in-strip reorder, the settle glide, hover peek and cross-window tear-off.
import React, { useState, useRef, useCallback, useEffect, useLayoutEffect, useMemo } from 'react';
import { type SwitchCause } from '../../state/switch-marks';
import { SessionStatusColor } from '../StatusDot';
import { packSessions, PILL_GAP, type SessionMeasurement, type PackResult } from '../header/pack-sessions';
import { type PillMetrics } from '../header/pill-metrics';
import { nextSlotId, clampFloatLeft, layoutRects, reorderIndices, neighbourOffsets, mapToSettled, DRAG_TUNE, type PillRect } from '../header/drag-order';
import { chooseTearOffModel, dragCarriesSession, readSessionDrag, writeSessionDrag, beginLocalSessionDrag, endLocalSessionDrag, localSessionDrag } from '../../session-drag-model';
import { isWatchedChat } from '../../state/watch-state';
import { dragNeverStarted } from '../../stuck-drag';
import { type SessionEntry } from './session-marks';
import { flowDots, COLLAPSED_PILL_PX, VEIL_PX } from './pill-flow';
import { OVERFLOW_CHIP_PX, stripBudget } from './use-pill-packing';

// A stable empty map for the non-dragging render (no new Map per frame).
const EMPTY_OFFSETS: ReadonlyMap<string, number> = new Map();

/** How long the cursor must rest on a dot before its name peeks open. A peek widens the row and the centred strip
 *  re-lays out, so it must be MEANT: a hand crossing dots, or drifting after a drop, would open and close one
 *  within a few frames and shift the whole row. Once a peek is open, the next dot switches at once. */
const PEEK_DWELL_MS = 150;

// A 1x1 transparent canvas for setDragImage: the compositor carries nothing visible and the strip draws the pill
// in hand itself (handleDragStart).
let blankCanvas: HTMLCanvasElement | null = null;
function blankDragImage(): HTMLCanvasElement {
  if (!blankCanvas) {
    blankCanvas = document.createElement('canvas');
    blankCanvas.width = 1;
    blankCanvas.height = 1;
  }
  return blankCanvas;
}

/** Press, hover, reorder and tear-off for the pill row (and the menu rows' pointer path). The rules are in
 *  .claude/rules/session-strip-motion.md and multi-window-detach.md; read them before changing anything here. */
export function usePillDrag({ sessions, activeSessionId, sessionStatuses, onSelectSession, onReorderSessions, viewer, phoneRef, pillBarRef, packRef, metrics, measurementsOf }: {
  sessions: SessionEntry[];
  activeSessionId: string | null;
  sessionStatuses?: Map<string, SessionStatusColor>;
  onSelectSession: (id: string, cause?: SwitchCause, ev?: { timeStamp?: number; type?: string; detail?: number }) => void;
  onReorderSessions?: (fromIndex: number, toIndex: number) => void;
  viewer?: boolean;
  phoneRef: React.RefObject<boolean>;
  pillBarRef: React.RefObject<HTMLDivElement | null>;
  packRef: React.RefObject<PackResult>;
  metrics: Map<string, PillMetrics>;
  measurementsOf: () => SessionMeasurement[];
}) {
  const leaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  // THE DRAG VISUALS ARE STATE, NOT THE isDragging REF. pointerup flips the ref at once, but the drop commits
  // later (after the dropResolve round trip), and a render in that gap (the last pointermove's own, when a hand
  // lifts while moving) would unmount the twin and draw the pill back at its ORIGIN. `dragActive` is set with the
  // first real move and cleared only by releaseVisuals, in the same render as the reorder.
  const [dragActive, setDragActive] = useState(false);
  const hoveredRef = useRef<string | null>(null);
  // What the last pointer was. A finger gets no hover peek: after a tap the browser reports a mouse "hover" at
  // the tap point that never leaves, so the dot would open and stay a wide neighbour through the next drag.
  const lastPointerType = useRef<string>('mouse');
  hoveredRef.current = hoveredId;
  const enterTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The row STAYS on the drag's pack after a drop: a re-run of the packer on the new order may open a different
  // pill and re-centre the row under the cursor. Released when the pointer leaves the strip, on the next press or
  // when the session list changes, never by a timer: nothing moves under a still hand.
  const [postDropHold, setPostDropHold] = useState(false);
  useEffect(() => { setPostDropHold(false); }, [sessions.length]);
  /* ── Pointer-event drag state ──────────────────────────── */
  // Keyed by SESSION ID, not index — see header/drag-order.ts.
  const [dragId, setDragId] = useState<string | null>(null);
  const [overId, setOverId] = useState<string | null>(null);
  // The strip's pill geometry, MEASURED ONCE at pointer-down. A ref: writing it must not schedule a render.
  // Frozen rather than re-measured per move because getBoundingClientRect() includes the neighbours' translateX,
  // which would feed back into "which pill am I over?" (chatter at boundaries, drifting travel clamp).
  const pillRectsRef = useRef<PillRect[]>([]);
  // The pill in hand's left (CSS px), clamped to the strip; null when nothing is in hand. Only X: downward motion
  // is tear-off, never a Y offset.
  const [dragLeft, setDragLeft] = useState<number | null>(null);
  // The cursor's x when the drag started. The twin is drawn at ITS IN-FLOW BOX plus how far the cursor moved
  // since, never anchored to a fraction of the pill under the cursor: a drag usually starts while the row is still
  // reflowing from the select-on-press, and a cursor-anchored twin parts from its box by the rest of that reflow,
  // onto the dot behind.
  const dragStartX = useRef(0);
  // The cursor's last x, for the rAF loop that positions the twin.
  const cursorXRef = useRef(0);
  // The twin's `left` and `width` as React first mounted it, never changed by React after: a pointermove render
  // may commit after this frame's rAF and overwrite its fresh value (the twin alternates every other frame). The
  // rAF loop is the only writer after mount.
  const twinMount = useRef<{ left: number; width: number | undefined } | null>(null);
  // The pack the row is settling INTO, computed at pointer-down (pressed session active when the mode selects on
  // press). Used for the whole drag, so a resize cannot repack under the cursor and geometry matches the row.
  const frozenPackRef = useRef<PackResult | null>(null);
  // The bar's left edge at pointer-down. A select-on-press re-centres the strip as the row reshapes, sliding the
  // bar; the synthetic geometry is read shifted by however far the bar has moved since press.
  const barLeftAtPress = useRef(0);
  // Mirror of overId for the move handler: the next slot depends on the current one (the yield line is crossed
  // early forward and late back), so it must be read at event time.
  const overIdRef = useRef<string | null>(null);
  // Which way the pill is travelling, with a dead-band (DRAG_TUNE.deadband):
  // `extreme` is the furthest the cursor has gone in the current direction, and
  // the direction flips only once the cursor has come back that far from it.
  const travel = useRef<{ dir: -1 | 0 | 1; extreme: number }>({ dir: 0, extreme: 0 });
  // The settle glide after a drop (layout effect below). `settleRef` is armed in the same batch as the reorder.
  // It records where EVERY pill was drawn at the drop, keyed by id (the held pill via its twin), so all glide:
  // neighbours step aside by a computed width that differs from the real one by a few px, and would hop.
  const settleRef = useRef<{ heldId: string; lefts: Map<string, number> } | null>(null);
  const [settle, setSettle] = useState<{ heldId: string; deltas: Map<string, number>; phase: 'hold' | 'glide' } | null>(null);
  // Mirror for the rAF loop, which keeps the flow running through the settle.
  const settleStateRef = useRef(settle);
  settleStateRef.current = settle;
  // True for the one render in which the DOM order changes after a drop.
  // Neighbours' transforms drop to zero in that same render, and their DOM
  // position moves by exactly the amount the transform was — so their
  // transition must be OFF for it, or they would visibly jump and then glide
  // back to where they already were.
  const [reorderQuiet, setReorderQuiet] = useState(false);
  // Track whether pointer moved enough to distinguish drag from click
  const dragOrigin = useRef<{ x: number; y: number } | null>(null);
  const isDragging = useRef(false);
  // Suppress the click that fires after a drag release
  const suppressClick = useRef(false);
  // Chrome-style live tear-off: far enough below the header, spawn the new window mid-drag and stream cursor
  // positions to it. A ref (no re-render per frame); `pending` guards the async spawn so the IPC fires once.
  const liveDetachedWindowId = useRef<number | null>(null);
  const liveDetachPending = useRef(false);
  // Where inside the grabbed pill the cursor sat at pointerdown, so a live tear-off places the new window with the
  // cursor over the same spot on the pill.
  const grabOffsetInPill = useRef<{ x: number; y: number }>({ x: 40, y: 12 });
  const pointerCaptureEl = useRef<HTMLElement | null>(null);
  const pointerCaptureId = useRef<number | null>(null);
  // Cross-window re-dock: true while another window drags a pill over this strip (drop-target highlight).
  const [incomingDropActive, setIncomingDropActive] = useState(false);
  // Listen for cross-window cursor updates from main — fires ~30Hz while
  // a peer window is dragging a pill. We hit-test each update against our
  // own strip's bounding box to decide whether to show the drop highlight.
  useEffect(() => {
    const det = (window as any).claude?.detach;
    if (!det?.onCrossWindowCursor) return;
    const unsub = det.onCrossWindowCursor(({ screenX, screenY }: { screenX: number; screenY: number }) => {
      const bar = pillBarRef.current;
      if (!bar) { setIncomingDropActive(false); return; }
      // Ignore cursor broadcasts originating from our own drag — the source
      // window also receives these but shouldn't highlight its own strip.
      if (isDragging.current) { setIncomingDropActive(false); return; }
      const rect = bar.getBoundingClientRect();
      const localX = screenX - window.screenX;
      const localY = screenY - window.screenY;
      const inside =
        localX >= rect.left && localX <= rect.right &&
        localY >= rect.top && localY <= rect.bottom;
      setIncomingDropActive(inside);
    });
    return () => { try { unsub?.(); } catch {} setIncomingDropActive(false); };
  }, []);

  // Mirror of dragId for the same reason.
  const dragIdRef = useRef<string | null>(null);
  useEffect(() => { dragIdRef.current = dragId; }, [dragId]);


  // No hover peek after a drop until the cursor LEAVES the strip or presses again: the pill settles out from
  // under the cursor, which rests on a neighbouring dot, and a peek there re-centres the row inside the settle.
  // A travel distance is not enough (a hand keeps moving after release); PEEK_DWELL_MS is the other guard.
  const hoverLock = useRef<{ x: number } | null>(null);
  const handleEnter = useCallback((id: string) => {
    if (hoverLock.current !== null) return;
    if (lastPointerType.current === 'touch') return;   // see lastPointerType
    // A pack-expanded pill already shows its name — there is nothing to
    // reveal, and setting hoveredId would only cost a render.
    if (packRef.current.expanded.has(id)) return;
    // Widths freeze for the duration of a drag: dragging OVER a pill must not
    // trigger its hover reveal and grow the row under the cursor.
    if (dragIdRef.current !== null) return;
    if (leaveTimer.current) { clearTimeout(leaveTimer.current); leaveTimer.current = null; }
    if (enterTimer.current) { clearTimeout(enterTimer.current); enterTimer.current = null; }
    // A peek already open follows the cursor at once; the first one waits for
    // the hand to rest (PEEK_DWELL_MS).
    if (hoveredRef.current !== null) { setHoveredId(id); return; }
    enterTimer.current = setTimeout(() => {
      enterTimer.current = null;
      if (dragIdRef.current !== null || hoverLock.current !== null) return;
      setHoveredId(id);
    }, PEEK_DWELL_MS);
  }, []);

  const handleLeave = useCallback(() => {
    // Widths freeze for the duration of a drag, including the pill in hand: a fast drag leaves its own box
    // (mouseleave), and collapsing its peek would shrink it under geometry frozen at peek width, leaving a void.
    if (dragIdRef.current !== null) return;
    if (enterTimer.current) { clearTimeout(enterTimer.current); enterTimer.current = null; }
    leaveTimer.current = setTimeout(() => setHoveredId(null), 80);
  }, []);


  /* ── Pointer-event drag handlers ───────────────────────── */

  // ── Cross-window tear-off model ───────────────────────────────────────────
  // Which mechanism carries a pill OUT of this window and, on 'html-drag', which events carry the reorder inside
  // it too (session-drag-model.ts). The 'html-drag' handlers are after handlePointerUp since they feed the same
  // slot logic. Read once per mount: preload reports it synchronously, and a drag cannot wait.
  const tearOffModel = useMemo(
    () => chooseTearOffModel((window as any).claude?.platformFacts),
    [],
  );

  const handlePointerDown = useCallback((e: React.PointerEvent, sessionId: string, inStrip = false) => {
    // Only primary button
    if (e.button !== 0) return;
    // A viewer never drags (see `viewer`): no capture, no drag state, so the press is just a click.
    if (viewer) return;
    // A finger swipe in the vertical menu belongs to native scrolling, not this drag path. Uses the actual pointer
    // type, so it works in remote browsers and on touchscreen laptops. Taps still select via the row's click.
    if (!inStrip && e.pointerType === 'touch') return;
    // On the phone the name is the one button that opens the menu and there is no row to reorder; a finger's
    // wobble would count as a drag and swallow the tap.
    if (inStrip && phoneRef.current) return;
    // The menu's native drag grip owns vertical reordering; this path ignores Y and its pointer capture can
    // prevent dragstart. Mouse presses elsewhere on a menu row still use this path for tear-off on Windows/macOS.
    if ((e.target as HTMLElement).closest?.('[data-menu-drag-grip]')) return;
    lastPointerType.current = e.pointerType || 'mouse';
    // Another pill's peek closes NOW, before the geometry is frozen: the packer counts it as a dot but it is drawn
    // wide, and the pill in hand would run over it. The pressed pill's own peek stays.
    if (hoveredRef.current !== null && hoveredRef.current !== sessionId) {
      if (enterTimer.current) { clearTimeout(enterTimer.current); enterTimer.current = null; }
      setHoveredId(null);
    }
    dragOrigin.current = { x: e.clientX, y: e.clientY };
    isDragging.current = false;
    travel.current = { dir: 0, extreme: e.clientX };

    const s = sessions.find(x => x.id === sessionId);
    if (!s) return;
    // Capture label + color eagerly so pointermove can start immediately
    setDragId(s.id);
    // Hover is deliberately NOT cleared here: it would collapse the open peek on mouse-down and the click would
    // re-expand the same pill (open → shut → open). The peek stays and becomes the active label.

    const barEl = pillBarRef.current;
    // The strip selects the instant you press, like Chrome. That reshapes the row while a drag may be starting on
    // it, so the geometry below is SYNTHETIC: the row the drag is judged against is the one being settled into.
    // Menu rows never select on press.
    const selectsNow = inStrip && sessionId !== activeSessionId;
    const activeForDrag = selectsNow ? sessionId : activeSessionId;
    setPostDropHold(false);   // a press packs afresh — see displayPack

    if (barEl) {
      const barRect = barEl.getBoundingClientRect();
      barLeftAtPress.current = barRect.left;
      const target = packSessions({
        sessions: measurementsOf(), activeId: activeForDrag, budget: stripBudget(barEl), gap: PILL_GAP,
        triggerWidth: 24, overflowChipWidth: OVERFLOW_CHIP_PX,
      });
      frozenPackRef.current = target;
      const visible = sessions.filter(x => target.expanded.has(x.id) || target.collapsed.includes(x.id));
      // A pill's settled width: full measured width if the packer expands it (capped at PackResult.pillBudget),
      // else a dot. The pill in hand keeps its open name, so neighbours step its full width.
      const widthOf = (id: string) => {
        if (!target.expanded.has(id)) return COLLAPSED_PILL_PX;
        return Math.min(metrics.get(id)?.expandedWidth ?? 120, Math.max(COLLAPSED_PILL_PX, target.pillBudget));
      };
      // The row starts where the first pill starts today (the bar's padding).
      const first = barEl.querySelector<HTMLElement>('[data-session-id]');
      const originLeft = first ? first.getBoundingClientRect().left : barRect.left + 6;
      pillRectsRef.current = layoutRects(visible.map(x => ({ id: x.id, width: widthOf(x.id) })), originLeft, PILL_GAP);
    }
    if (selectsNow) onSelectSession(sessionId, 'pill', e);

    // Where in the pill the cursor landed, so a live detach puts the cursor over the pill, not the window corner.
    const pillEl = (e.target as HTMLElement).closest('[data-session-idx]') as HTMLElement | null;
    if (pillEl) {
      const r = pillEl.getBoundingClientRect();
      grabOffsetInPill.current = { x: e.clientX - r.left, y: e.clientY - r.top };
    }

    // Capture on the strip container, not the pill, so capture survives the pill unmounting during a live
    // tear-off. NOT on a mouse press under 'html-drag': a captured pointer can stop Chromium firing dragstart.
    // A finger keeps capture (touch never becomes a browser drag on Linux).
    if (tearOffModel === 'html-drag' && e.pointerType !== 'touch') return;
    const captureEl = (pillBarRef.current ?? (e.target as HTMLElement)) as HTMLElement;
    try { captureEl.setPointerCapture(e.pointerId); } catch { /* container not capturable */ }
    pointerCaptureEl.current = captureEl;
    pointerCaptureId.current = e.pointerId;
  }, [sessions, sessionStatuses, activeSessionId, onSelectSession, metrics, measurementsOf, tearOffModel, viewer]);

  // A press whose release never reached handlePointerUp: 'html-drag' takes no capture, so a release off the strip
  // is lost, and crossing the strip later would drag a pill.
  const abandonPress = useCallback(() => {
    if (dragOrigin.current === null) return;
    const wasDragging = isDragging.current;
    dragOrigin.current = null; isDragging.current = false; overIdRef.current = null;
    setDragId(null); setOverId(null); setDragLeft(null); setDragActive(false);
    setTimeout(() => { suppressClick.current = false; }, 0);
    if (wasDragging && tearOffModel !== 'html-drag') (window as any).claude?.detach?.dragEnded?.();
  }, [tearOffModel]);

  const handlePointerMove = useCallback((e: React.PointerEvent) => {
    if (e.pointerType) lastPointerType.current = e.pointerType;
    // No button held = the release was missed (abandonPress). The dragover
    // feed passes no `buttons`; a live tear-off ends on its captured pointerup.
    if (dragOrigin.current !== null && liveDetachedWindowId.current === null
        && typeof e.buttons === 'number' && (e.buttons & 1) === 0) {
      abandonPress();
      return;
    }
    // Live tear-off continuation — runs even after we've cleared dragId so the
    // detached window keeps following the cursor. Must be checked BEFORE the
    // dragId null-guard below.
    if (liveDetachedWindowId.current !== null) {
      (window as any).claude?.detach?.dragWindowMove?.({
        windowId: liveDetachedWindowId.current,
        screenX: e.screenX,
        screenY: e.screenY,
        offsetX: grabOffsetInPill.current.x,
        offsetY: grabOffsetInPill.current.y,
      });
      return;
    }

    if (dragId === null || !dragOrigin.current) return;

    // Require 5px movement to start drag (prevents accidental drags on click)
    if (!isDragging.current) {
      const dx = e.clientX - dragOrigin.current.x;
      const dy = e.clientY - dragOrigin.current.y;
      if (Math.abs(dx) < 5 && Math.abs(dy) < 5) return;
      isDragging.current = true;
      setDragActive(true);   // see dragActive
      suppressClick.current = true;
      dragStartX.current = e.clientX;   // see dragStartX
      // Tell main this is a real drag — it starts the cross-window cursor
      // ticker so peer windows can highlight their strip as a drop target.
      const draggedSession = sessions.find(x => x.id === dragId);
      if (!draggedSession) return;
      // Not on 'html-drag': that ticker streams SCREEN coordinates to peer
      // windows, which are all zero there — the browser drag tells them itself.
      if (tearOffModel !== 'html-drag' && !isWatchedChat(dragId)) (window as any).claude?.detach?.dragStarted?.({ sessionId: draggedSession.id });
    }

    // The pill in hand floats over the row tracking the cursor 1:1 (no transition or snapping), clamped to the row.
    // Geometry is shifted by how far the bar slid since press (barLeftAtPress), so yield lines are where dots ARE.
    cursorXRef.current = e.clientX;
    const barLeftNow = pillBarRef.current ? pillBarRef.current.getBoundingClientRect().left : barLeftAtPress.current;
    const shift = barLeftNow - barLeftAtPress.current;
    const settled = shift === 0
      ? pillRectsRef.current
      : pillRectsRef.current.map(r => ({ id: r.id, left: r.left + shift, right: r.right + shift }));
    const rects = settled;
    const held = rects.find(r => r.id === dragId);
    // The settled width of the pill in hand is a dot, but the twin is still shrinking towards it: place it by its
    // CURRENT width, judge the slot by the dot it is becoming.
    const heldWidth = held ? held.right - held.left : 0;
    const heldEl = pillBarRef.current?.querySelector<HTMLElement>(`[data-session-id="${CSS.escape(dragId)}"]`);
    const widthNow = heldEl ? heldEl.getBoundingClientRect().width || heldWidth : heldWidth;
    const boxLeft = heldEl ? heldEl.getBoundingClientRect().left : e.clientX;
    const floatLeft = held
      ? clampFloatLeft(rects, boxLeft + (e.clientX - dragStartX.current), widthNow)
      : null;
    // Bar-local against the bar's left edge NOW, for the same reason.
    if (floatLeft !== null) setDragLeft(floatLeft - barLeftNow);

    // Live tear-off: once dragged 60px below the strip, or above or below the window, spawn the peer window now
    // rather than on pointerup. SIDEWAYS never tears off, as in Chrome: the pill is clamped to the row, and a hand
    // reaching for the first slot overshoots the window's edge. Later moves hit the early return above.
    const bar = pillBarRef.current;
    // Never tear off a window's only session (as Chrome). Never on 'html-drag': the browser already carries the
    // pill out, and a drop on a window's body (SessionDropZone) or strip moves it.
    const canLeave = sessions.length > 1 && tearOffModel !== 'html-drag' && !sessions.find((x) => x.id === dragId)?.ended && !isWatchedChat(dragId);
    if (!liveDetachPending.current && bar && dragId !== null && canLeave) {
      const stripRect = bar.getBoundingClientRect();
      const outsideOwnWindow = e.clientY < 0 || e.clientY > window.innerHeight;
      // 60px past the strip's bottom ≈ "this pill is clearly not in the strip
      // anymore" without being so eager that a fumbled drag tears a window.
      const belowStrip = e.clientY > stripRect.bottom + 60;
      if (belowStrip || outsideOwnWindow) {
        liveDetachPending.current = true;
        const draggedSession = sessions.find(x => x.id === dragId);
        if (!draggedSession) return;
        const det = (window as any).claude?.detach;
        if (det?.detachLive) {
          det.detachLive({
            sessionId: draggedSession.id,
            screenX: e.screenX,
            screenY: e.screenY,
            offsetX: grabOffsetInPill.current.x,
            offsetY: grabOffsetInPill.current.y,
          }).then((res: { windowId: number }) => {
            liveDetachedWindowId.current = res?.windowId ?? null;
            // Clear the source window's drag UI immediately. The pill has moved
            // to the detached window; the floating ghost shouldn't linger.
            // Pointer capture stays on pillBarRef so the source keeps getting
            // pointermove (via Electron's mouse passthrough on the new window)
            // and fires pointerup when the user releases.
            setDragId(null);
            setOverId(null);
            overIdRef.current = null;
            setDragLeft(null);
            setDragActive(false);
          }).catch(() => {
            liveDetachPending.current = false;
          });
        }
        return;
      }
    }

    // Which slot: the one the pill's CENTRE is nearest, from the geometry frozen at pointer-down (drag-order.ts).
    // Y is ignored: the pickup range is the window's full height.
    if (!bar) return;
    // A drag from the All Sessions menu has no float; nextSlotId falls back to the nearest pill.
    // The pill is mapped from the row AS DRAWN to the row as it will settle (mapToSettled), because early in a
    // drag the row is still sliding and a dot must yield when the pill visibly reaches it. A pill's drawn left is
    // its offsetLeft, never its rect minus translate: a flow-scaled dot reports a shifted rect and yields late.
    // The yield rule is about the pill's LEADING EDGE reaching a dot's centre, so the visible edge (current twin
    // width) is mapped and the settled-width centre derived from it; otherwise dots yield before the pill arrives.
    const tv = travel.current;
    if (tv.dir >= 0 && e.clientX > tv.extreme) { tv.dir = 1; tv.extreme = e.clientX; }
    else if (tv.dir <= 0 && e.clientX < tv.extreme) { tv.dir = -1; tv.extreme = e.clientX; }
    else if (tv.dir > 0 && e.clientX < tv.extreme - DRAG_TUNE.deadband) { tv.dir = -1; tv.extreme = e.clientX; }
    else if (tv.dir < 0 && e.clientX > tv.extreme + DRAG_TUNE.deadband) { tv.dir = 1; tv.extreme = e.clientX; }
    const leadDrawn = floatLeft !== null
      ? (tv.dir < 0 ? floatLeft : tv.dir > 0 ? floatLeft + widthNow : floatLeft + widthNow / 2)
      : e.clientX;
    const drawn: PillRect[] = [];
    bar.querySelectorAll<HTMLElement>('[data-session-id]').forEach((el) => {
      const id = el.dataset.sessionId;
      if (!id) return;
      const r = el.getBoundingClientRect();
      const left = barLeftNow + el.offsetLeft;
      drawn.push({ id, left, right: left + el.offsetWidth });
      // The veil, decided for THIS move: a dot within VEIL_PX of where the pill is about to be is hidden in the same
      // render (veiledRef); only the rAF loop unveils. A dot the flow is shaping is left alone: veiling it would
      // make it fade in after its jump instead of appearing whole.
      if (floatLeft !== null && id !== dragId && dotIdsRef.current.has(id)
          && r.width >= 1 && el.offsetWidth <= COLLAPSED_PILL_PX + 1 && el.style.getPropertyValue('--flow') === ''
          && r.right > floatLeft - VEIL_PX && r.left < floatLeft + widthNow + VEIL_PX) {
        veiledRef.current.add(id);
      }
    });
    const centre = floatLeft !== null
      ? mapToSettled(drawn, rects, leadDrawn) + (tv.dir < 0 ? heldWidth / 2 : tv.dir > 0 ? -heldWidth / 2 : 0)
      : leadDrawn;
    const next = nextSlotId(rects, dragId, overIdRef.current, centre, tv.dir);
    if (next !== overIdRef.current) { overIdRef.current = next; setOverId(next); }
  }, [dragId, tearOffModel, abandonPress]);

  // A release anywhere while a press is armed (handlePointerUp runs first and
  // disarms, so this catches only the missed ones). pointercancel for a finger
  // only: a mouse's is the browser drag 'html-drag' wants, ended by dragend.
  const pressArmed = dragId !== null;
  useEffect(() => {
    if (!pressArmed) return;
    const onUp = () => abandonPress();
    const onCancel = (e: PointerEvent) => { if (e.pointerType === 'touch') abandonPress(); };
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    return () => {
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
    };
  }, [pressArmed, abandonPress]);

  const handlePointerUp = useCallback((e: React.PointerEvent) => {
    if (isDragging.current) hoverLock.current = { x: e.clientX };   // see hoverLock
    const wasDragging = isDragging.current;
    const releasedDragId = dragId;
    const releasedOverId = overId;
    const releasedSession = releasedDragId !== null
      ? sessions.find(x => x.id === releasedDragId) ?? null
      : null;
    const wasLiveDetached = liveDetachedWindowId.current !== null;
    // Where the pill in hand is DRAWN now: the settle glide starts here. Read off the DOM, since the neighbours'
    // rects include their step-aside transforms.
    const snapshot = new Map<string, number>();
    if (wasDragging && pillBarRef.current) {
      for (const el of Array.from(pillBarRef.current.querySelectorAll<HTMLElement>('[data-session-id]'))) {
        snapshot.set(el.dataset.sessionId!, el.getBoundingClientRect().left);
      }
      const twin = pillBarRef.current.querySelector<HTMLElement>(':scope > div[aria-hidden]');
      if (twin && releasedDragId !== null) snapshot.set(releasedDragId, twin.getBoundingClientRect().left);
    }

    dragOrigin.current = null;
    isDragging.current = false;
    liveDetachedWindowId.current = null;
    liveDetachPending.current = false;
    setTimeout(() => { suppressClick.current = false; }, 0);

    // Drag visuals are not cleared here: they hold until the drop resolves and are released in the same render as
    // the reorder, so the pill never springs back and then jumps.
    const releaseVisuals = () => {
      setDragId(null);
      setOverId(null);
      overIdRef.current = null;
      setDragLeft(null);
      setDragActive(false);   // see dragActive
    };

    // Always tell main the drag ended, even when live detach already cleared dragId: main turns off the detached
    // window's mouse passthrough and focuses it, or it stays click-through forever.
    const det = (window as any).claude?.detach;
    if (wasDragging) det?.dragEnded?.();

    // Chrome-style live tear-off already spawned the new window and handed off
    // ownership mid-drag — nothing to resolve on release.
    if (wasLiveDetached) { releaseVisuals(); return; }

    // Pointer capture is on the strip container, so the browser synthesizes no click on the pill button. Handle
    // selection here for the no-drag case.
    if (!wasDragging) {
      releaseVisuals();
      if (releasedSession) {
        suppressClick.current = true; // guard against onClick double-fire
        onSelectSession(releasedSession.id);
      }
      return;
    }

    if (!releasedSession) { releaseVisuals(); return; }

    // A local drop: reorder, visual release and settle arming land in ONE render, so the DOM order changes in the
    // commit the transforms drop and only the pill in hand has anywhere to go.
    const commitLocal = () => {
      // Both ends resolved against the FULL session list — see drag-order.ts.
      if (releasedOverId !== null && onReorderSessions && releasedDragId !== null) {
        const move = reorderIndices(sessions.map(x => x.id), releasedDragId, releasedOverId);
        if (move) onReorderSessions(move.from, move.to);
      }
      if (snapshot.size > 0) settleRef.current = { heldId: releasedSession.id, lefts: snapshot };
      setReorderQuiet(true);
      setPostDropHold(true);   // see displayPack
      // The drop selects the pill, so its name stays open as the active label;
      // the peek state that kept it open through the drag is done.
      setHoveredId(null);
      releaseVisuals();
      onSelectSession(releasedSession.id);
    };

    // If detach IPC isn't available (remote-shim / Android), fall back to
    // the legacy local-only behavior.
    if (!det?.dropResolve || isWatchedChat(releasedSession.id)) { commitLocal(); return; }

    // Resolve across peer windows: main hit-tests each [data-session-strip] against the cursor. A hit re-docks
    // there; no hit and above or below our viewport detaches to a new window; else local reorder. Sideways is not
    // "outside", as for the live tear-off.
    const clientX = e.clientX;
    const clientY = e.clientY;
    const outsideOwnWindow = clientY < 0 || clientY > window.innerHeight;
    const screenX = (e as any).screenX ?? (window.screenX + clientX);
    const screenY = (e as any).screenY ?? (window.screenY + clientY);

    const resolveAndRoute = async () => {
      let resolved: { targetWindowId: number | null } = { targetWindowId: null };
      try { resolved = await det?.dropResolve?.(); } catch { /* fall through */ }

      const myId = (window as any).__youcodedWindowId;
      const target = resolved?.targetWindowId;

      if (target != null && target !== myId) {
        // Dropped on a peer window's strip → re-dock. The pill leaves this
        // window; nothing here to settle.
        releaseVisuals();
        det?.dragDropped?.({ sessionId: releasedSession.id, targetWindowId: target, insertIndex: 0 });
        return;
      }
      // Outside every strip: spawn a peer window, unless that would empty this one. Not on 'html-drag': this is a
      // finger, and screen coordinates are all zero there; it moves between windows via the pill's menu.
      if (outsideOwnWindow && sessions.length > 1 && tearOffModel !== 'html-drag' && !releasedSession.ended) {
        releaseVisuals();
        det?.detachStart?.({ sessionId: releasedSession.id, screenX, screenY });
        return;
      }
      commitLocal();
    };

    resolveAndRoute();
  }, [dragId, overId, onReorderSessions, sessions, onSelectSession, tearOffModel]);

  // ── 'html-drag' model: the browser owns the gesture ───────────────────────
  // On Linux/Wayland the pill is a native `draggable` and the compositor carries it to any window. Reordering
  // feeds the SAME slot logic as the pointer path from the `dragover` stream. Why not the pointer path plus a
  // mid-gesture handoff: session-drag-model.ts.
  const htmlDragActive = useRef(false);
  // The pill in hand BELOW the row — see the drag stream listener further down.
  const [carried, setCarried] = useState(false);
  const carriedEl = useRef<HTMLDivElement | null>(null);
  const carriedPos = useRef({ x: 0, y: 0 });

  // Clear every trace of the drag. Also the safety net: if another window adopted the pill it unmounts, and
  // dragend fired at a detached node never reaches React.
  const clearHtmlDrag = useCallback(() => {
    htmlDragActive.current = false;
    endLocalSessionDrag();
    dragOrigin.current = null;
    isDragging.current = false;
    setDragId(null);
    setOverId(null);
    overIdRef.current = null;
    setDragLeft(null);
    setDragActive(false);
    setIncomingDropActive(false);
    setCarried(false);
    setTimeout(() => { suppressClick.current = false; }, 0);
  }, []);
  useEffect(() => {
    if (htmlDragActive.current && dragId !== null && !sessions.some((x) => x.id === dragId)) clearHtmlDrag();
  }, [sessions, dragId, clearHtmlDrag]);

  const handleDragStart = useCallback((e: React.DragEvent, sessionId: string) => {
    // Only the 'html-drag' model marks pills draggable, so this fires nowhere
    // else; the guard is against a stray `draggable` ancestor.
    if (tearOffModel !== 'html-drag') { e.preventDefault(); return; }
    const dt = e.dataTransfer;
    writeSessionDrag(dt, sessionId);
    // 'move' is what a session transfer is, and the browser honours it here
    // (it was startDrag's FILE drag that could only offer copy — gone now).
    dt.effectAllowed = 'move';
    // The compositor's picture is INVISIBLE (a 1x1 canvas); the strip draws the pill in hand itself (the twin in
    // the row, the carried ghost below it). Do not give the compositor a snapshot and switch the twin off: the
    // loop that flows the dots around the pill keys off the twin.
    try {
      dt.setDragImage(blankDragImage(), 0, 0);
    } catch { /* jsdom, or a platform without setDragImage: the browser's default picture */ }
    beginLocalSessionDrag({ sessionId, lone: sessions.length <= 1 || isWatchedChat(sessionId) });
    htmlDragActive.current = true;
    suppressClick.current = true;
    dragStartX.current = e.clientX;   // see dragStartX
    // What the first pointermove would have armed (there may be none). DEFERRED a tick, and this is load-bearing:
    // `dragActive` renders the pill in its slot `visibility: hidden`, and Chromium ABORTS a drag whose source is
    // hidden synchronously inside dragstart.
    setTimeout(() => {
      if (!htmlDragActive.current) return;   // already ended — nothing to arm
      isDragging.current = true;
      setDragActive(true);   // see dragActive
    }, 0);
  }, [tearOffModel, sessions]);

  // dropEffect 'move': something took it. 'none': released over nothing (desktop, another app, a non-drop area),
  // which opens a new window as on Windows and macOS. Escape ends a drag identically and so ALSO opens one:
  // deliberate (drag back into the strip to cancel). A window's only session goes back instead.
  const handleDragEnd = useCallback((e: React.DragEvent) => {
    if (!htmlDragActive.current) return;
    const mine = localSessionDrag();
    const effect = e.dataTransfer?.dropEffect;
    clearHtmlDrag();
    if (effect === 'none' && mine && !mine.lone && !dragNeverStarted()) {
      // The compositor places the window: there are no coordinates to ask for.
      (window as any).claude?.detach?.openDetached?.({ sessionId: mine.sessionId });
    }
  }, [clearHtmlDrag]);

  // The pill in hand BELOW the row: a ghost under the cursor. Mounted by state, MOVED by a ref (one style write
  // per dragover, as the twin).
  const placeCarried = (x: number, y: number) => {
    carriedPos.current = { x, y };
    const el = carriedEl.current;
    if (el) el.style.transform = `translate(${x - grabOffsetInPill.current.x}px, ${y - grabOffsetInPill.current.y}px)`;
  };

  // The drag stream for the whole window, one document listener: dragenter/dragleave carry no usable
  // relatedTarget, so "over the row" is a hit-test per dragover.
  //   Our pill over or beside the row (Y ignored; 60px below is "out"): the slot logic. Below that: the carried
  //   ghost, and neighbours close the gap. Another window's pill: the strip lights up under the cursor.
  const latestMove = useRef(handlePointerMove);
  latestMove.current = handlePointerMove;
  useEffect(() => {
    if (tearOffModel !== 'html-drag') return;
    const onDragOver = (e: DragEvent) => {
      if (!dragCarriesSession(e.dataTransfer)) return;
      const bar = pillBarRef.current;
      if (!bar) return;
      const r = bar.getBoundingClientRect();
      if (!localSessionDrag()) {
        const over = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
        setIncomingDropActive(over);
        return;
      }
      if (!htmlDragActive.current) return;
      const inRow = e.clientY <= r.bottom + 60 && e.clientY >= r.top - 60;
      if (inRow) {
        if (carriedEl.current) setCarried(false);
        latestMove.current({
          clientX: e.clientX, clientY: e.clientY, screenX: e.screenX, screenY: e.screenY, pointerType: 'mouse',
        } as unknown as React.PointerEvent);
      } else {
        placeCarried(e.clientX, e.clientY);
        if (!carriedEl.current) setCarried(true);
        if (overIdRef.current !== null) { overIdRef.current = null; setOverId(null); }
      }
    };
    // Leaving the window (no relatedTarget), any drop, any end: no highlight.
    const onLeave = (e: DragEvent) => { if (!e.relatedTarget) setIncomingDropActive(false); };
    const off = () => setIncomingDropActive(false);
    document.addEventListener('dragover', onDragOver);
    document.addEventListener('dragleave', onLeave);
    document.addEventListener('drop', off);
    document.addEventListener('dragend', off);
    return () => {
      document.removeEventListener('dragover', onDragOver);
      document.removeEventListener('dragleave', onLeave);
      document.removeEventListener('drop', off);
      document.removeEventListener('dragend', off);
    };
  }, [tearOffModel]);

  // The strip as drop target for its own pill (reorder) and another window's (adopt). It only accepts; motion
  // comes from the document listener. Never stopPropagation: SessionDropZone disarms on the document's drop and
  // would be left covering the chat.
  const handleDragOver = useCallback((e: React.DragEvent) => {
    if (tearOffModel !== 'html-drag' || !dragCarriesSession(e.dataTransfer)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
  }, [tearOffModel]);

  const handleDrop = useCallback((e: React.DragEvent) => {
    if (tearOffModel !== 'html-drag') return;
    const sessionId = readSessionDrag(e.dataTransfer);
    // Anything that is not one of our session drags falls through untouched —
    // a user dropping a real file on the header must not move a session, and
    // must not have their drop swallowed either.
    if (!sessionId) return;
    e.preventDefault();
    setIncomingDropActive(false);
    if (!sessions.some((x) => x.id === sessionId)) {
      // Another window's pill. Main resolves the source from its ownership registry; no source in the message, so
      // it cannot move a session this window was never offered.
      (window as any).claude?.detach?.dragAdopt?.({ sessionId });
      return;
    }
    // Our own pill, released in our own strip: the reorder, committed exactly
    // as the pointer path commits a local drop — order change, release of the
    // visuals and the arming of the quiet render all in one batch.
    const target = overIdRef.current;
    if (target !== null && onReorderSessions) {
      const move = reorderIndices(sessions.map((x) => x.id), sessionId, target);
      if (move) onReorderSessions(move.from, move.to);
    }
    setReorderQuiet(true);
    setPostDropHold(true);   // see displayPack
    setHoveredId(null);
    clearHtmlDrag();
    onSelectSession(sessionId);
  }, [tearOffModel, sessions, onReorderSessions, onSelectSession, clearHtmlDrag]);

  const handleClick = useCallback((id: string, ev?: { timeStamp?: number }) => {
    if (suppressClick.current) return;
    onSelectSession(id, 'pill', ev);
  }, [onSelectSession]);

  const pillElement = (id: string) =>
    pillBarRef.current?.querySelector<HTMLElement>(`[data-session-id="${CSS.escape(id)}"]`) ?? null;

  // The settle glide after a drop, a FLIP before paint. Render A: DOM order changed, transforms dropped; measure
  // the new slot and the delta from the release position. Render B ('hold'): put the pill back with
  // translateX(delta), no transition, and force layout. Render C ('glide'): transform to zero on the settle curve.
  useLayoutEffect(() => {
    const armed = settleRef.current;
    if (armed !== null) {
      settleRef.current = null;
      const deltas = new Map<string, number>();
      for (const [id, wasLeft] of armed.lefts) {
        // A DOT never glides: its box and ghost are already where the eye sees them and the flow resizes both this
        // frame; a FLIP would draw it full size under the settling pill and then slide it.
        if (dotIdsRef.current.has(id)) continue;
        const el = pillElement(id);
        if (!el) continue;
        const delta = wasLeft - el.getBoundingClientRect().left;
        if (Math.abs(delta) >= 0.5) deltas.set(id, delta);
      }
      // The reads above forced layout of render A, so the "no transition" render can now be restored.
      setReorderQuiet(false);
      if (deltas.size > 0) setSettle({ heldId: armed.heldId, deltas, phase: 'hold' });
      return;
    }
    if (settle?.phase === 'hold') {
      const el = pillElement(settle.heldId);
      if (el) void el.getBoundingClientRect();
      setSettle({ ...settle, phase: 'glide' });
    }
  });
  const flow = (bar: HTMLElement, t: DOMRect, heldId: string) =>
    flowDots(bar, t, heldId, dragOffsetsRef.current, dotIdsRef.current);
  // The twin is a fresh element whose label opens to full width at once, while the box it stands for is still
  // mid-reveal after a select-on-press; so while a pill is in hand its WIDTH follows that box frame by frame,
  // written straight to the DOM. The loop also runs THROUGH THE SETTLE, fed the real pill's rect, or a dot
  // mid-flow pops to full size under the gliding pill.
  const flowActive = dragLeft !== null || settle !== null;
  useEffect(() => {
    if (!flowActive) return;
    const bar = pillBarRef.current;
    if (!bar) return;
    let raf = 0;
    const tick = () => {
      const dragId = dragIdRef.current;
      const real = dragId !== null ? pillElement(dragId) : null;
      const twin = bar.querySelector<HTMLElement>(':scope > div[aria-hidden]:not([data-ghost])');
      if (dragId !== null && real && twin) {
        const w = real.getBoundingClientRect().width;
        twin.style.width = `${w}px`;
        // Left: the in-flow box plus the cursor's travel (dragStartX), clamped to the row of pills. Clamped here
        // because React no longer writes `left`. Layout positions, so yield transforms do not move the ends.
        const barL = bar.getBoundingClientRect().left;
        const pills = bar.querySelectorAll<HTMLElement>('[data-session-id]');
        const first = pills[0], last = pills[pills.length - 1];
        const minLeft = first ? first.offsetLeft : 0;
        const maxLeft = last ? last.offsetLeft + last.offsetWidth - w : Infinity;
        const wanted = real.getBoundingClientRect().left + (cursorXRef.current - dragStartX.current) - barL;
        twin.style.left = `${Math.min(maxLeft, Math.max(minLeft, wanted))}px`;
        // The veil (see veiledRef): a dot within VEIL_PX of the twin, where
        // it is DRAWN this frame, is hidden; one that has come clear is shown
        // again (its inline opacity transition fades it in). Written straight
        // to the DOM — one class toggle per dot per frame at most.
        const t = twin.getBoundingClientRect();
        flow(bar, t, dragId);
        bar.querySelectorAll<HTMLElement>('[data-session-id]').forEach((el) => {
          const id = el.dataset.sessionId;
          if (!id || id === dragId || !dotIdsRef.current.has(id)) return;
          const r = el.getBoundingClientRect();
          // Same exemption as in handlePointerMove: the flow's dots are its own.
          const flowing = r.width < 1 || el.style.getPropertyValue('--flow') !== '';
          // A pill still closing to a dot is a wide neighbour, not a dot (see flow).
          const wide = el.offsetWidth > COLLAPSED_PILL_PX + 1;
          const near = !flowing && !wide && r.right > t.left - VEIL_PX && r.left < t.right + VEIL_PX;
          const veiled = veiledRef.current.has(id);
          if (near && !veiled) { veiledRef.current.add(id); el.classList.add('session-pill--veiled'); }
          else if (!near && veiled) { veiledRef.current.delete(id); el.classList.remove('session-pill--veiled'); }
        });
      } else {
        // Settling after a drop: the real pill is what moves now.
        const st = settleStateRef.current;
        const landed = st ? pillElement(st.heldId) : null;
        if (st && landed) flow(bar, landed.getBoundingClientRect(), st.heldId);
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      twinMount.current = null;
      // The flow: no ghosts, every dot back at full size.
      bar.querySelectorAll(':scope > [data-ghost]').forEach((g) => g.remove());
      bar.querySelectorAll<HTMLElement>('[data-session-id]').forEach((el) => {
        el.style.removeProperty('--flow');
        el.style.removeProperty('--flow-origin');
      });
      // The drag is over: everything is drawn again.
      veiledRef.current.clear();
      bar.querySelectorAll('.session-pill--veiled').forEach((el) => el.classList.remove('session-pill--veiled'));
    };
  }, [flowActive]);

  // Belt and braces: transitionend does not fire for an element that was
  // re-rendered out of its transition, so the glide state also times out.
  useEffect(() => {
    if (settle?.phase !== 'glide') return;
    const t = setTimeout(() => setSettle(null), 400);
    return () => clearTimeout(t);
  }, [settle]);

  const dragging = dragId !== null && dragActive && dragLeft !== null;   // state, never the ref — see dragActive
  // Chrome's model: the pill in hand moves under the cursor, clamped to the strip; pills between origin and target
  // step aside by one pill-width, so on release it glides the last few px.
  // The pill in hand: its in-flow box stays invisible, holding its slot and animating its width, and a TWIN floats
  // in the bar at the cursor. The twin has no data attributes: everything walking the row by `[data-session-id]`
  // (tear-off placement in main.ts, the perf lab, the settle) must find exactly one node per session.
  const dragOffsets = dragging && dragId
    ? neighbourOffsets(pillRectsRef.current, dragId, overId)
    : EMPTY_OFFSETS;

  // NO DOT IS EVER DRAWN TOUCHING THE PILL IN HAND, by geometry, not timing: a dot within VEIL_PX of the twin is
  // hidden (`.session-pill--veiled`, instant), jumps unseen, and fades back once clear. Two writers: the rAF loop
  // (proximity, the only thing that UNVEILS) and this render (a dot whose offset changes is veiled in the same
  // commit). Only dots; blanking a wide neighbour would leave a hole. Cleared when the drag ends.
  const veiledRef = useRef<Set<string>>(new Set());
  if (!dragging && veiledRef.current.size > 0) veiledRef.current.clear();
  // Mirror of the offsets for the rAF loop, which reads them every frame.
  const dragOffsetsRef = useRef<ReadonlyMap<string, number>>(EMPTY_OFFSETS);
  dragOffsetsRef.current = dragOffsets;
  // THE SWAP AND THE FLOW MUST LAND IN ONE FRAME. A yield is a React commit that moves the dot's box; if the flow
  // resizes its two images only in the next rAF, one frame shows the dot doubled on one side of the pill. So the
  // flow also runs as a LAYOUT effect on every commit that moves a box or lands the pill.
  useLayoutEffect(() => {
    if (!flowActive) return;
    const bar = pillBarRef.current;
    const heldId = dragId ?? settle?.heldId ?? null;
    if (!bar || heldId === null) return;
    const twin = bar.querySelector<HTMLElement>(':scope > div[aria-hidden]:not([data-ghost])');
    const t = twin ? twin.getBoundingClientRect() : pillElement(heldId)?.getBoundingClientRect();
    if (t) flow(bar, t, heldId);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- overId (the yield) and settle (the drop) are the commits that move boxes; flow reads refs
  }, [flowActive, dragId, overId, settle]);
  // THE DOT FLOWS AROUND THE PILL, so passing it leaves no hole. A covered dot shrinks towards its far edge,
  // keeping FLOW_GAP_PX clear, while a ghost of it grows across the pill; at the yield (DRAG_TUNE.margin) the real
  // dot jumps there and the ghost takes over the old spot, sizes summing to one. Written by the rAF loop from the
  // twin's rect (`--flow`, the ghost), never by React (see twinMount). The veil is the safety net for geometry the
  // flow does not cover (pickup).
  // Which pills are dots in the pack the drag is judged against, for the rAF loop.
  const dotIdsRef = useRef<Set<string>>(new Set());


  return { dotIdsRef, twinMount, frozenPackRef, suppressClick, grabOffsetInPill, hoverLock, handleEnter, handleLeave, tearOffModel, handlePointerDown, handlePointerMove, handlePointerUp, carriedEl, carriedPos, handleDragStart, handleDragEnd, handleDragOver, handleDrop, handleClick, pillElement, flow, dragOffsets, veiledRef, hoveredId, dragActive, postDropHold, setPostDropHold, dragId, dragLeft, settle, setSettle, reorderQuiet, incomingDropActive, carried, dragging };
}
