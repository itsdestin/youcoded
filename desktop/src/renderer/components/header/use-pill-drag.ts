// The session strip's drag: in-strip reorder, the settle glide, hover peek and cross-window tear-off.
import React, { useState, useRef, useCallback, useEffect, useLayoutEffect, useMemo } from 'react';
import { type SwitchCause } from '../../state/switch-marks';
import { SessionStatusColor } from '../StatusDot';
import { packSessions, PILL_GAP, type SessionMeasurement, type PackResult } from '../header/pack-sessions';
import { type PillMetrics } from '../header/pill-metrics';
import { nextSlotId, clampFloatLeft, layoutRects, reorderIndices, neighbourOffsets, mapToSettled, DRAG_TUNE, type PillRect } from '../header/drag-order';
import { chooseTearOffModel, dragCarriesSession, readSessionDrag, writeSessionDrag, beginLocalSessionDrag, endLocalSessionDrag, localSessionDrag } from '../../session-drag-model';
import { type SessionEntry } from './session-marks';
import { flowDots, COLLAPSED_PILL_PX, VEIL_PX } from './pill-flow';
import { OVERFLOW_CHIP_PX, stripBudget } from './use-pill-packing';

// Stable empty map for the non-dragging render, so a new Map is not allocated
// on every frame the strip re-renders.
const EMPTY_OFFSETS: ReadonlyMap<string, number> = new Map();

/** How long the cursor must rest on a dot before its name peeks open. A peek
 *  widens the row (as far as there is room — see LabelStyleInput.room) and the
 *  centred strip re-lays out around it, so a peek must be MEANT: the hand
 *  crossing dots on its way somewhere, or drifting onto the next dot after a
 *  drop, opened one for a few frames and closed it again — the whole row
 *  shifted 5px and came back inside the drop's own settle (probed 2026-09-03
 *  with a hand that keeps moving after release; Destin, R8: "jumping/glitching
 *  back and forth on release before settling"). Once a peek is open, moving
 *  to the next dot switches it at once — the intent is already shown. */
const PEEK_DWELL_MS = 150;

// A 1x1 transparent canvas for setDragImage: the compositor then carries
// nothing visible and the strip draws the pill in hand itself (see
// handleDragStart). Made once; a canvas needs no place in the document.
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
  // THE DRAG VISUALS ARE STATE, NOT THE isDragging REF (2026-09-03, R10). The
  // twin, the neighbours' step-aside and the hidden in-flow box used to read
  // `isDragging.current` at render time — a ref that pointerup flips to false
  // at once, while the drop itself is committed later (after dropResolve, an
  // IPC round trip; 150ms in the workbench). Any render landing in that gap —
  // and the last pointermove's own render does, whenever the hand lifts
  // while still moving, which is how a touchpad or finger always lifts —
  // unmounted the twin and drew the pill back at its ORIGIN with the
  // neighbours still stepped aside; then the commit jumped everything to the
  // new order. Fuzzed 2026-09-03: a 116px snap back on touch, a 7px snap
  // forward-and-back on a drop in place. A still hand that pauses before
  // letting go never hit it, which is why ten rounds of probes did not
  // either. `dragActive` is set with the first real move and cleared only by
  // releaseVisuals, in the same render as the reorder.
  const [dragActive, setDragActive] = useState(false);
  const hoveredRef = useRef<string | null>(null);
  // What the last pointer was. A finger gets no hover peek: after a tap the
  // browser reports a mouse "hover" at the tap point that never leaves, so
  // 150ms later the dot under the finger opened its name and kept it open
  // through the next drag as a 56px wide neighbour the pill could overlap
  // (fuzzed 2026-09-03 with touch input; the Z13 is a touchscreen).
  const lastPointerType = useRef<string>('mouse');
  hoveredRef.current = hoveredId;
  const enterTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Everything below reads the pack the drag was packed against (frozen at
  // pointer-down) while a pill is held; `pack` is the live one otherwise.
  // …and STAYS on the drag's pack after a drop, until the pointer leaves the
  // strip (2026-09-03). A drop reorders the row, and the live packer, re-run
  // on the new order, may pick a different second pill to open — measured:
  // the dot right after the dropped pill bloomed to a 151px name at the very
  // moment of the drop, and the whole row re-centred 60px under the cursor.
  // Destin: "it still bugs out a bit when the chip is released." The hold is
  // released when the cursor leaves the strip, on the next press, or when the
  // session list changes — never by a timer, so nothing moves under a hand
  // that has not moved.
  const [postDropHold, setPostDropHold] = useState(false);
  useEffect(() => { setPostDropHold(false); }, [sessions.length]);
  /* ── Pointer-event drag state ──────────────────────────── */
  // Keyed by SESSION ID, not index — see header/drag-order.ts.
  const [dragId, setDragId] = useState<string | null>(null);
  const [overId, setOverId] = useState<string | null>(null);
  // The strip's pill geometry, MEASURED ONCE at pointer-down and not touched
  // again until the next one. A ref, not state: the render reads it to position
  // neighbours, but writing it must not itself schedule a render.
  //
  // WHY frozen rather than re-measured per move: getBoundingClientRect()
  // INCLUDES the translateX applied to the neighbours while a drag is in
  // flight. Re-measuring would feed this frame's answer to "which pill am I
  // over?" back in as next frame's input — the pills chatter back and forth at
  // the boundaries, and the dragged pill's travel clamp (computed from its own
  // rect) drifts.
  const pillRectsRef = useRef<PillRect[]>([]);
  // How far the pill in hand has travelled from where it was picked up, in CSS
  // px, clamped to the strip. Null when nothing is in hand. Only X: the pill
  // rides the strip line; downward motion is tear-off (below), never a Y offset.
  const [dragLeft, setDragLeft] = useState<number | null>(null);
  // Where inside the pill the cursor landed, as a FRACTION of its width. A
  // fraction, not px: on a select-on-press the pill grows from a 24px dot to
  // its full name while in hand, and a px offset would leave the cursor at its
  // far left edge; a fraction keeps it under the same part of the pill.
  // The cursor's x when the drag started. The twin is drawn at ITS IN-FLOW
  // BOX plus how far the cursor has moved since — never anchored to a fraction
  // of the pill under the cursor. WHY (2026-09-03): a drag usually starts while
  // the row is still reflowing from the select-on-press (the old name
  // collapsing, the strip re-centring, the pressed name still opening), and a
  // cursor-anchored twin then parts from its box by the rest of that reflow —
  // measured 15px, enough to sit on the dot behind it at pickup. Riding the
  // box, the pill in hand keeps doing exactly what it did before the drag
  // began (sliding with the row), and it is never anywhere the row's geometry
  // does not account for. Once the row is still, the two anchorings are the
  // same thing.
  const dragStartX = useRef(0);
  // The cursor's last x, for the rAF loop that positions the twin.
  const cursorXRef = useRef(0);
  // The twin's `left` and `width` as React first mounted it. WHY they never
  // change after that: React handles a pointermove as a CONTINUOUS event and
  // may commit its render after this frame's rAF has run, so a `left` computed
  // in the handler (against the bar as it was mid-frame, while the row is still
  // settling) lands a frame late and overwrites the rAF loop's fresh value —
  // measured 2026-09-03 as the twin alternating ±13px every other frame, and
  // once landing on a dot. So React writes both exactly once, at mount, and
  // the rAF loop is the only writer after that.
  const twinMount = useRef<{ left: number; width: number | undefined } | null>(null);
  // The pack the row is settling INTO for this drag, computed at pointer-down
  // (with the pressed session as active when the mode selects on press). Read
  // in place of the live pack for the whole drag so a resize cannot repack
  // under the cursor, and so the synthetic geometry and the rendered row agree.
  const frozenPackRef = useRef<PackResult | null>(null);
  // The bar's left edge at pointer-down. The synthetic geometry is laid out
  // from where the row's first pill sat at press — but after a select-on-press
  // the header re-centres the strip as the row reshapes (measured 2026-09-02:
  // ~40px over 260ms), so the bar, and every pill in it, slides. Positions
  // RELATIVE to the bar stay right; the drag reads the geometry shifted by
  // however far the bar has moved since press.
  const barLeftAtPress = useRef(0);
  // Mirror of overId for the move handler: the next slot depends on the
  // current one (the yield line is crossed early forward and late back), and
  // the handler must read it at event time, not the value it closed over.
  const overIdRef = useRef<string | null>(null);
  // Which way the pill is travelling, with a dead-band (DRAG_TUNE.deadband):
  // `extreme` is the furthest the cursor has gone in the current direction, and
  // the direction flips only once the cursor has come back that far from it.
  const travel = useRef<{ dir: -1 | 0 | 1; extreme: number }>({ dir: 0, extreme: 0 });
  // The settle glide after a drop (see the layout effect below). `settleRef`
  // is armed in the same batch as the reorder; `settle` is the two-phase FLIP
  // state that drives the pill's transform on the renders after it.
  // Keyed by session id: where EVERY pill was drawn at the instant of the drop
  // (the held pill via its twin), so that every pill — not only the held one —
  // glides from where it was to where the reorder puts it. The neighbours step
  // aside by a computed width during the drag; the real width differs by a few
  // px, and without them in the settle they all hop that much at the drop.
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
  // Chrome-style live tear-off: once the user drags the pill far enough below
  // the header, we spawn the new window mid-drag and stream cursor positions
  // to it so it follows the mouse. Ref (not state) because we read/write it
  // from pointermove without wanting a re-render per frame. `pending` guards
  // the async spawn so we only fire the IPC once per drag.
  const liveDetachedWindowId = useRef<number | null>(null);
  const liveDetachPending = useRef(false);
  // Where inside the grabbed pill the cursor sits when pointerdown fires.
  // Reused during live tear-off to position the new window so the cursor ends
  // up over the *same spot* on the torn-off pill, not the window's corner.
  const grabOffsetInPill = useRef<{ x: number; y: number }>({ x: 40, y: 12 });
  const pointerCaptureEl = useRef<HTMLElement | null>(null);
  const pointerCaptureId = useRef<number | null>(null);
  // Cross-window re-dock: true while another window is dragging a pill and
  // the cursor is currently over this window's strip. Drives a visual drop-
  // target highlight. Cleared on any non-hover tick or when the drag ends.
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


  // No hover peek after a drop until the cursor LEAVES the strip or presses
  // again (2026-09-03): the dropped pill settles out from under the cursor,
  // which then rests on a neighbouring dot — and that dot's peek opened, the
  // row widened and re-centred, all inside the drop's own settle. Destin: "it
  // still bugs out a bit when the chip is released." It was released by 8px
  // of pointer travel; a hand keeps moving after it lets go, so the peek
  // still opened half a second after most drops (fuzzed, R10). The dwell
  // (PEEK_DWELL_MS) is the other guard; this one is the intent to leave.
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
    // Widths freeze for the duration of a drag — and that includes the pill in
    // hand. A fast drag leaves the pill's own box (mouseleave fires), and
    // letting its peek collapse mid-drag would shrink the thing under the
    // cursor by the width its neighbours had already stepped aside for. That
    // was the ~150px void Destin photographed on 2026-09-01: the geometry was
    // frozen at peek width, the pill was not. Hover is released at drop.
    if (dragIdRef.current !== null) return;
    if (enterTimer.current) { clearTimeout(enterTimer.current); enterTimer.current = null; }
    leaveTimer.current = setTimeout(() => setHoveredId(null), 80);
  }, []);


  /* ── Pointer-event drag handlers ───────────────────────── */

  // ── Cross-window tear-off model ───────────────────────────────────────────
  //
  // Which mechanism carries a pill OUT of this window — and, on 'html-drag',
  // which events carry the reorder INSIDE it too. See session-drag-model.ts
  // for the measurements behind the fork. The 'html-drag' handlers live after
  // handlePointerUp, because they feed the same slot logic.
  //
  // Read once per mount: preload reports it synchronously, and a drag cannot
  // wait for a round trip.
  const tearOffModel = useMemo(
    () => chooseTearOffModel((window as any).claude?.platformFacts),
    [],
  );

  const handlePointerDown = useCallback((e: React.PointerEvent, sessionId: string, inStrip = false) => {
    // Only primary button
    if (e.button !== 0) return;
    // A viewer never drags (see `viewer`): no capture, no drag state, so the press is just a click.
    if (viewer) return;
    // WHY: a finger swipe in the vertical menu belongs to native scrolling,
    // not the pill bar's drag/tear-off path. Use the actual pointer so this
    // also works in remote browsers and on touchscreen laptops. Taps still
    // select through the row's click handler; header pill drags are unchanged.
    if (!inStrip && e.pointerType === 'touch') return;
    // WHY (Destin, 2026-12-09: "i seemingly have to click the session name twice for the menu to open"): on the phone the
    // name is the one button that opens the menu; there is no row of pills to reorder or tear off. Starting the drag
    // path there meant a finger's few pixels of wobble during a tap could count as a drag and swallow the tap.
    if (inStrip && phoneRef.current) return;
    // WHY (2026-09-07): the menu's native drag grip owns vertical reordering.
    // The pill path ignores Y and its pointer capture can prevent dragstart.
    // Mouse presses elsewhere on a menu row still use this path for tear-off
    // on Windows/macOS; touch presses above are reserved for native scrolling.
    if ((e.target as HTMLElement).closest?.('[data-menu-drag-grip]')) return;
    lastPointerType.current = e.pointerType || 'mouse';
    // Another pill's peek closes NOW, before the drag geometry is frozen below:
    // the packer counts that pill as a dot, but it is drawn 56px wide while its
    // peek is open, and a drag judged against the dot-sized row ran the pill
    // in hand 19px over it (fuzzed 2026-09-03). The pressed pill's own peek
    // stays, as before — it becomes the active label.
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
    // Hover is deliberately NOT cleared here. Clearing it collapsed the peek
    // you had open to a dot on mouse-down, and the click then re-expanded the
    // same pill as the active one: open → shut → open, on every click of a dot
    // ("clicking is weird and jumpy", Destin 2026-09-01). The peek simply stays
    // open and becomes the active label.

    const barEl = pillBarRef.current;
    // Chrome selects a tab the instant you press it, and so does the strip
    // (Destin picked "switch on press" over press-with-name-on-drop and
    // switch-on-release, 2026-09-02). That reshapes the row — the old name
    // collapses, the pressed one opens — while a drag may be starting on it,
    // which is why the geometry below is SYNTHETIC: the row the drag is judged
    // against is the one it is settling into, not the one mid-animation under
    // the cursor. Menu rows never select on press.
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
      // A pill's settled width: its full measured width if the packer expands
      // it (capped at the room the packer had, where CSS squeezes the active
      // pill instead — pack-sessions.ts PackResult.pillBudget), else a dot. The pill in hand keeps its open name — Destin, 2026-09-02:
      // "i want to keep the fully expanded name" — so in the row's eyes it is
      // its full width, and a neighbour steps that far to make room.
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

    // Measure where in the pill the cursor landed. Used when the live-detach
    // spawns a new window: we offset that window's screen position so the
    // cursor stays over the pill, not the window's top-left corner.
    const pillEl = (e.target as HTMLElement).closest('[data-session-idx]') as HTMLElement | null;
    if (pillEl) {
      const r = pillEl.getBoundingClientRect();
      grabOffsetInPill.current = { x: e.clientX - r.left, y: e.clientY - r.top };
    }

    // Capture on the strip container (not the pill) so capture survives when
    // the pill unmounts after ownership transfer during a live tear-off. If
    // we captured on the pill itself, unmounting would release capture and
    // the new window would stop following the cursor mid-drag.
    //
    // NOT on a mouse press under the 'html-drag' model: the browser is about
    // to start a native drag from this press (the pill is `draggable` there),
    // and a captured pointer can keep Chromium from ever firing dragstart. A
    // finger keeps capture — touch never becomes a browser drag on Linux and
    // reorders on the pointer path as before.
    if (tearOffModel === 'html-drag' && e.pointerType !== 'touch') return;
    const captureEl = (pillBarRef.current ?? (e.target as HTMLElement)) as HTMLElement;
    try { captureEl.setPointerCapture(e.pointerId); } catch { /* container not capturable */ }
    pointerCaptureEl.current = captureEl;
    pointerCaptureId.current = e.pointerId;
  }, [sessions, sessionStatuses, activeSessionId, onSelectSession, metrics, measurementsOf, tearOffModel, viewer]);

  // A press whose release never reached handlePointerUp. WHY (Destin,
  // 2026-09-28: pills "stuck to my mouse ... even when i've clicked away"):
  // 'html-drag' takes no pointer capture, so a release off the strip was lost,
  // the press stayed armed, and merely crossing the strip later dragged a pill.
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
      if (tearOffModel !== 'html-drag') (window as any).claude?.detach?.dragStarted?.({ sessionId: draggedSession.id });
    }

    // The pill in hand floats over the row, tracking the cursor 1:1 — no
    // transition, no slot snapping — clamped so it cannot leave the row of
    // pills. Its settled width comes from the synthetic geometry.
    // The geometry, shifted by however far the bar has slid since press (see
    // barLeftAtPress) — so the yield lines are where the dots ARE, not where
    // they were before the header re-centred the strip.
    cursorXRef.current = e.clientX;
    const barLeftNow = pillBarRef.current ? pillBarRef.current.getBoundingClientRect().left : barLeftAtPress.current;
    const shift = barLeftNow - barLeftAtPress.current;
    const settled = shift === 0
      ? pillRectsRef.current
      : pillRectsRef.current.map(r => ({ id: r.id, left: r.left + shift, right: r.right + shift }));
    const rects = settled;
    const held = rects.find(r => r.id === dragId);
    // The settled width of the pill in hand — a dot. The twin is still
    // shrinking towards that for the first --dur-reveal of a drag, so it is
    // placed by its CURRENT width (the cursor stays at the same fraction of
    // it) while the slot is judged by the dot it is becoming.
    const heldWidth = held ? held.right - held.left : 0;
    const heldEl = pillBarRef.current?.querySelector<HTMLElement>(`[data-session-id="${CSS.escape(dragId)}"]`);
    const widthNow = heldEl ? heldEl.getBoundingClientRect().width || heldWidth : heldWidth;
    const boxLeft = heldEl ? heldEl.getBoundingClientRect().left : e.clientX;
    const floatLeft = held
      ? clampFloatLeft(rects, boxLeft + (e.clientX - dragStartX.current), widthNow)
      : null;
    // Bar-local against the bar's left edge NOW, for the same reason.
    if (floatLeft !== null) setDragLeft(floatLeft - barLeftNow);

    // Chrome-style live tear-off. Once the pill has been dragged past the
    // header (cursor Y below the strip's bottom by >= 60px, or above or below
    // the source window), spawn the peer window NOW instead of waiting for
    // pointerup. SIDEWAYS never tears off, as in Chrome: the pill is clamped
    // to the row, and a hand reaching for the FIRST slot overshoots past the
    // window's edge — which spawned a window and snapped the pill home
    // (Destin, R6: "i still cant drag a session into the leftmost position";
    // in the review pane the strip sits 15px from the edge). Subsequent pointermove frames hit the early-return block
    // at the top of this callback and stream cursor positions to the new window.
    const bar = pillBarRef.current;
    // Don't allow tearing off the only session in a window — matches Chrome
    // (a single tab can't be torn out of its window) and avoids the broken
    // click-through state when the source window empties mid-drag.
    //
    // Never on 'html-drag': there the browser already carries the pill out
    // of the window, and a drop on a window's body (SessionDropZone) or strip
    // is what moves it. The pointer path only ever runs INSIDE the strip on
    // that model (a mouse becomes a browser drag within a few px; a finger
    // never leaves the pointer path and reorders only).
    const canLeave = sessions.length > 1 && tearOffModel !== 'html-drag';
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

    // Which slot is the pill heading for? The one its CENTRE is nearest to,
    // computed from the geometry frozen at pointer-down (drag-order.ts). Y is
    // ignored on purpose: the pickup range is the full height of the window,
    // so a slightly-low drag still reorders.
    if (!bar) return;
    // A drag from the All Sessions menu has no float (it is not in the row);
    // nextSlotId then falls back to the pill nearest the cursor.
    // The dot's centre — then mapped from the row AS DRAWN to the row as it
    // will settle (mapToSettled): for the first --dur-reveal of a drag the
    // row is still sliding under the cursor from the select-on-press, and a
    // dot must yield when the pill visibly reaches it, not when it would have
    // in the settled layout. Each pill's drawn left is its LAYOUT position
    // (offsetLeft, which follows the row's reflow but ignores transforms) —
    // never its bounding rect with the translate taken back out: a dot the
    // flow has scaled towards its far edge reports a rect that has moved up
    // to a dot's width, which mapped the pill's centre that far back and
    // fired the yield a dot late (R7, 2026-09-03: the centre rule fired at
    // the far edge — the whole drop travel it was meant to remove).
    // The pill's drawn width is the twin's CURRENT width (widthNow), which is
    // still opening for the first --dur-reveal of a drag begun on a cold press.
    // The yield rule is about the pill's LEADING EDGE reaching a dot's centre,
    // so it is the visible leading edge that is mapped, and the settled-width
    // centre is derived from it — judging by a centre placed with the settled
    // width put the pill's edge up to half its width ahead of where it was
    // drawn, and two dots yielded before the pill visibly reached them
    // (fuzzed 2026-09-03: a 60px glide on release to a slot the pill had never
    // been near).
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
      // The veil, decided here for THIS move: a dot drawn within VEIL_PX of
      // where the pill is about to be is hidden in the same render (see
      // veiledRef). Only the rAF loop ever unveils.
      // A dot the flow is shaping (`--flow` set, or scaled to nothing) is
      // the flow's business: it cannot touch the pill, and veiling its
      // zero-width point inside the pill's footprint made it FADE in after
      // its jump instead of appearing whole (seen 2026-09-03 at pickup).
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
    // Where the pill in hand is DRAWN at this instant — the settle glide after
    // the drop starts from here, not from the pill's origin.
    // Read off the DOM, not reconstructed: the twin is where the user sees the
    // pill, and the neighbours' rects INCLUDE their step-aside transforms.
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

    // The drag VISUALS are not cleared here. They hold, frozen, until the drop
    // is resolved — the release below is batched into the same render as the
    // reorder, so the pill never springs back to its origin and then jumps to
    // its new slot (what the first version did while it waited on the
    // cross-window drop resolution).
    const releaseVisuals = () => {
      setDragId(null);
      setOverId(null);
      overIdRef.current = null;
      setDragLeft(null);
      setDragActive(false);   // see dragActive
    };

    // Always notify main that the drag ended — even when live-detach already
    // cleared dragId (so releasedSession is null). Main relies on this to
    // turn off mouse-passthrough on the detached window and focus it. Skipping
    // it leaves the new window click-through forever.
    const det = (window as any).claude?.detach;
    if (wasDragging) det?.dragEnded?.();

    // Chrome-style live tear-off already spawned the new window and handed off
    // ownership mid-drag — nothing to resolve on release.
    if (wasLiveDetached) { releaseVisuals(); return; }

    // Pointer capture is set on the strip container (not the pill button) so
    // that capture survives live tear-off ownership transfer. Side-effect: the
    // browser won't synthesize a click event on the button after pointerup
    // (click requires the same physical target for both down and up). Handle
    // session selection here for the no-drag case instead of relying on onClick.
    if (!wasDragging) {
      releaseVisuals();
      if (releasedSession) {
        suppressClick.current = true; // guard against onClick double-fire
        onSelectSession(releasedSession.id);
      }
      return;
    }

    if (!releasedSession) { releaseVisuals(); return; }

    // A local drop: the reorder, the release of the drag visuals and the
    // arming of the settle glide all land in ONE render (React batches every
    // update in a tick, inside a promise callback too). So the DOM order
    // changes in the same commit the transforms drop — the neighbours are
    // already exactly where they were drawn, and only the pill in hand has
    // anywhere left to go.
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
    if (!det?.dropResolve) { commitLocal(); return; }

    // Resolve drop across all peer windows: main hit-tests [data-session-strip]
    // in each window against the current cursor. If a hit, re-dock there;
    // if no hit and the cursor is above or below our own viewport, detach to
    // a new peer window; otherwise fall through to the local reorder path.
    // Sideways is not "outside" — same rule as the live tear-off above.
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
      // Dropped outside any window's strip → spawn new peer window. Skip if
      // this would empty the source window (matches the live-tear-off rule:
      // can't tear off a window's only session).
      // Not on 'html-drag': this is a finger (a mouse became a browser drag),
      // and the window it would spawn is placed from screen coordinates that
      // are all zero there. Its route between windows is the pill's menu.
      if (outsideOwnWindow && sessions.length > 1 && tearOffModel !== 'html-drag') {
        releaseVisuals();
        det?.detachStart?.({ sessionId: releasedSession.id, screenX, screenY });
        return;
      }
      commitLocal();
    };

    resolveAndRoute();
  }, [dragId, overId, onReorderSessions, sessions, onSelectSession, tearOffModel]);

  // ── 'html-drag' model: the browser owns the gesture ───────────────────────
  //
  // On Linux/Wayland the pill is a native `draggable`, so the browser starts a
  // drag from the press itself and the compositor carries the picture to any
  // window. Reordering feeds the SAME slot logic as the pointer path, from the
  // `dragover` stream (~190/s, working clientX — measured 2026-09-04). Why not
  // the pointer path plus a mid-gesture handoff: session-drag-model.ts.
  const htmlDragActive = useRef(false);
  // The pill in hand BELOW the row — see the drag stream listener further down.
  const [carried, setCarried] = useState(false);
  const carriedEl = useRef<HTMLDivElement | null>(null);
  const carriedPos = useRef({ x: 0, y: 0 });

  // Every trace of the drag, cleared. Also the safety net below: if another
  // window adopted the pill, its ownership leaves this window and the pill
  // unmounts — and dragend, fired at a node that is no longer in the
  // document, never reaches React.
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
    // The picture the compositor carries is INVISIBLE (a 1x1 transparent
    // canvas). The strip draws the pill in hand itself: inside the row that is
    // the twin — #404's motion, untouched — and below the row it is the
    // carried ghost, placed from the dragover stream (window-local
    // coordinates, which work on Wayland). A first cut used a snapshot of the
    // pill as the compositor's picture and switched the twin off: that
    // flattened the whole in-row animation, because the loop that flows the
    // dots around the pill keys off the twin (Destin, 2026-09-04: "completely
    // broken the old animation"). The one place nothing is drawn is the bare
    // desktop between two windows — where a release does nothing anyway.
    try {
      dt.setDragImage(blankDragImage(), 0, 0);
    } catch { /* jsdom, or a platform without setDragImage: the browser's default picture */ }
    beginLocalSessionDrag({ sessionId, lone: sessions.length <= 1 });
    htmlDragActive.current = true;
    suppressClick.current = true;
    dragStartX.current = e.clientX;   // see dragStartX
    // What the first real pointermove would have armed — there may not be one
    // (Chromium promotes a press to a drag within a few px). DEFERRED by a
    // tick, and this is load-bearing: `dragActive` re-renders the pill in its
    // slot as `visibility: hidden`, and Chromium ABORTS a drag whose source is
    // hidden synchronously inside dragstart — dragend fired 12ms after
    // dragstart with the pointer still, every time (recorded in the dev
    // window, 2026-09-04). A tick later the browser has its snapshot and no
    // longer cares.
    setTimeout(() => {
      if (!htmlDragActive.current) return;   // already ended — nothing to arm
      isDragging.current = true;
      setDragActive(true);   // see dragActive
    }, 0);
  }, [tearOffModel, sessions]);

  // dropEffect 'move': something took it — this strip reordered, another
  // window adopted, or a drop zone opened a window. 'none': released over
  // NOTHING — the bare desktop, another app, a part of a window that takes no
  // drop — which opens a new window, as it does on Windows and macOS. Escape
  // ends a drag the same way and so ALSO opens a window: the two are
  // indistinguishable (measured 2026-09-04), and Destin chose the desktop drop
  // over Escape — "if a user wants to cancel, they can just drag it back into
  // the original session switcher". A window's only session is the exception
  // (Chrome's rule): it goes back.
  const handleDragEnd = useCallback((e: React.DragEvent) => {
    if (!htmlDragActive.current) return;
    const mine = localSessionDrag();
    const effect = e.dataTransfer?.dropEffect;
    clearHtmlDrag();
    if (effect === 'none' && mine && !mine.lone) {
      // The compositor places the window: there are no coordinates to ask for.
      (window as any).claude?.detach?.openDetached?.({ sessionId: mine.sessionId });
    }
  }, [clearHtmlDrag]);

  // The pill in hand BELOW the row: a ghost drawn under the cursor, anywhere
  // in the window. Mounted by state, MOVED by a ref (one style write per
  // dragover, no React churn — the same rule the twin follows).
  const placeCarried = (x: number, y: number) => {
    carriedPos.current = { x, y };
    const el = carriedEl.current;
    if (el) el.style.transform = `translate(${x - grabOffsetInPill.current.x}px, ${y - grabOffsetInPill.current.y}px)`;
  };

  // The drag stream, for the whole window. One listener at the document,
  // not per element: Chromium's dragenter/dragleave pairs carry no usable
  // relatedTarget, so "is the cursor over the row" is a hit-test on each
  // dragover, never an enter/leave count.
  //   Our own pill, over or beside the row (the pointer path's own rule — Y
  //   is ignored for the slot, 60px below the strip is "out"): the slot logic,
  //   fed exactly as pointermove fed it. Below that: the carried ghost, and
  //   the neighbours close the gap as Chrome's tabs do.
  //   Another window's pill: the strip lights up while the cursor is over it.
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

  // The strip as a drop target — for its OWN pill (a reorder) and for another
  // window's (adopt it). Accepting is all this does; the motion is fed by the
  // document listener above. Never stopPropagation here: the drop zone over
  // the chat (SessionDropZone) disarms itself on the document's drop, and a
  // swallowed event would leave it covering the chat after a strip drop.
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
      // Another window's pill. Main resolves the source window from its
      // ownership registry; this message deliberately carries no source, so it
      // cannot be used to move a session this window was never offered.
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

  // The settle glide after a drop — a FLIP in two renders, all before paint.
  //
  // Render A (the drop's own render): the DOM order has changed and every
  // transform has dropped, so the released pill is drawn IN its new slot. Not
  // painted yet. This effect measures where that slot is, and the difference
  // from where the pill was released is `delta`.
  // Render B ('hold'): the pill is put back at its release position with
  // `translateX(delta)` and NO transition, and the forced layout read below
  // makes the browser compute that style.
  // Render C ('glide'): the transform goes to zero on the settle curve — the
  // browser sees delta → 0 with a transition and animates it. Chrome's
  // release: the tab is already where it is going; it just has a little way
  // left to travel.
  useLayoutEffect(() => {
    const armed = settleRef.current;
    if (armed !== null) {
      settleRef.current = null;
      const deltas = new Map<string, number>();
      for (const [id, wasLeft] of armed.lefts) {
        // A DOT never glides: its two images (box + ghost, the flow) are already
        // where the eye sees them, and after the reorder its box is simply at
        // whichever of the two spots the order put it — the flow's layout effect
        // re-sizes both in this same frame. Holding a dot at its old rect and
        // gliding it (the FLIP below) drew a dot the pill had been over at FULL
        // size under the settling pill, then slid it 128px (fuzzed 2026-09-03).
        if (dotIdsRef.current.has(id)) continue;
        const el = pillElement(id);
        if (!el) continue;
        const delta = wasLeft - el.getBoundingClientRect().left;
        if (Math.abs(delta) >= 0.5) deltas.set(id, delta);
      }
      // The reads above also forced layout of render A, so the neighbours'
      // "no transition" render has been computed and can now be restored.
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
  // The twin is a fresh element, so its label opens to full width the instant
  // it mounts — while the in-flow box it stands in for is still mid-reveal
  // after a select-on-press, and the dots beyond it have not been pushed yet.
  // Measured 2026-09-01: the twin's leading edge sat 14px over the next dot
  // for the first ~40ms of every drag started right after a press. So while a
  // pill is in hand the twin's WIDTH follows the in-flow box's width, frame by
  // frame, written straight to the DOM (no React churn for a 200ms settle).
  // The loop also runs THROUGH THE SETTLE after a drop (2026-09-03): a drop
  // can land while the dot ahead is mid-flow (part covered, its ghost part
  // grown). The pill then glides back to its slot, and if the flow stopped at
  // the drop that dot popped to full size under the gliding pill and the ghost
  // vanished — Destin: "it still bugs out a bit when the chip is released".
  // With the flow fed the REAL pill's rect during the glide, the dot regrows
  // and the ghost shrinks away exactly as the pill uncovers them.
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
        // Its LEFT: the in-flow box plus the cursor's travel (dragStartX),
        // clamped to the row of pills — never past the first pill's left edge
        // or the last pill's right (Destin, R5: "it should stop moving at the
        // left/right boundaries … rather than sliding past"; the handler's
        // clamp never reached the DOM once React stopped writing `left`).
        // Layout positions, so the yields' transforms do not move the ends.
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
  // Chrome's model: the pill in hand is the thing that moves — under the
  // cursor, clamped to the strip — and every pill between its origin and its
  // target steps aside by one pill-width so the gap it will land in is already
  // open. On release there is nothing to jump to: it glides the last few px
  // home.
  //
  // HOW the pill in hand is drawn (2026-09-01): its in-flow box stays in the row
  // but invisible, still holding its slot and still animating its own width
  // (so the row reshapes naturally on a select-on-press), and a TWIN of it —
  // the same markup, same styles — floats absolutely inside the bar at the
  // cursor. The twin has no data attributes: everything that walks the row by
  // `[data-session-id]` (tear-off placement in main.ts, the perf lab, the
  // settle below) must find exactly one node per session.
  const dragOffsets = dragging && dragId
    ? neighbourOffsets(pillRectsRef.current, dragId, overId)
    : EMPTY_OFFSETS;

  // NO DOT IS EVER DRAWN TOUCHING THE PILL IN HAND (2026-09-02). Destin, after
  // a slide and then a blink had both been tried: "the problem is that the
  // dragged session kept visibly overlapping dots before they appeared to
  // begin to move. it would be fine if they teleport or fade in/fade out as
  // long as they dont visually touch the dragged pill." So the rule is
  // geometric, not timed: a dot within VEIL_PX of the twin is not drawn at
  // all (`.session-pill--veiled`, instant), it moves — a plain jump — while
  // it cannot be seen, and it fades back in only once it is clear of the pill
  // again. Two writers keep the set in step: the rAF loop below (proximity,
  // read off the DOM every frame, and the only thing that ever UNVEILS) and
  // this render (a dot whose step-aside offset changes is veiled in the same
  // commit that moves it, so a fast pointer can never land the jump in view).
  // Only dots: a wide neighbour still slides, on the fast-deceleration curve;
  // blanking a 190px name would leave a hole. Cleared when the drag ends.
  const veiledRef = useRef<Set<string>>(new Set());
  if (!dragging && veiledRef.current.size > 0) veiledRef.current.clear();
  // Mirror of the offsets for the rAF loop, which reads them every frame.
  const dragOffsetsRef = useRef<ReadonlyMap<string, number>>(EMPTY_OFFSETS);
  dragOffsetsRef.current = dragOffsets;
  // THE SWAP AND THE FLOW MUST LAND IN ONE FRAME. A yield is a React commit
  // (the dot's step-aside transform moves its box one pill-width across); the
  // flow that sizes the dot's two images ran only in the rAF loop below, one
  // frame later. In between, one frame painted the box at its NEW spot with
  // the OLD spot's scale and origin, and the ghost — still where the last
  // frame left it — at that same spot: the dot doubled on one side of the pill
  // and absent on the other. A hand rocking across the swap line does that
  // several times a second (probed 2026-09-03 with WOBBLE=7: 12px flicker on
  // every crossing; Destin, R9: "stilll janky"). So the flow also runs as a
  // LAYOUT effect on every commit that moves a box or lands the pill — after
  // the DOM changes, before paint — and the rAF loop only follows the cursor.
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
  // THE DOT FLOWS AROUND THE PILL (2026-09-03). Hiding the dot the pill is
  // passing over leaves its width as a hole beside the pill — always about
  // one dot's worth, ahead or behind depending on when it jumps — and Destin
  // saw it: "too much empty space on either side of the dragged chip". So
  // a dot the pill is over SHRINKS towards its far edge as the pill covers
  // its space, keeping FLOW_GAP_PX clear of the pill's edge, while a ghost of
  // it GROWS at its spot across the pill, keeping the same gap from the other
  // edge. When the pill has crossed its centre (DRAG_TUNE.margin) the real
  // dot jumps to that spot and the ghost takes over at the old one — both
  // images are drawn before and after, at sizes that sum to one, so the swap
  // shows nothing. Mass flows through the pill; nothing touches it; the row
  // never shows a hole. All of it is written by
  // the rAF loop below from the twin's rect each frame (`--flow`, the ghost),
  // never by React, for the reason twinMount gives. The veil stays as the
  // safety net for geometry the flow does not account for (the pickup, while
  // the row is still sliding under the cursor).
  // Which pills are dots in the pack the drag is judged against — for the rAF loop.
  const dotIdsRef = useRef<Set<string>>(new Set());


  return { dotIdsRef, twinMount, frozenPackRef, suppressClick, grabOffsetInPill, hoverLock, handleEnter, handleLeave, tearOffModel, handlePointerDown, handlePointerMove, handlePointerUp, carriedEl, carriedPos, handleDragStart, handleDragEnd, handleDragOver, handleDrop, handleClick, pillElement, flow, dragOffsets, veiledRef, hoveredId, dragActive, postDropHold, setPostDropHold, dragId, dragLeft, settle, setSettle, reorderQuiet, incomingDropActive, carried, dragging };
}
