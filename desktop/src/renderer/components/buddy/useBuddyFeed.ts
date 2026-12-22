import { useEffect } from 'react';
import { useChatDispatch, useChatStore } from '../../state/chat-context';
import { applyHookEvent } from '../../state/hook-dispatcher';
import { createFirstPageLoader } from '../../state/first-page-loader';
import { attachTranscriptFeed, attachSessionLiveFeed } from '../../state/screen-feed';
import { installTranscriptBatcher, flushTranscriptActions } from '../../state/transcript-batch';

/**
 * Feeds the buddy window's own chat store for the ONE conversation it shows (the wiring App
 * does for the main window). Drawing lives in ChatView.
 */
export function useBuddyFeed(sessionId: string | null): void {
  const dispatch = useChatDispatch();
  const store = useChatStore();

  useEffect(() => {
    if (!sessionId) return;

    // The reducer drops everything for a session with no SESSION_INIT, and the buddy has no other
    // source of it. Idempotent.
    dispatch({ type: 'SESSION_INIT', sessionId });

    // The same batcher as the main window: a second copy of the ordering rule would rot.
    const batcher = installTranscriptBatcher(store.dispatchMany);
    let cancelled = false;

    // Fill with the same `session:open` as the main window, not a disk page: asks, compaction,
    // cards and the queue exist only in the computer's memory.
    const loader = createFirstPageLoader({
      open: async (req) => window.claude.session.open(req),
      requestPage: async (req) => window.claude?.detach?.requestTranscriptPage?.(req),
      dispatch: (action) => { if (!cancelled) dispatch(action); },
      flush: () => batcher.flush(),
      play: (pushes) => { if (!cancelled) window.claude?.session?.play?.(pushes); },
    });

    // The main window's feed, skipping nothing. Differences: `only` this conversation; no
    // statusline fallback (the buddy has none); compaction state from this feed's ref.
    const unsubTranscript = attachTranscriptFeed({
      batcher,
      only: sessionId,
      compactionPending: () => !!store.getSession(sessionId).compactionPending,
      fallbackContextTokens: () => null,
      onLiveActivity: (sid) => loader.noteLiveActivity(sid),
    });

    // Same live feed, minus main-window-only pieces.
    const unsubLive = attachSessionLiveFeed({
      only: sessionId,
      batcher,
      contextTokens: () => null,
      isNative: () => false,
      setChipModel: () => {},
      setSessionModel: () => {},
    });
    // A card not named here was answered while this feed could not see it.
    const unsubReplayComplete = (window.claude.on as any).hookReplayComplete?.((p: { sessionId: string; pendingRequestIds: string[] }) => {
      if (p?.sessionId !== sessionId) return;
      dispatch({ type: 'PERMISSION_REPLAY_COMPLETE', sessionId, pendingRequestIds: Array.isArray(p.pendingRequestIds) ? p.pendingRequestIds : [] });
    });

    // Fill AFTER every listener is wired, so no live event races past. Older pages load on scroll.
    void loader.load(sessionId);
    // The computer dropped this window's fill: fill again.
    const unsubRefill = window.claude?.session?.onRefill?.((sid: string) => { if (sid === sessionId) void loader.refill(sessionId, { fresh: true }); });

    return () => {
      cancelled = true;
      batcher.dispose();
      unsubTranscript();
      unsubLive();
      if (typeof unsubReplayComplete === 'function') unsubReplayComplete();
      if (typeof unsubRefill === 'function') unsubRefill();
      // A fill in flight is for a gone feed.
      loader.retainOnly(new Set());
    };
  }, [sessionId, dispatch, store]);

  // Permission hooks, via the shared hook-dispatcher (which flushes the batch first).
  useEffect(() => {
    if (!sessionId) return;

    const unsubHook = window.claude.on.hookEvent((event: any) => {
      if (event?.sessionId !== sessionId) return;
      applyHookEvent(event, dispatch);
    });
    // MUST mirror App.tsx.
    const unsubSpecialist = window.claude.on.specialistEvent((event) => {
      if (event.sessionId !== sessionId) return;
      if (event.kind === 'run') {
        dispatch({ type: 'SPECIALIST_RUN_CHANGED', sessionId, run: event.run });
      }
    });

    // MUST mirror App.tsx, including the flush.
    const unsubShell = window.claude.on.shellEvent((event) => {
      if (event.sessionId !== sessionId) return;
      flushTranscriptActions();
      dispatch({ type: 'SHELL_RUN_CHANGED', sessionId, run: event.run });
    });

    return () => {
      window.claude.off('hook:event', unsubHook);
      // unsubSpecialist IS the unsubscribe function.
      unsubSpecialist();
      unsubShell();
    };
  }, [sessionId, dispatch]);
}
