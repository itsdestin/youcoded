// Ctrl+F find-in-document, scoped to a container. Uses the CSS Custom Highlight API so the DOM
// is never mutated (that would fight React). The bar must be rendered OUTSIDE the searched
// container, or it matches its own text.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { ChevronDown, TextInput, Tooltip } from './ui';
import { ScreenMark } from '../shoot-mode';
import { resolveBodyRanges, type MessageFindHit } from './chat-message-find';
import { getSheetFind, onFindRewalk, onSheetDrawn, onSheetFindChange } from './artifact-views/artifact-find-bridge';

/** Chat-only source search; artifact documents use the live DOM path. */
export interface ChatFindAdapter {
  search: (query: string, signal: AbortSignal) => Promise<{ hits: readonly MessageFindHit[]; pending: boolean } | null> | { hits: readonly MessageFindHit[]; pending: boolean };
  beforeReveal?: () => void;
  pin: (hit: MessageFindHit) => () => void;
  resolve: (hit: MessageFindHit, query: string, signal: AbortSignal) => Promise<Range | null>;
  subscribe?: (listener: (phase: 'pending' | 'refresh') => void) => () => void;
  afterScroll?: () => void;
}

function highlightsSupported(): boolean {
  return typeof CSS !== 'undefined' && 'highlights' in CSS && typeof (window as any).Highlight === 'function';
}

function clearHighlights(hl: string, hlCurrent: string) {
  // `CSS` can be absent (jsdom, some WebViews); a throw in the unmount cleanup takes the whole
  // React tree down.
  if (typeof CSS === 'undefined') return;
  const h = (CSS as any).highlights;
  if (h) { h.delete(hl); h.delete(hlCurrent); }
}

export function computeRanges(root: HTMLElement, query: string): Range[] {
  const ranges: Range[] = [];
  const q = query.toLowerCase();
  if (!q) return ranges;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    // A typeset formula (.katex) holds a hidden second copy of itself and split-up glyphs: not searched.
    acceptNode: (n) => (n.nodeValue && n.nodeValue.trim().length && !n.parentElement?.closest('.katex')
      ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT),
  });
  let node: Node | null;
  while ((node = walker.nextNode())) {
    const text = (node.nodeValue ?? '').toLowerCase();
    let idx = text.indexOf(q);
    while (idx !== -1) {
      const r = document.createRange();
      r.setStart(node, idx);
      r.setEnd(node, idx + q.length);
      ranges.push(r);
      idx = text.indexOf(q, idx + q.length);
    }
  }
  return ranges;
}

// Spreadsheets: only data cells are searched and counted, not row numbers or column letters.
function computeSheetRanges(root: HTMLElement, query: string): Range[] {
  const out: Range[] = [];
  root.querySelectorAll<HTMLElement>('td[data-r]').forEach((td) => out.push(...computeRanges(td, query)));
  return out;
}

export function ContentFindBar({ containerRef, onClose, resetKey, highlightName = 'artifact-find', placeholder = 'Find in document', positionClassName = 'top-2 right-2', scrollRef, layout = 'floating', chatFind, initialQuery = '', focusRequest = 0, countNote }: {
  containerRef: React.RefObject<HTMLElement | null>;
  onClose: () => void;
  resetKey: string; // changes when the active artifact changes → reset the search
  // A distinct highlight name per surface, so two find bars do not clobber each other. Needs a
  // matching ::highlight() CSS rule.
  highlightName?: string;
  placeholder?: string;
  // Positioning classes for the floating bar.
  positionClassName?: string;
  // The scrolling viewport when it differs from the searched container (chat): without it the
  // off-screen check never fires.
  scrollRef?: React.RefObject<HTMLElement | null>;
  // 'floating' (default): a card over the content (artifact viewer). 'row': an in-flow strip
  // that pushes content down so it never covers a message (chat; `.find-row` sets the offset).
  layout?: 'floating' | 'row';
  chatFind?: ChatFindAdapter;
  // Shown beside the count when only part of the content was searched.
  countNote?: string;
  // Open already searching (a file opened from a search result). Does not take focus: on a phone
  // that would raise the keyboard over the match.
  initialQuery?: string;
  // Raised each time the keyboard asks for this bar again: take focus and select what is there.
  focusRequest?: number;
}) {
  const HL = highlightName;
  const HL_CURRENT = `${highlightName}-current`;
  const [query, setQuery] = useState(initialQuery);
  const [count, setCount] = useState(0);
  const [current, setCurrent] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  // rangesVersion bumps on each rebuild, so the highlight effect reruns for new ranges even when
  // count and index are unchanged.
  const rangesRef = useRef<Range[]>([]);
  const [rangesVersion, setRangesVersion] = useState(0);
  // Content can change under an open search (streaming); Next/Previous re-walk only if the
  // mutation count moved since the last walk.
  const mutationsRef = useRef(0);
  const walkedAtRef = useRef(0);
  const [walkKey, setWalkKey] = useState(0);
  const [pending, setPending] = useState(false);
  const chatHitsRef = useRef<readonly MessageFindHit[]>([]);
  const searchAbortRef = useRef<AbortController | null>(null);
  const chatFindRef = useRef(chatFind);
  chatFindRef.current = chatFind;
  const pendingRef = useRef(pending);
  pendingRef.current = pending;
  const queryRef = useRef(query);
  queryRef.current = query;
  const searchedQueryRef = useRef('');
  const recoveryUsedRef = useRef(false);
  const recoveryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => { recoveryUsedRef.current = false; }, [query, resetKey]);
  useEffect(() => () => { if (recoveryTimerRef.current != null) clearTimeout(recoveryTimerRef.current); }, []);

  useEffect(() => { if (!initialQuery) inputRef.current?.focus(); }, []);
  useEffect(() => {
    if (!focusRequest) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [focusRequest]);
  // Spreadsheets draw only visible cells, so their viewer registers a find adapter
  // (artifact-find-bridge.ts). adapterVersion re-reads it when a viewer registers or leaves.
  const [adapterVersion, setAdapterVersion] = useState(0);
  useEffect(() => (HL === 'artifact-find' ? onSheetFindChange(() => setAdapterVersion((v) => v + 1)) : undefined), [HL]);
  useEffect(() => (HL === 'artifact-find' ? onFindRewalk(() => setWalkKey((k) => k + 1)) : undefined), [HL]);
  useEffect(() => { setQuery(initialQuery); setCurrent(0); }, [resetKey]);
  useEffect(() => { setCurrent(0); }, [query]);

  useEffect(() => {
    const root = containerRef.current;
    if (!root || typeof MutationObserver === 'undefined') return;
    let recovery: ReturnType<typeof setTimeout> | null = null;
    const obs = new MutationObserver((records) => {
      mutationsRef.current++;
      if (!chatFindRef.current || !pendingRef.current || !queryRef.current) return;
      // A pending projection can become valid after Markdown's own commit. Ignore unrelated changes;
      // one coalesced recheck per body edit, never a polling loop.
      if (!records.some((record) => (record.target as Element).parentElement?.closest?.('[data-message-find-body]')
          || (record.target as Element).closest?.('[data-message-find-body]'))) return;
      if (recovery != null) clearTimeout(recovery);
      recovery = setTimeout(() => { recovery = null; recoveryUsedRef.current = false; setWalkKey((k) => k + 1); }, 80);
    });
    obs.observe(root, { childList: true, characterData: true, subtree: true });
    return () => { obs.disconnect(); if (recovery != null) clearTimeout(recovery); };
  }, [containerRef, resetKey]);

  useEffect(() => {
    if (!chatFind || !containerRef.current || typeof MutationObserver === 'undefined') return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const root = containerRef.current;
    const observer = new MutationObserver((records) => {
      if (!records.some((record) => record.type === 'childList' &&
          [...record.addedNodes, ...record.removedNodes].some((node) => node instanceof Element &&
            (node.matches('[data-message-find-body]') || !!node.querySelector('[data-message-find-body]'))))) return;
      if (timer != null) clearTimeout(timer);
      // afterScroll may mount folded rows in a later commit: refresh only mounted highlights.
      timer = setTimeout(() => {
        timer = null;
        if (!queryRef.current || pendingRef.current || !highlightsSupported() || !(CSS as any).highlights.has(HL_CURRENT)) return;
        const bodies = root.querySelectorAll<HTMLElement>('[data-message-find-body]');
        const ranges = Array.from(bodies, (body) => resolveBodyRanges(body, queryRef.current)).flat();
        (CSS as any).highlights.set(HL, new (window as any).Highlight(...ranges));
      }, 0);
    });
    observer.observe(root, { childList: true, subtree: true });
    return () => { observer.disconnect(); if (timer != null) clearTimeout(timer); };
  }, [!!chatFind, containerRef, HL, HL_CURRENT]);

  useEffect(() => chatFind?.subscribe?.((phase) => {
    if (phase === 'pending') { searchAbortRef.current?.abort(); recoveryUsedRef.current = false; pendingRef.current = true; setPending(true); clearHighlights(HL, HL_CURRENT); }
    else setWalkKey((k) => k + 1);
  }), [chatFind, HL, HL_CURRENT]);

  // The full-DOM walk runs only when query or artifact changes, or content changed since the
  // last walk (walkKey). Moving the current match reuses the ranges: walking per Enter is far
  // too slow on a long chat.
  useEffect(() => {
    if (chatFindRef.current) {
      const abort = new AbortController();
      searchAbortRef.current = abort;
      const apply = (result: { hits: readonly MessageFindHit[]; pending: boolean } | null) => {
        if (abort.signal.aborted || !result) return;
        chatHitsRef.current = result.hits;
        walkedAtRef.current = mutationsRef.current;
        pendingRef.current = result.pending;
        setPending(result.pending);
        setCount(result.hits.length);
        setRangesVersion((v) => v + 1);
      };
      // An earlier query's late slices must not publish.
      const changedQuery = searchedQueryRef.current !== query;
      searchedQueryRef.current = query;
      if (changedQuery) {
        pendingRef.current = !!query;
        setPending(!!query);
        clearHighlights(HL, HL_CURRENT);
      }
      const result = chatFindRef.current.search(query, abort.signal);
      if (result instanceof Promise) void result.then(apply);
      else apply(result);
      return () => { abort.abort(); if (searchAbortRef.current === abort) searchAbortRef.current = null; };
    }
    // A spreadsheet counts its own data, drawn or not.
    const sheet = HL === 'artifact-find' ? getSheetFind() : null;
    const sheetCount = sheet && query ? sheet.search(query) : 0;
    const root = containerRef.current;
    if (!root || !highlightsSupported()) { rangesRef.current = []; setCount(sheet ? sheetCount : 0); return; }
    const ranges = sheet ? computeSheetRanges(root, query) : computeRanges(root, query);
    rangesRef.current = ranges;
    walkedAtRef.current = mutationsRef.current;
    setCount(sheet ? sheetCount : ranges.length);
    setRangesVersion((v) => v + 1);
    if (ranges.length === 0) { clearHighlights(HL, HL_CURRENT); return; }
    const HighlightCtor = (window as any).Highlight;
    (CSS as any).highlights.set(HL, new HighlightCtor(...ranges));
  }, [query, resetKey, walkKey, adapterVersion, containerRef, HL, HL_CURRENT]);

  // The hit may be folded: hold one pin until navigation or unmount.
  useEffect(() => {
    const adapter = chatFindRef.current;
    if (!adapter || pending || !query || chatHitsRef.current.length === 0 || !highlightsSupported()) return;
    const hit = chatHitsRef.current[((current % chatHitsRef.current.length) + chatHitsRef.current.length) % chatHitsRef.current.length];
    const abort = new AbortController();
    let settleCleanup: (() => void) | undefined;
    // Find navigation is scroll intent: release auto-stick first, or a resize repins the tail.
    adapter.beforeReveal?.();
    const release = adapter.pin(hit);
    void adapter.resolve(hit, query, abort.signal).then((range) => {
      if (abort.signal.aborted) return;
      if (!range || range.toString().toLowerCase() !== query.toLowerCase()) {
        pendingRef.current = true;
        setPending(true);
        clearHighlights(HL, HL_CURRENT);
        // A folded row can commit before its Markdown content: one bounded second look.
        if (!recoveryUsedRef.current) {
          recoveryUsedRef.current = true;
          recoveryTimerRef.current = setTimeout(() => {
            recoveryTimerRef.current = null;
            setWalkKey((k) => k + 1);
          }, 80);
        }
        return;
      }
      recoveryUsedRef.current = false;
      const HighlightCtor = (window as any).Highlight;
      // Highlight every mounted match, excluding reasoning, tool and card text.
      const mountedBodies = containerRef.current?.querySelectorAll<HTMLElement>('[data-message-find-body]') ?? [];
      const mountedRanges = Array.from(mountedBodies, (body) => resolveBodyRanges(body, query)).flat();
      (CSS as any).highlights.set(HL, new HighlightCtor(...mountedRanges));
      (CSS as any).highlights.set(HL_CURRENT, new HighlightCtor(range));
      let jumped = false;
      try {
        const viewport = scrollRef?.current ?? containerRef.current;
        const rect = range.getBoundingClientRect();
        const vp = viewport?.getBoundingClientRect();
        if (vp && (rect.top < vp.top || rect.bottom > vp.bottom)) {
          (range.startContainer.parentElement as HTMLElement | null)?.scrollIntoView({ block: 'center' });
          jumped = true;
        }
      } catch { /* range geometry unavailable on detached nodes */ }
      // Nearby rows can change height on mount, so mount a bounded band and re-centre before paint.
      flushSync(() => adapter.afterScroll?.());
      if (jumped && !abort.signal.aborted && range.startContainer.isConnected) {
        (range.startContainer.parentElement as HTMLElement | null)?.scrollIntoView({ block: 'center' });
      }
      // Content above can grow a frame AFTER scrollIntoView and push the match under the bottom
      // chrome; a ResizeObserver allows one bounded correction without fighting user scroll.
      const root = containerRef.current;
      if (!root || typeof ResizeObserver === 'undefined') return;
      let frame: number | null = null;
      let corrections = 0;
      let stopped = false;
      const vpEl = scrollRef?.current ?? root;
      const events = ['wheel', 'touchstart', 'pointerdown', 'keydown'];
      const stop = () => {
        if (stopped) return;
        stopped = true;
        clearTimeout(expiry);
        if (frame !== null) cancelAnimationFrame(frame);
        observer.disconnect();
        for (const event of events) vpEl.removeEventListener(event, stopIntent);
      };
      const settle = () => {
        frame = null;
        if (stopped || abort.signal.aborted || !range.startContainer.isConnected) return;
        const viewport = scrollRef?.current ?? root;
        const vp = viewport.getBoundingClientRect();
        const rect = range.getBoundingClientRect();
        const overlay = document.querySelector('.chrome-wrapper--bottom')?.getBoundingClientRect();
        const bottom = overlay && overlay.top > vp.top && overlay.top < vp.bottom ? overlay.top : vp.bottom;
        const center = (vp.top + bottom) / 2;
        // Ignore sub-pixel drift.
        if (Math.abs((rect.top + rect.bottom) / 2 - center) > (bottom - vp.top) / 4) {
          (range.startContainer.parentElement as HTMLElement | null)?.scrollIntoView({ block: 'center' });
          if (++corrections >= 4) stop();
        }
      };
      const observer = new ResizeObserver(() => {
        if (!stopped && frame === null) frame = requestAnimationFrame(settle);
      });
      observer.observe(root);
      const expiry = setTimeout(() => {
        // An RO can report while rAF is throttled past expiry: drain that queued correction first.
        if (frame !== null && !stopped && !abort.signal.aborted) {
          cancelAnimationFrame(frame);
          frame = null;
          settle();
        }
        stop();
      }, 800);
      const stopIntent = () => stop();
      for (const event of events) vpEl.addEventListener(event, stopIntent, { once: true, passive: true });
      settleCleanup = stop;
    });
    return () => { abort.abort(); settleCleanup?.(); release(); clearHighlights(HL, HL_CURRENT); };
  }, [current, query, rangesVersion, pending, HL, HL_CURRENT, containerRef, scrollRef]);

  // Spreadsheet: scroll to match `current` and re-mark. Depends on the count, not the ranges, so
  // scrolling cannot loop back here. Without CSS Highlight API the cell gets an outline.
  const currentCellRef = useRef<[number, number] | null>(null);
  const outlinedRef = useRef<HTMLElement | null>(null);
  const markCurrent = useCallback((td: HTMLElement | null) => {
    if (outlinedRef.current && outlinedRef.current !== td) outlinedRef.current.style.boxShadow = '';
    outlinedRef.current = td;
    if (td && !highlightsSupported()) td.style.boxShadow = 'inset 0 0 0 2px #e8a317';
    if (td) currentCellRef.current = [Number(td.getAttribute('data-r')), Number(td.getAttribute('data-c'))];
  }, []);
  useEffect(() => () => { if (outlinedRef.current) outlinedRef.current.style.boxShadow = ''; }, []);
  useEffect(() => { if (!query) { markCurrent(null); currentCellRef.current = null; } }, [query, markCurrent]);
  const paintSheet = useCallback((td: HTMLElement | null) => {
    markCurrent(td);
    if (!highlightsSupported()) return;
    const Ctor = (window as any).Highlight;
    const root = containerRef.current;
    if (root) (CSS as any).highlights.set(HL, new Ctor(...computeSheetRanges(root, queryRef.current)));
    const mine = td ? computeRanges(td, queryRef.current) : [];
    if (mine.length) (CSS as any).highlights.set(HL_CURRENT, new Ctor(mine[0])); else (CSS as any).highlights.delete(HL_CURRENT);
  }, [HL, HL_CURRENT, containerRef, markCurrent]);
  useEffect(() => {
    const sheet = HL === 'artifact-find' ? getSheetFind() : null;
    if (!sheet || !query || count === 0) return undefined;
    let live = true;
    void sheet.reveal(((current % count) + count) % count).then((td) => {
      if (!live || !td) return;
      paintSheet(td);
    });
    return () => { live = false; };
  }, [current, query, count, adapterVersion, HL, paintSheet]);
  // Scrolling mounts new rows: re-mark once per frame.
  useEffect(() => {
    if (HL !== 'artifact-find') return undefined;
    let frame: number | null = null;
    const off = onSheetDrawn(() => {
      if (frame !== null || !getSheetFind() || !queryRef.current) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        const root = containerRef.current;
        const at = currentCellRef.current;
        const td = root && at ? root.querySelector<HTMLElement>(`td[data-r="${at[0]}"][data-c="${at[1]}"]`) : null;
        paintSheet(td);
      });
    });
    return () => { off(); if (frame !== null) cancelAnimationFrame(frame); };
  }, [HL, containerRef, paintSheet]);

  useEffect(() => {
    if (chatFindRef.current) return;
    if (HL === 'artifact-find' && getSheetFind()) return; // the effect above does this for sheets
    const ranges = rangesRef.current;
    if (ranges.length === 0 || !highlightsSupported()) return;
    // Never paint from outgrown ranges, and only skip: re-walking here would walk per token.
    if (walkedAtRef.current !== mutationsRef.current) return;
    const cur = ((current % ranges.length) + ranges.length) % ranges.length;
    const HighlightCtor = (window as any).Highlight;
    (CSS as any).highlights.set(HL_CURRENT, new HighlightCtor(ranges[cur]));
    try {
      // Off-screen is judged against the scrolling viewport.
      const viewport = scrollRef?.current ?? containerRef.current ?? null;
      if (!viewport) return;
      const rect = ranges[cur].getBoundingClientRect();
      const vpRect = viewport.getBoundingClientRect();
      if (rect.top < vpRect.top || rect.bottom > vpRect.bottom) {
        (ranges[cur].startContainer.parentElement as HTMLElement | null)?.scrollIntoView({ block: 'center' });
      }
    } catch { /* range geometry can throw on detached nodes — ignore */ }
  }, [current, rangesVersion, containerRef, scrollRef, HL_CURRENT]);

  useEffect(() => () => clearHighlights(HL, HL_CURRENT), [HL, HL_CURRENT]);

  const go = useCallback((dir: number) => {
    if (chatFindRef.current) {
      // Cached ranges make Next/Previous constant-time; re-walk only if the DOM changed.
      if (pending || mutationsRef.current !== walkedAtRef.current) setWalkKey((k) => k + 1);
      if (!pending) setCurrent((c) => c + dir);
      return;
    }
    // Streamed text since the last walk: re-walk first. The index stays unnormalised; its readers
    // take it modulo the count.
    if (mutationsRef.current !== walkedAtRef.current) setWalkKey((k) => k + 1);
    setCurrent((c) => c + dir);
  }, [pending]);

  const shown = pending ? '' : count > 0 ? `${((current % count) + count) % count + 1}/${count}` : (query ? '0/0' : '');

  // One set of controls for both layouts.
  const controls = (
    <>
      <TextInput
        ref={inputRef}
        size="sm"
        aria-label={placeholder}
        className="w-[150px]"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') { e.preventDefault(); go(e.shiftKey ? -1 : 1); }
          else if (e.key === 'Escape') { e.preventDefault(); onClose(); }
        }}
        placeholder={placeholder}
      />
      <span className="text-2xs text-fg-muted tabular-nums text-center px-1 min-w-[40px]">{shown}</span>
      {countNote && query && !pending && <span className="text-2xs text-fg-muted whitespace-nowrap">{countNote}</span>}
      <Tooltip text="Previous (Shift+Enter)"><button type="button" onClick={() => go(-1)}
        className="w-6 h-6 rounded-md inline-flex items-center justify-center text-fg-dim hover:text-fg hover:bg-well">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="m18 15-6-6-6 6" />
        </svg>
      </button>
      </Tooltip>
      <Tooltip text="Next (Enter)"><button type="button" onClick={() => go(1)}
        className="w-6 h-6 rounded-md inline-flex items-center justify-center text-fg-dim hover:text-fg hover:bg-well">
        <ChevronDown className="w-[13px] h-[13px]" />
      </button>
      </Tooltip>
      <Tooltip text="Close (Esc)"><button type="button" onClick={onClose}
        className="w-6 h-6 rounded-md inline-flex items-center justify-center text-fg-dim hover:text-fg hover:bg-well">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
        </svg>
      </button>
      </Tooltip>
    </>
  );

  // One bordered pill in both layouts; the row layout is a transparent lane reserving its height.
  const pill = 'flex items-center gap-1 px-1.5 py-1 rounded-lg bg-panel border border-edge shadow-lg';
  if (layout === 'row') {
    return (
      // shrink-0: must not be squeezed by the sibling scroller.
      <div className="find-row shrink-0 flex justify-end px-2 sm:px-3 py-1">
        <ScreenMark name="chat/find" />
        <div className={pill}>{controls}</div>
      </div>
    );
  }
  return (
    <div data-loupe-block className={`absolute ${positionClassName} z-20 ${pill}`}>
      {controls}
    </div>
  );
}
