// A previewed past conversation, read a page at a time (never "load everything"). The chat reducer is LOCAL: the
// app's chat store is serialized to remote browsers, and a preview is not a session.
import { useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react';
import PreviewTimeline from './PreviewTimeline';
import { ErrorState } from './ui/states';
import { BugReportPopup, type ReportContext } from './development/BugReportPopup';
import { chatReducer } from '../state/chat-reducer';
import { useEntryFolding } from '../hooks/use-entry-folding';
import type { ChatAction, ChatState } from '../state/chat-types';
import { COPY, copyOfCursor, previewSessionKey, type ChatsearchProvider } from '../../shared/chatsearch-refs';
import { useJumpToMatch } from './resume-browser/use-jump-to-match';
import type { TranscriptPageResult } from '../../shared/types';

// `title` comes from the host; '' falls back to COPY.untitled.
type Phase = { kind: 'loading' } | { kind: 'ready' } | { kind: 'error'; message: string };

const RESET = { type: '__preview_reset' } as const;
function previewReducer(state: ChatState, action: ChatAction | typeof RESET): ChatState {
  return action.type === RESET.type ? new Map() : chatReducer(state, action as ChatAction);
}

export default function SessionPreviewPane({ provider, id, title, onSettled, projectSlug, version, backdrop = true, topInset = 0, bottomInset = 0, onTopReserved, active = true, readPage, subtitle, matchAnchor, matchWords }: {
  provider: ChatsearchProvider;
  id: string;
  title: string;
  /** Fired once a first load settles. The Resume browser holds its arrival animation until then. */
  onSettled?: (id: string) => void;
  /** Which stored copy of a chat that has two. Omitted = the chat itself. */
  version?: string;
  /** With it, main opens the file without an index lookup. */
  projectSlug?: string;
  /** False when the host paints the preview surface itself over a larger area. */
  backdrop?: boolean;
  /** Height of whatever the host floats over the top of this pane. */
  topInset?: number;
  /** Height of a band floating over the foot: the list can scroll clear of it. */
  bottomInset?: number;
  /** Told when that room is reserved or released. */
  onTopReserved?: (reserved: boolean) => void;
  /** False while mounted but hidden: no resize observer, no layout reads. */
  active?: boolean;
  /** For a conversation that is not a chat (an automation's run): read it from here instead. Keep it stable. */
  readPage?: (before?: number) => Promise<{ ok: boolean; error?: string } & Partial<TranscriptPageResult>>;
  /** Replaces the "<assistant> · read-only" line. */
  subtitle?: string;
  /** A search hit: open at the message holding this text, with these words highlighted. */
  matchAnchor?: string;
  matchWords?: string;
}) {
  const key = previewSessionKey(id);
  const [chat, dispatch] = useReducer(previewReducer, undefined, () => new Map() as ChatState);
  const session = chat.get(key);
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' });
  // A failed older page shows at the top of the list, keeping `phase` 'ready'. An object because '' is a real
  // "no reason given" failure.
  const [olderError, setOlderError] = useState<{ message: string } | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  // Distant entries render as spacers. Always on: no find bar reaches a preview pane.
  const folding = useEntryFolding(true, scrollRef);
  const jumpToEnd = useRef(false);
  const keepFromBottom = useRef<number | null>(null);

  // Generation token for in-flight reads: the pane is reused for a new conversation without unmounting.
  const genRef = useRef(0);

  // Both "Report bug" and "Diagnose" open it.
  const [reportContext, setReportContext] = useState<ReportContext | null>(null);

  const read = useCallback(async (older?: TranscriptPageResult['cursor']): Promise<TranscriptPageResult> => {
    const req = {
      provider, id,
      ...(older ? { before: older.offset, ...copyOfCursor(older) } : {}),
      ...(projectSlug ? { projectSlug } : {}),
      ...(version ? { copy: version } : {}),
    };
    const res = readPage ? await readPage(older?.offset) : await window.claude.chatsearch.read(req);
    // Never invent a cause: an empty message gives the general Report-bug card.
    if (!res?.ok) throw new Error(res?.error);
    if (!Array.isArray(res.events)) throw new Error();
    return res as TranscriptPageResult;
  }, [provider, id, projectSlug, version, readPage]);

  // A ref, so an inline callback does not rebuild loadNewest and re-read.
  const onSettledRef = useRef(onSettled);
  onSettledRef.current = onSettled;

  const show = useCallback((page: TranscriptPageResult) => {
    dispatch({ type: 'SESSION_INIT', sessionId: key });
    dispatch({ type: 'HISTORY_PAGE_LOADED', sessionId: key, events: page.events, cursor: page.cursor, hasMore: page.hasMore, reconcileInterruptedToolIds: page.reconcileInterruptedToolIds });
    jumpToEnd.current = true;
    setPhase({ kind: 'ready' });
  }, [key]);

  const loadNewest = useCallback(() => {
    const myGen = ++genRef.current;
    dispatch(RESET);
    setPhase({ kind: 'loading' });
    setOlderError(null);
    keepFromBottom.current = null;
    return read().then((page) => {
      if (genRef.current !== myGen) return;
      show(page);
      onSettledRef.current?.(id);
    }).catch((e) => {
      if (genRef.current !== myGen) return;
      onSettledRef.current?.(id);
      setPhase({ kind: 'error', message: e instanceof Error ? e.message : '' });
    });
  }, [read, show, id]);

  useEffect(() => { void loadNewest(); }, [loadNewest]);
  // A chat whose messages are still being copied here is asked for again until they arrive. Quietly: the message stays up
  // until there is something to put in its place. WHY a timer: nothing announces that a chat's lines have landed.
  const waiting = phase.kind === 'error' && (phase.message === COPY.meshArriving || phase.message === COPY.meshAway);
  useEffect(() => {
    if (!waiting || !active) return;
    let asking = false;
    const timer = setInterval(() => {
      // Nobody is looking while hidden (tests/visible-intervals.test.ts).
      if (document.hidden || asking) return;
      asking = true;
      const myGen = genRef.current;
      read().then((page) => {
        if (genRef.current === myGen) show(page);
      }).catch((e) => {
        if (genRef.current === myGen) setPhase({ kind: 'error', message: e instanceof Error ? e.message : '' });
      }).finally(() => { asking = false; });
    }, 2000);
    return () => clearInterval(timer);
  }, [waiting, active, read, show]);
  // A read finishing after unmount must count as superseded, or onSettled sets state on a torn-down tree.
  useEffect(() => () => { genRef.current++; }, []);

  const cursor = session?.history.cursor ?? null;
  const hasMore = !!session?.history.hasMore;
  const loadingOlder = !!session?.history.loading;

  const loadOlder = useCallback(async () => {
    if (!cursor || loadingOlder) return;
    const myGen = genRef.current; // captured, not bumped
    // `history.loading` is the one-in-flight guard, so announce first.
    dispatch({ type: 'HISTORY_PAGE_REQUESTED', sessionId: key });
    setOlderError(null);
    try {
      const page = await read(cursor);
      if (genRef.current !== myGen) return;
      const el = scrollRef.current;
      keepFromBottom.current = el ? el.scrollHeight - el.scrollTop : null;
      dispatch({ type: 'HISTORY_PAGE_LOADED', sessionId: key, events: page.events, cursor: page.cursor, hasMore: page.hasMore, reconcileInterruptedToolIds: page.reconcileInterruptedToolIds });
    } catch (e) {
      if (genRef.current !== myGen) return;
      dispatch({ type: 'HISTORY_PAGE_FAILED', sessionId: key });
      setOlderError({ message: e instanceof Error ? e.message : '' });
    }
  }, [cursor, loadingOlder, read, key]);

  // Not re-armed while an error shows, or it would retry in a loop.
  useEffect(() => {
    if (!hasMore || loadingOlder || olderError || typeof IntersectionObserver === 'undefined') return;
    const el = sentinelRef.current;
    const root = scrollRef.current;
    if (!el || !root) return;
    const io = new IntersectionObserver(
      (entries) => { if (entries.some((e) => e.isIntersecting)) void loadOlder(); },
      { root, rootMargin: '400px 0px' },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [hasMore, loadingOlder, olderError, loadOlder]);

  // Room under the floating card: a conversation too short to scroll could never move the card, so pad the top by
  // its height. Decided on the height WITHOUT the padding, so it cannot oscillate.
  const appliedInset = useRef(0);
  const topInsetRef = useRef(topInset);
  topInsetRef.current = topInset;
  const onTopReservedRef = useRef(onTopReserved);
  onTopReservedRef.current = onTopReserved;
  const activeRef = useRef(active);
  activeRef.current = active;
  const fitTopInset = useCallback(() => {
    const el = scrollRef.current;
    const inset = topInsetRef.current;
    // Skip layout reads when nothing floats or the pane is hidden.
    if (!el || !activeRef.current || (inset <= 0 && appliedInset.current === 0)) return;
    const natural = el.scrollHeight - appliedInset.current;
    const next = inset > 0 && natural <= el.clientHeight ? inset : 0;
    if (next === appliedInset.current) return;
    const fromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    el.style.paddingTop = next ? `calc(0.75rem + ${next}px)` : '';
    el.toggleAttribute('data-top-reserved', next > 0);
    const wasReserved = appliedInset.current > 0;
    appliedInset.current = next;
    // Reserving scrolls to top: holding the bottom distance would scroll the first message back under the card.
    el.scrollTop = next ? 0 : Math.max(0, el.scrollHeight - el.clientHeight - fromBottom);
    if (wasReserved !== next > 0) onTopReservedRef.current?.(next > 0);
  }, []);
  // Resizes and expanded cards are caught here.
  const reserveOn = topInset > 0 && active;
  useEffect(() => {
    const el = scrollRef.current;
    if (!reserveOn || !el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => fitTopInset());
    ro.observe(el);
    for (const child of Array.from(el.children)) ro.observe(child);
    return () => ro.disconnect();
  }, [reserveOn, phase.kind, !!session, fitTopInset]);

  // Before paint, so neither jump nor prepend is seen moving.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    fitTopInset();
    if (jumpToEnd.current) {
      jumpToEnd.current = false;
      el.scrollTop = el.scrollHeight;
    } else if (keepFromBottom.current !== null) {
      el.scrollTop = el.scrollHeight - keepFromBottom.current;
      keepFromBottom.current = null;
    }
  }, [chat, phase, topInset, active, fitTopInset]);

  // Room under a floating band; a reader at the newest message stays there.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    // No layout reads when nothing floats or ever did.
    if (!el || (!bottomInset && !el.style.paddingBottom)) return;
    const atEnd = el.scrollHeight - el.scrollTop - el.clientHeight < 8;
    el.style.paddingBottom = bottomInset ? `calc(0.75rem + ${bottomInset}px)` : '';
    if (atEnd) el.scrollTop = el.scrollHeight;
  }, [bottomInset]);

  // After the effect above, so it wins over the jump to the newest message.
  useJumpToMatch({ anchor: matchAnchor, words: matchWords, active: active && phase.kind === 'ready', session, scrollRef, hasMore: hasMore && !olderError, loadingOlder, loadOlder });

  // A host's own reader answers with whole sentences; the prefix would say it twice.
  const errPrefix = readPage ? '' : COPY.errReadPrefix;

  return (
    <div className={`relative flex h-full min-h-0 w-full min-w-0 flex-col${backdrop ? ' preview-backdrop' : ''}`}>
      {/* NO .scroll-mask: a mask would stop the frosted bubbles blurring what is behind them. */}
      <div ref={scrollRef} className="relative min-h-0 flex-1 overflow-y-auto py-3" style={{ overflowAnchor: 'none' }}>
        {/* No header or close here: each host's top bar has them. */}
        <div className="mb-2 px-4 text-xs text-fg-muted">{subtitle ?? COPY.paneSubtitle(provider)}</div>
        {phase.kind === 'loading' && <p className="px-4 text-sm text-fg-muted">{COPY.loading}</p>}
        {phase.kind === 'error' && (
          <div className="px-4">
            {phase.message
              ? <ErrorState mode="recoverable" message={`${errPrefix}${phase.message}`} onRetry={() => void loadNewest()} />
              : (
                <ErrorState
                  mode="general"
                  title={COPY.errReadUnknownTitle}
                  explainer={COPY.errReadUnknownExplainer}
                  onReportBug={() => setReportContext({ surface: 'Reading a past conversation' })}
                  onDiagnose={() => setReportContext({ surface: 'Reading a past conversation', diagnose: true })}
                />
              )}
          </div>
        )}
        {phase.kind === 'ready' && session && (
          // data-conversation-*: lets the right-click menu work here (build-menu.ts).
          <div className="w-full min-w-0" data-conversation-id={id} data-conversation-title={title}>
            {olderError && (
              <div className="px-4 py-2">
                {olderError.message
                  ? <ErrorState mode="recoverable" variant="inline" message={`${errPrefix}${olderError.message}`} onRetry={() => void loadOlder()} />
                  : (
                    <ErrorState
                      mode="general"
                      title={COPY.errReadUnknownTitle}
                      explainer={COPY.errReadUnknownExplainer}
                      onReportBug={() => setReportContext({ surface: 'Loading older messages' })}
                      onDiagnose={() => setReportContext({ surface: 'Loading older messages', diagnose: true })}
                    />
                  )}
              </div>
            )}
            {hasMore && !olderError && <div ref={sentinelRef} data-history-sentinel className="h-px" aria-hidden="true" />}
            <PreviewTimeline state={session} sessionId={key} provider={provider} folding={folding} />
          </div>
        )}
      </div>
      <BugReportPopup open={!!reportContext} onClose={() => setReportContext(null)} context={reportContext ?? undefined} />
    </div>
  );
}
