// Width fitting for the session strip: what each pill needs and which ones open.
import React, { useState, useRef, useCallback, useEffect, useLayoutEffect, useMemo } from 'react';
import { packSessions, PILL_GAP, type SessionMeasurement, type PackResult } from '../header/pack-sessions';
import { pillMetrics, NAME_FONT, type PillMetrics } from '../header/pill-metrics';
import { useOneShotWindow } from '../../hooks/use-one-shot-window';
import { useTheme } from '../../state/theme-context';
import { type SessionEntry } from './session-marks';
import { COLLAPSED_PILL_PX } from './pill-flow';

/** Fallback for how long pill-label transitions stay on after a session switch, if the stylesheet cannot be read.
 *  The live value is `--dur-reveal` (motionWindowMs): a fixed number can close mid-animation and pop the label. */
const EXPAND_WINDOW_FALLBACK_MS = 340;
const EXPAND_WINDOW_SLACK_MS = 80;

/** The reveal time the current vocabulary needs, read off an element that
 *  inherits the tokens. `ms` or `s`; anything unreadable → the fallback. */
function motionWindowMs(el: Element | null): number {
  if (!el) return EXPAND_WINDOW_FALLBACK_MS;
  const cs = getComputedStyle(el);
  const read = (name: string) => {
    const v = cs.getPropertyValue(name).trim();
    const n = parseFloat(v);
    if (!Number.isFinite(n)) return NaN;
    return v.endsWith('ms') ? n : v.endsWith('s') ? n * 1000 : n;
  };
  const reveal = read('--dur-reveal');
  return Number.isFinite(reveal) && reveal > 0 ? Math.round(reveal + EXPAND_WINDOW_SLACK_MS) : EXPAND_WINDOW_FALLBACK_MS;
}

/** The "+N" overflow chip's room: ~24px (two digits) plus ml-1. Reserved only when something overflows. */
export const OVERFLOW_CHIP_PX = 28;

/** Whether two packs show the same tabs the same way, so a repack that changed nothing can keep the old object.
 *  The room (`pillBudget`) is judged apart, by the caller. */
function samePack(a: PackResult, b: PackResult): boolean {
  if (a.expanded.size !== b.expanded.size) return false;
  for (const id of a.expanded) if (!b.expanded.has(id)) return false;
  return a.collapsed.length === b.collapsed.length && a.collapsed.every((id, i) => id === b.collapsed[i])
    && a.overflow.length === b.overflow.length && a.overflow.every((id, i) => id === b.overflow[i]);
}

/** The room the strip's children have: the flex-1 wrapper's width (the strip's own is what its pills occupy, so
 *  a second pill could never appear) minus the strip's own padding. */
export function stripBudget(bar: HTMLElement): number {
  const cs = getComputedStyle(bar);
  const pad = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
  return (bar.parentElement?.clientWidth ?? bar.clientWidth) - pad;
}

/** Each session's pill widths, measured in the strip's own font. */
export function usePillMetrics(sessions: SessionEntry[], pillBarRef: React.RefObject<HTMLDivElement | null>) {
  const { themeApplied } = useTheme();
  const hasPills = sessions.length > 0;
  // Persistent measuring canvas — exists once per component, reused.
  const measureCanvasRef = useRef<HTMLCanvasElement | null>(null);
  if (measureCanvasRef.current === null && typeof document !== 'undefined') {
    measureCanvasRef.current = document.createElement('canvas');
  }

  // One measurement per session, shared by the packer and the label (arithmetic in header/pill-metrics.ts).
  // The font is read off the REAL rendered label: the UI font is monospace and a system-font canvas measures
  // ~15% narrow. Read on theme change and when the first pill appears, not after every commit (getComputedStyle
  // is a forced style flush, per streamed word). `themeApplied` is bumped one render AFTER the theme is in the
  // DOM, so keying on the theme itself would read the outgoing one.
  const [font, setFont] = useState<string>(NAME_FONT);
  useLayoutEffect(() => {
    const nameEl = pillBarRef.current?.querySelector('.session-pill__name');
    if (!nameEl) return;
    const name = getComputedStyle(nameEl).font;
    setFont((prev) => (name && name !== prev ? name : prev));
  }, [themeApplied, hasPills]);
  const metrics = useMemo(() => {
    const out = new Map<string, PillMetrics>();
    const ctx = measureCanvasRef.current?.getContext('2d') ?? null;
    const measure = (text: string, font: string) => {
      if (!ctx) return text.length * 7; // no canvas (tests): a rough monospace guess
      ctx.font = font;
      return ctx.measureText(text).width;
    };
    for (const s of sessions) {
      out.set(s.id, pillMetrics(s.name, measure, font));
    }
    return out;
  }, [sessions, font]);

  // What the packer is handed — shared by the repack below and by a press,
  // which packs the row it is about to become (see handlePointerDown).
  const measurementsOf = useCallback((): SessionMeasurement[] => sessions.map(s => ({
    id: s.id,
    expandedWidth: metrics.get(s.id)?.expandedWidth ?? 120,
    collapsedWidth: COLLAPSED_PILL_PX,
  })), [sessions, metrics]);

  return { hasPills, metrics, measurementsOf, font, themeApplied };
}

/** Which pills fit: the packed row, what a hover peek may open into, and the label-motion window. */
export function usePackedRow({ sessions, activeSessionId, metrics, measurementsOf, pillBarRef, packRef, frozenPackRef, dragId, dragLeft, postDropHold, hoveredId }: {
  sessions: SessionEntry[];
  activeSessionId: string | null;
  metrics: Map<string, PillMetrics>;
  measurementsOf: () => SessionMeasurement[];
  pillBarRef: React.RefObject<HTMLDivElement | null>;
  packRef: React.MutableRefObject<PackResult>;
  frozenPackRef: React.RefObject<PackResult | null>;
  dragId: string | null;
  dragLeft: number | null;
  postDropHold: boolean;
  hoveredId: string | null;
}) {
  const { themeApplied } = useTheme();
  const hasPills = sessions.length > 0;
  // --- Space-aware packing ---
  // Each pill's expanded width is measured on a hidden canvas (no layout thrash); collapsed is constant.
  const [pack, setPack] = useState<PackResult>({
    expanded: new Set(),
    collapsed: sessions.map(s => s.id),
    overflow: [],
    pillBudget: 0,
  });

  // packSessions always expands the active pill, and the label's `transition: 'none'` (which stops pills sliding
  // on every repack) would silence exactly the pill just clicked. So a short window on a change of active id (and
  // at drag start/end) overrides it; nothing else opens it. Its length is read off the stylesheet
  // (motionWindowMs): a getComputedStyle flush, so keyed on `themeApplied` (theme and Reduced Effects bump it).
  const [windowMs, setWindowMs] = useState(EXPAND_WINDOW_FALLBACK_MS);
  useLayoutEffect(() => {
    const ms = motionWindowMs(pillBarRef.current);
    setWindowMs((prev) => (ms !== prev ? ms : prev));
  }, [themeApplied]);
  const expandArmed = useOneShotWindow(`${activeSessionId}:${dragLeft !== null}`, windowMs);

  const displayPack = (dragId !== null || postDropHold) && frozenPackRef.current !== null ? frozenPackRef.current : pack;

  // The budget is cached: stripBudget forces a style+layout flush, and right after React's commit the DOM is
  // dirty. Read in the ResizeObserver callback (layout clean, so free) and once per theme application; a switch
  // reuses it. null = not measured yet.
  const budgetRef = useRef<number | null>(null);
  // Refs for the inputs so the callback stays stable: otherwise the ResizeObserver effect re-observes on every
  // switch, and a fresh observe() always delivers one more repack.
  const repackInputs = useRef({ activeSessionId, measurementsOf, hoveredId });
  repackInputs.current = { activeSessionId, measurementsOf, hoveredId };
  // The newest pill room, which `pack.pillBudget` may lag (see repack).
  const roomRef = useRef(0);
  const repack = useCallback(() => {
    const bar = pillBarRef.current;
    if (!bar) return;
    if (budgetRef.current === null) budgetRef.current = stripBudget(bar);   // see stripBudget
    const { activeSessionId: activeId, measurementsOf: measurements, hoveredId: hovered } = repackInputs.current;
    const result = packSessions({
      sessions: measurements(),
      activeId,
      budget: budgetRef.current,
      gap: PILL_GAP,
      triggerWidth: 24, // ▾ button is w-5 + ml-1
      overflowChipWidth: OVERFLOW_CHIP_PX,
    });
    // Skip an equal result, or a repack that changed nothing costs another render. A new room alone counts only while
    // a hover peek is open (the one thing sized by it): the header's controls animate their width on a chat switch,
    // and the room changing each frame redrew the whole strip per frame.
    roomRef.current = result.pillBudget;
    const peeking = hovered !== null && hovered !== activeId && !result.expanded.has(hovered);
    setPack((prev) => (samePack(prev, result) && (!peeking || prev.pillBudget === result.pillBudget) ? prev : result));
  }, []);

  // Pack on mount, on session-list change, and on any container resize.
  useLayoutEffect(() => { repack(); }, [repack, activeSessionId, measurementsOf]);
  // The strip's padding comes from the theme/zoom; re-read the room once when a theme lands.
  useLayoutEffect(() => {
    const bar = pillBarRef.current;
    if (!bar || budgetRef.current === null) return;
    const room = stripBudget(bar);
    if (room !== budgetRef.current) { budgetRef.current = room; repack(); }
  }, [themeApplied, repack]);
  useEffect(() => {
    const bar = pillBarRef.current;
    if (!bar) return;
    // Observe the wrapper, not the strip: the strip is content-sized and never grows when space appears.
    const target = bar.parentElement ?? bar;
    const ro = new ResizeObserver(() => { budgetRef.current = stripBudget(bar); repack(); });
    ro.observe(target);
    return () => ro.disconnect();
  }, [repack, hasPills]);

  // Mirror of `displayPack` for event handlers, which must read the CURRENT pack; a ref keeps handleEnter stable.
  useEffect(() => { packRef.current = displayPack; }, [displayPack]);

  // What a hover peek may open into: the strip's pill room minus the packed
  // row (each visible pill at its packed width, with the gaps). See
  // LabelStyleInput.room for why the peek is capped at all.
  const rowWidth = useMemo(() => {
    const visibleIds = sessions.filter(s => displayPack.expanded.has(s.id) || displayPack.collapsed.includes(s.id));
    const row = visibleIds.reduce((sum, s) =>
      sum + (displayPack.expanded.has(s.id) ? (metrics.get(s.id)?.expandedWidth ?? 120) : COLLAPSED_PILL_PX), 0)
      + Math.max(0, visibleIds.length - 1) * PILL_GAP;
    return row;
  }, [sessions, displayPack, metrics]);
  // A drag's frozen pack keeps the room it was made with; otherwise the newest.
  const peekRoom = Math.max(0, (displayPack === pack ? roomRef.current : displayPack.pillBudget) - rowWidth);

  return { expandArmed, displayPack, peekRoom, pack };
}
