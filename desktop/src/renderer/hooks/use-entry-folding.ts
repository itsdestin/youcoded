import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';

/**
 * Stop DRAWING conversation entries far off screen, without removing anything from the
 * reducer: the body becomes a spacer of its last height, so scroll height never changes and
 * unfolding is a render, not a disk read. Do not replace this with `content-visibility: auto`
 * (its paint containment clips theme glows) or by evicting from the reducer (re-fetched pages
 * are dropped as already-seen, and many readers fold the whole session's maps).
 *
 * Guard: use-entry-folding.test.ts.
 */

/**
* Distance outside the viewport before an entry may fold. Far wider than the `.in-view`
* observer's 200px: this one decides whether content EXISTS, and a tight band churns renders.
*/
const FOLD_MARGIN_PX = 1500;
export const FOLD_ROOT_MARGIN = `${FOLD_MARGIN_PX}px 0px`;

/**
* Folding waits for scrolling to STOP (mid-scroll it judders); unfolding runs at once.
*/
// Unfold is not debounced; kept at 0 for the tests.
export const UNFOLD_DEBOUNCE_MS = 0;
export const FOLD_IDLE_MS = 800;

/**
* How long a BACKGROUND conversation keeps what it had built. Its pane is
* `content-visibility: hidden`, so the observer calls everything out of view; folding on the
* short delay would make every tab switch pop messages in. Costs memory only.
*/
export const INACTIVE_FOLD_MS = 5 * 60 * 1000;

interface FoldState {
  folded: ReadonlySet<string>;
  heights: ReadonlyMap<string, number>;
}

const EMPTY: FoldState = { folded: new Set(), heights: new Map() };

export interface EntryFolding {
  /** Callback ref for a timeline entry wrapper. Stable across renders. */
  registerEntry: (el: HTMLElement | null) => () => void;
  isFolded: (key: string) => boolean;
  heightOf: (key: string) => number | undefined;
  /**
  * Rebuild every folded entry within FOLD_MARGIN_PX NOW. Called from a layout effect on a
  * session switch, so the pane's first visible frame already has its messages (the observer
  * reports a frame late).
  */
  unfoldNearViewport: () => void;
  /** Reveal only this registered row and keep its body mounted until release. */
  revealAndPin: (key: string) => () => void;
}

/**
* @param enabled false suspends folding and unfolds everything. Chat Find stays enabled and
*   uses a targeted reveal/pin instead.
* @param active  false while this pane is in the background (see INACTIVE_FOLD_MS).
*/
export function useEntryFolding(
  enabled: boolean,
  rootRef: React.RefObject<HTMLElement | null>,
  active = true,
  /**
  * Entries that start FOLDED on the first render, with the height to hold for each
  * (state/first-draw-plan.ts). Read once, on mount.
  */
  seed?: ReadonlyArray<readonly [string, number]>,
): EntryFolding {
  const [state, setState] = useState<FoldState>(() => (seed?.length
    ? { folded: new Set(seed.map(([k]) => k)), heights: new Map(seed) }
    : EMPTY));

  // Refs, not state: the observer fires for hundreds of elements at once.
  // Seeded from the same list as `state`: flushFold/flushUnfold read these, not the state.
  const heights = useRef<Map<string, number>>(null as unknown as Map<string, number>);
  const folded = useRef<Set<string>>(null as unknown as Set<string>);
  if (heights.current === null) { heights.current = new Map(state.heights); folded.current = new Set(state.folded); }
  // MEMBERSHIP, not a queue: an entry prepended above the viewport reports "out of view" once,
  // before it can be measured, and never again. Every flush re-checks every member.
  const outOfView = useRef(new Set<string>());
  // The live element per key, so a fold MEASURES its height then. Recording heights only when
  // visible leaves most of a prepended page unfoldable.
  const elements = useRef(new Map<string, HTMLElement>());
  const pins = useRef(new Map<string, number>());
  const observer = useRef<IntersectionObserver | null>(null);
  const unfoldTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const foldTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const activeRef = useRef(active);
  activeRef.current = active;

  const publish = useCallback(() => {
    setState({ folded: new Set(folded.current), heights: new Map(heights.current) });
  }, []);
  // Holds the topmost visible entry still while a guessed-height spacer above it becomes real
  // (not every webview has `overflow-anchor`). `top` is the DOCUMENT position (screen top +
  // scrollTop): the draw may land frames later, and a screen-relative anchor would undo the
  // reader's own scroll. Native anchoring is switched off from capture until the correction,
  // or both correct the same shift and the view jumps twice as far.
  const anchor = useRef<{ el: HTMLElement; top: number } | null>(null);
  const priorAnchoring = useRef<string | null>(null);
  /** Keys unfolded since the last commit, whose real height is read once they are drawn. */
  const justUnfolded = useRef(new Set<string>());
  const captureAnchor = useCallback((alsoSkip?: ReadonlySet<string>) => {
    const root = rootRef.current;
    anchor.current = null;
    if (!root) return;
    if (priorAnchoring.current === null) priorAnchoring.current = root.style.overflowAnchor;
    root.style.overflowAnchor = 'none';
    const rootTop = root.getBoundingClientRect().top;
    const entries = root.querySelectorAll<HTMLElement>('[data-entry-key]');
    // Entries are in layout order, so binary search for the first one still on screen.
    let lo = 0, hi = entries.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (entries[mid].getBoundingClientRect().bottom > rootTop) hi = mid;
      else lo = mid + 1;
    }
    // Skip on-screen spacers: anchoring to one shifts what is drawn below it by the guess error.
    // Use the first DRAWN entry in view, else the topmost.
    const rootBottom = root.getBoundingClientRect().bottom;
    let pick = lo;
    const skip = (key: string) => folded.current.has(key) || !!alsoSkip?.has(key);
    while (pick < entries.length && skip(entries[pick].dataset.entryKey ?? '')
      && entries[pick].getBoundingClientRect().top < rootBottom) pick++;
    const el = entries[pick] && entries[pick].getBoundingClientRect().top < rootBottom ? entries[pick] : entries[lo];
    if (el) anchor.current = { el, top: el.getBoundingClientRect().top - rootTop + root.scrollTop };
  }, [rootRef]);
  // Measure the anchor AGAIN while this render is being prepared, just before the new rows reach the screen.
  // WHY (first-draw-stability journey, 2026-11-05): the anchor is first taken when an unfold is asked for (an
  // observer callback, a timer, a scroll), but the commit comes a render later, which on a slow or busy machine
  // is hundreds of milliseconds. A scroll by the reader in that gap was then read as layout drift and undone:
  // the view jumped back a whole wheel step (1,200 px at 12x CPU throttle, 2 runs in 10). Rendering and
  // committing an ordinary update happen in one task, so nothing can scroll between this measure and the
  // layout effect below that puts the anchor back. The rows being unfolded are still spacers in the DOM here
  // (they left `folded` already), so they are skipped like folded rows when picking the anchor.
  const renderedState = useRef(state);
  if (renderedState.current !== state) {
    renderedState.current = state;
    if (anchor.current) captureAnchor(justUnfolded.current);
  }
  const removalPublishPending = useRef(false);
  const publishRemovals = useCallback(() => {
    if (removalPublishPending.current) return;
    removalPublishPending.current = true;
    // Detached keys must leave the spacer snapshot too, batched so clearing a page does not copy
    // the whole history once per row.
    queueMicrotask(() => {
      removalPublishPending.current = false;
      publish();
    });
  }, [publish]);

  const flushUnfold = useCallback(() => {
    unfoldTimer.current = null;
    let changed = false;
    for (const key of folded.current) {
      if (!outOfView.current.has(key)) {
        if (!changed) captureAnchor();
        folded.current.delete(key); justUnfolded.current.add(key); changed = true;
      }
    }
    if (changed) publish();
  }, [publish, captureAnchor]);

  const flushFold = useCallback(() => {
    foldTimer.current = null;
    if (!enabledRef.current) return;
    let changed = false;
    for (const key of outOfView.current) {
      if (folded.current.has(key) || pins.current.has(key)) continue;
      // Measure now; fall back to the height remembered while visible (a background pane's
      // `content-visibility: hidden` children measure 0).
      const live = elements.current.get(key)?.offsetHeight ?? 0;
      const h = live > 0 ? live : heights.current.get(key);
      // Never fold without a height: a 0px spacer collapses the scroll under the reader.
      if (!h) continue;
      heights.current.set(key, h);
      folded.current.add(key);
      changed = true;
    }
    if (changed) publish();
  }, [publish]);

  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') return;
    // Root is the SCROLLER, not the viewport: with `root: null`, `.chat-scroll` still clips at its
    // true bounds, so rootMargin buys no lead and entries pop in as they appear.
    const root = rootRef.current ?? null;
    const io = new IntersectionObserver((entries) => {
      let enteredBand = false;
      for (const entry of entries) {
        const key = (entry.target as HTMLElement).dataset.entryKey;
        if (!key) continue;
        if (entry.isIntersecting) {
          // Measure only while unfolded: a folded entry's height is our own spacer.
          if (!folded.current.has(key)) {
            const h = (entry.target as HTMLElement).offsetHeight;
            if (h > 0) heights.current.set(key, h);
          }
          outOfView.current.delete(key);
          enteredBand = true;
        } else {
          outOfView.current.add(key);
          // Restarted on every report, so it fires only once scrolling settles.
          if (foldTimer.current != null) clearTimeout(foldTimer.current);
          foldTimer.current = setTimeout(flushFold, activeRef.current ? FOLD_IDLE_MS : INACTIVE_FOLD_MS);
        }
      }
      // Unfold immediately and with flushSync: a debounced or scheduled draw loses to a fast flick
      // (blank spacers in view), and a late draw at scrollTop 0 leaves a jump the anchor cannot fix.
      if (enteredBand) {
        if (unfoldTimer.current != null) { clearTimeout(unfoldTimer.current); unfoldTimer.current = null; }
        flushSync(() => flushUnfold());
      }
    }, { root, rootMargin: FOLD_ROOT_MARGIN });
    observer.current = io;
    // Ref callbacks run BEFORE this effect, so entries on the first commit (and after a deps
    // change) registered while there was no observer. Observe them all here.
    for (const el of elements.current.values()) io.observe(el);
    return () => {
      io.disconnect();
      observer.current = null;
      if (unfoldTimer.current != null) clearTimeout(unfoldTimer.current);
      if (foldTimer.current != null) clearTimeout(foldTimer.current);
      unfoldTimer.current = null;
      foldTimer.current = null;
    };
  }, [flushFold, flushUnfold, rootRef]);

  // Release held nodes and pins even if React detaches refs after the observer effect.
  useEffect(() => () => {
    elements.current.clear();
    pins.current.clear();
    folded.current.clear();
    heights.current.clear();
    outOfView.current.clear();
  }, []);

  // The pane changed sides; re-time the pending fold. To the background: an armed short fold
  // would blank it. To the front: what was on screen may now be far away and will not report
  // again, so it needs a flush.
  useEffect(() => {
    if (outOfView.current.size === 0 && foldTimer.current == null) return;
    if (foldTimer.current != null) clearTimeout(foldTimer.current);
    foldTimer.current = setTimeout(flushFold, active ? FOLD_IDLE_MS : INACTIVE_FOLD_MS);
  }, [active, flushFold]);

  const unfoldNearViewport = useCallback(() => {
    const root = rootRef.current;
    if (!root || folded.current.size === 0) return;
    const r = root.getBoundingClientRect();
    const top = r.top - FOLD_MARGIN_PX;
    const bottom = r.bottom + FOLD_MARGIN_PX;
    let changed = false;
    // Binary search (timeline rows are in layout order): Find can jump into the middle of
    // thousands of spacers, too many to scan.
    const entries = root.querySelectorAll<HTMLElement>('[data-entry-key]');
    let lo = 0, hi = entries.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (entries[mid].getBoundingClientRect().top > bottom) hi = mid;
      else lo = mid + 1;
    }
    for (let i = lo - 1; i >= 0; i--) {
      const el = entries[i];
      const b = el.getBoundingClientRect();
      if (b.bottom < top) break;
      const key = el.dataset.entryKey;
      if (!key || !folded.current.has(key)) continue;
      if (!changed) captureAnchor();
      folded.current.delete(key);
      justUnfolded.current.add(key);
      // Drop from `outOfView` too, or the next flush folds it straight back.
      outOfView.current.delete(key);
      changed = true;
    }
    if (changed) publish();
  }, [publish, rootRef, captureAnchor]);

  // Also on scroll: the observer reports a frame late, and a fast flick outruns it. A scroll
  // event fires before its frame; unfoldNearViewport + flushSync commit before paint.
  const unfoldRef = useRef<() => void>(NOOP);
  unfoldRef.current = unfoldNearViewport;
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const onScroll = () => { if (enabledRef.current && activeRef.current && folded.current.size > 0) flushSync(() => unfoldRef.current()); };
    root.addEventListener('scroll', onScroll, { passive: true });
    return () => root.removeEventListener('scroll', onScroll);
  }, [rootRef]);

  // Suspending must unfold synchronously enough that the find bar never walks holes.
  useEffect(() => {
    if (enabled) return;
    if (foldTimer.current != null) { clearTimeout(foldTimer.current); foldTimer.current = null; }
    if (folded.current.size === 0) return;
    folded.current.clear();
    publish();
  }, [enabled, publish]);

  const revealAndPin = useCallback((key: string) => {
    const owner = elements.current.get(key);
    if (!owner) return NOOP;
    pins.current.set(key, (pins.current.get(key) ?? 0) + 1);
    if (folded.current.delete(key)) publish();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      // A removed key can be reused; an old selection must not unpin it.
      if (elements.current.get(key) !== owner) return;
      const count = pins.current.get(key);
      if (count === 1) pins.current.delete(key);
      else if (count) pins.current.set(key, count - 1);
      // After the last release, idle folding resumes for this row.
      if (count === 1 && outOfView.current.has(key) && enabledRef.current) {
        if (foldTimer.current != null) clearTimeout(foldTimer.current);
        foldTimer.current = setTimeout(flushFold, activeRef.current ? FOLD_IDLE_MS : INACTIVE_FOLD_MS);
      }
    };
  }, [flushFold, publish]);

  // Always return a cleanup, so React never calls the ref with null (see useObservedRef).
  const registerEntry = useCallback((el: HTMLElement | null) => {
    if (!el) return NOOP;
    const key = el.dataset.entryKey;
    if (key) elements.current.set(key, el);
    const io = observer.current;
    const cleanup = () => {
      // Only if it still points at THIS element: a swapped node registers before the old releases.
      if (key && elements.current.get(key) === el) {
        elements.current.delete(key);
        outOfView.current.delete(key);
        const wasFolded = folded.current.delete(key);
        const hadHeight = heights.current.delete(key);
        pins.current.delete(key);
        if (wasFolded || hadHeight) publishRemovals();
      }
    };
    if (!io) return cleanup;
    io.observe(el);
    return () => { io.unobserve(el); cleanup(); };
  }, [publishRemovals]);

  // After an unfold draws: restore the anchor, then record real heights (the observer never
  // re-reports an entry that stays in view). A hidden pane reads 0 and keeps what it had.
  useLayoutEffect(() => {
    const a = anchor.current;
    anchor.current = null;
    const root = rootRef.current;
    if (a && root && a.el.isConnected) {
      const drift = a.el.getBoundingClientRect().top - root.getBoundingClientRect().top + root.scrollTop - a.top;
      if (Math.abs(drift) > 0.5) root.scrollTop += drift;
    }
    if (root && priorAnchoring.current !== null) { root.style.overflowAnchor = priorAnchoring.current; priorAnchoring.current = null; }
    for (const key of justUnfolded.current) {
      const h = elements.current.get(key)?.offsetHeight ?? 0;
      if (h > 0) heights.current.set(key, h);
    }
    justUnfolded.current.clear();
  }, [state, rootRef]);

  const isFolded = useCallback((key: string) => state.folded.has(key), [state]);
  const heightOf = useCallback((key: string) => state.heights.get(key), [state]);

  return { registerEntry, isFolded, heightOf, unfoldNearViewport, revealAndPin };
}

const NOOP = () => {};
