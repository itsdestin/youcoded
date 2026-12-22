// Width fitting for the session strip: what each pill needs and which ones open.
import React, { useState, useRef, useCallback, useEffect, useLayoutEffect, useMemo } from 'react';
import { packSessions, PILL_GAP, type SessionMeasurement, type PackResult } from '../header/pack-sessions';
import { pillMetrics, NAME_FONT, type PillMetrics } from '../header/pill-metrics';
import { useOneShotWindow } from '../../hooks/use-one-shot-window';
import { useTheme } from '../../state/theme-context';
import { type SessionEntry } from './session-marks';
import { COLLAPSED_PILL_PX } from './pill-flow';

/** How long the pill-label transitions stay switched on after a session
 *  switch, if the stylesheet cannot be read: the name reveal, with slack. The
 *  live value is read off the strip's computed `--dur-reveal` (see
 *  motionWindowMs) — a fixed number tuned to one vocabulary closed
 *  mid-animation once another was picked, and the label popped to full size.
 *  Destin called the result "jank". */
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

/** The "+N" overflow chip's room: min-w-[18px] + px-1 fits two digits at
 *  ~24px, plus its ml-1 (4). Reserved by the packer only when something
 *  overflows — it did not know about the chip until 2026-09-03, and a full row
 *  was packed a chip too wide (see PackInput.budget for what that did). */
export const OVERFLOW_CHIP_PX = 28;

/** Whether two packs describe the same row, so a repack that changed nothing can keep the old object. */
function samePack(a: PackResult, b: PackResult): boolean {
  if (a.pillBudget !== b.pillBudget || a.expanded.size !== b.expanded.size) return false;
  for (const id of a.expanded) if (!b.expanded.has(id)) return false;
  return a.collapsed.length === b.collapsed.length && a.collapsed.every((id, i) => id === b.collapsed[i])
    && a.overflow.length === b.overflow.length && a.overflow.every((id, i) => id === b.overflow[i]);
}

/** The room the strip's children have: the flex-1 wrapper's width (not the
 *  strip's own, which is whatever its pills happen to occupy — a chicken-and-
 *  egg that once kept a 2nd pill from ever appearing) minus the strip's OWN
 *  padding, which the wrapper's width includes and the children cannot use. */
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

  // One measurement per session, shared by the packer (how much room a pill
  // needs) and the label (how wide its box opens to). The arithmetic lives in
  // header/pill-metrics.ts so the two cannot drift apart.
  //
  // The font is read off the REAL rendered label, not assumed: the UI font is
  // a monospace, and a system-font canvas measured it ~15% narrow. Read when
  // the theme (or its font setting) changes and when the first pill appears,
  // stored only when it changes, so a theme that swaps the font re-measures.
  // WHY not after every commit (2026-09-16 A2): getComputedStyle in the layout
  // phase is a forced style flush, and this effect ran once per render of the
  // strip — with the shell re-rendering per streamed word that was one forced
  // flush per word for the length of every reply. The font only changes with
  // the theme, so the dependency is `themeApplied`: the provider bumps it one
  // render AFTER it has written the theme to the DOM (its own WHY explains
  // why keying on the theme itself would read the outgoing theme).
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
export function usePackedRow({ sessions, activeSessionId, metrics, measurementsOf, pillBarRef, packRef, frozenPackRef, dragId, dragLeft, postDropHold }: {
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
}) {
  const { themeApplied } = useTheme();
  const hasPills = sessions.length > 0;
  // --- Space-aware packing ---
  // We measure each pill's expanded width offscreen using a hidden canvas
  // (no layout thrash). Collapsed width is constant (dot + padding ≈ 24 px).
  const [pack, setPack] = useState<PackResult>({
    expanded: new Set(),
    collapsed: sessions.map(s => s.id),
    overflow: [],
    pillBudget: 0,
  });

  // Fix (active pill snapped open): packSessions always marks the active pill
  // expanded, and the label's `transition: 'none'` — which exists to stop pills
  // sliding on every repack — therefore silenced exactly the pill the user just
  // clicked. Open a short window on a change of active session id, during which
  // that `none` is overridden. Nothing else opens it, so repack churn stays as
  // still as it is today.
  // The window is as long as the vocabulary needs (the name reveal), read off
  // the stylesheet — see motionWindowMs. Also armed when a drag starts and
  // ends, so a label that opens or closes at pickup or drop is inside the
  // repack-churn kill-switch's exception.
  // WHY themeApplied (2026-09-16 A2): motionWindowMs is a getComputedStyle
  // read — a forced style flush — and it ran after EVERY render. The reveal
  // duration lives in the stylesheet and changes only with the theme or with
  // Reduced Effects, both of which bump `themeApplied` once the DOM has them.
  const [windowMs, setWindowMs] = useState(EXPAND_WINDOW_FALLBACK_MS);
  useLayoutEffect(() => {
    const ms = motionWindowMs(pillBarRef.current);
    setWindowMs((prev) => (ms !== prev ? ms : prev));
  }, [themeApplied]);
  const expandArmed = useOneShotWindow(`${activeSessionId}:${dragLeft !== null}`, windowMs);

  const displayPack = (dragId !== null || postDropHold) && frozenPackRef.current !== null ? frozenPackRef.current : pack;

  // WHY the budget is cached (2026-10-05, perf-switch): stripBudget reads
  // getComputedStyle + clientWidth, which forces a style+layout flush. repack ran
  // it on EVERY active-session change — right after React's commit, when the DOM
  // is dirty — measured at 1.2 s over ~200 switches (median 5 ms, worst 17 ms) in
  // a real window. The room only changes when the wrapper is resized or the theme
  // changes the strip's padding, so it is read in the ResizeObserver callback
  // (layout is clean there, so the read is free) and once per theme application,
  // and a switch reuses it. null = not measured yet (first mount): measure then.
  const budgetRef = useRef<number | null>(null);
  // WHY refs for the inputs: the callback below must be stable. It used to depend
  // on the active id, so the ResizeObserver effect below tore down and re-observed
  // on every switch — and a fresh observe() always delivers an initial callback,
  // i.e. one more repack (and render) per switch.
  const repackInputs = useRef({ activeSessionId, measurementsOf });
  repackInputs.current = { activeSessionId, measurementsOf };
  const repack = useCallback(() => {
    const bar = pillBarRef.current;
    if (!bar) return;
    if (budgetRef.current === null) budgetRef.current = stripBudget(bar);   // see stripBudget
    const { activeSessionId: activeId, measurementsOf: measurements } = repackInputs.current;
    const result = packSessions({
      sessions: measurements(),
      activeId,
      budget: budgetRef.current,
      gap: PILL_GAP,
      triggerWidth: 24, // ▾ button is w-5 + ml-1
      overflowChipWidth: OVERFLOW_CHIP_PX,
    });
    // WHY skip an equal result: setPack always got a fresh object, so even a
    // repack that changed nothing cost the strip another render.
    setPack((prev) => (samePack(prev, result) ? prev : result));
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
    // Observe the wrapper (parentElement), not the strip itself. The strip is
    // content-sized and never grows on its own, so observing it would never
    // fire when more space becomes available.
    const target = bar.parentElement ?? bar;
    const ro = new ResizeObserver(() => { budgetRef.current = stripBudget(bar); repack(); });
    ro.observe(target);
    return () => ro.disconnect();
  }, [repack, hasPills]);

  // Mirror of `displayPack` for event handlers — they must read the CURRENT
  // pack at event time, not the one captured when the callback was created. A
  // ref, so handleEnter does not need it in its dependency list and stays
  // stable across repacks.
  useEffect(() => { packRef.current = displayPack; }, [displayPack]);

  // What a hover peek may open into: the strip's pill room minus the packed
  // row (each visible pill at its packed width, with the gaps). See
  // LabelStyleInput.room for why the peek is capped at all.
  const peekRoom = useMemo(() => {
    const visibleIds = sessions.filter(s => displayPack.expanded.has(s.id) || displayPack.collapsed.includes(s.id));
    const row = visibleIds.reduce((sum, s) =>
      sum + (displayPack.expanded.has(s.id) ? (metrics.get(s.id)?.expandedWidth ?? 120) : COLLAPSED_PILL_PX), 0)
      + Math.max(0, visibleIds.length - 1) * PILL_GAP;
    return Math.max(0, displayPack.pillBudget - row);
  }, [sessions, displayPack, metrics]);

  return { expandArmed, displayPack, peekRoom, pack };
}
