// Everything the computer streams into a conversation: hook events, transcript events (batched into frames), the
// record's live facts, and helper, shell and Antigravity updates. Registered once, for the life of the window.
import { useEffect } from 'react';
import { type ModelAlias } from '../components/StatusBar';
import { useChatDispatch, useChatStore } from '../state/chat-context';
import { installTranscriptBatcher, flushTranscriptActions } from '../state/transcript-batch';
import { attachTranscriptFeed, attachSessionLiveFeed } from '../state/screen-feed';
import { applyHookEvent } from '../state/hook-dispatcher';
import { type FirstPageLoader } from '../state/first-page-loader';
import { isRemoteMode } from '../platform';
import { handleAgySideUpdate } from '../state/agy-side-feed';
import type { SessionRegistry } from './useSessionRegistry';
import { NATIVE_MODES } from '../state/session-registry';
import type { NativePermissionMode } from '../../shared/permission-types';

export function useChatFeeds({ registry, firstPages, statusDataRef }: {
  registry: SessionRegistry;
  firstPages: FirstPageLoader;
  statusDataRef: { current: { sessionStatsMap: Record<string, { contextUsedTokens?: number | null }> } };
}) {
  const dispatch = useChatDispatch();
  const chatStore = useChatStore();
  useEffect(() => {
    // A helper's record changed (status, steps, notes), shown on the card that launched it. MUST mirror useBuddyFeed.ts. Unlike
    // most `on.X` calls here, this one returns its own unsubscribe.
    const specialistHandler = window.claude.on.specialistEvent((event) => {
      if (event.kind === 'run') {
        dispatch({ type: 'SPECIALIST_RUN_CHANGED', sessionId: event.sessionId, run: event.run });
      }
    });

    // G-1: a background command's run record changed — lands on its Bash card.
    // MUST mirror useBuddyFeed.ts. WHY the flush: same drop class as the hook
    // handler below — this dispatches immediately, its card's own tool-use may not.
    const shellHandler = window.claude.on.shellEvent((event) => {
      flushTranscriptActions();
      dispatch({ type: 'SHELL_RUN_CHANGED', sessionId: event.sessionId, run: event.run });
    });

    // Antigravity side updates (usage, commands, mode, plan, context-restored). WHY flush first: a note dispatches immediately, its transcript lines may not have.
    const agySideOff = window.claude.on.agySideUpdate?.((event) => {
      flushTranscriptActions();
      handleAgySideUpdate(event, dispatch);
    });

    const hookHandler = window.claude.on.hookEvent((event) => {
      applyHookEvent(event, dispatch, (a) => {
        // A desktop window must not say "Answered on the computer", but must still clear the card: a phone's answer can get lost.
        if (a.type === 'PERMISSION_RESOLVED_ELSEWHERE' && !isRemoteMode()) a.silent = true;
      });
      // First hook event for a session = Claude is initialized
      if (event.sessionId && !registry.get().started.has(event.sessionId)) {
        registry.dispatch({ type: 'started', ids: [event.sessionId] });
        // Broadcast so other devices transition out of Initializing too
        window.claude?.remote?.broadcastAction({ type: '_SESSION_INITIALIZED', sessionId: event.sessionId });
      }
    });

    // Transcript events arriving within one frame become one render (state/transcript-batch.ts). dispatchMany notifies once.
    const transcriptBatcher = installTranscriptBatcher(chatStore.dispatchMany);

    // WHY one translator and one route: every transcript action goes through the frame batcher in arrival order, or a later one
    // (a /clear) could draw above an earlier one. Only what is this window's own stays here.
    const transcriptRouteDeps = {
      batcher: transcriptBatcher,
      // Did THIS window just run /compact? (A native automatic compaction needs no flag.)
      compactionPending: (sid: string) => !!chatStore.getState().get(sid)?.compactionPending,
      // Claude Code's statusline reading: the marker's "after" figure when the event has none.
      fallbackContextTokens: (sid: string) => statusDataRef.current.sessionStatsMap[sid]?.contextUsedTokens ?? null,
    };
    // The listener itself is shared with the buddy (state/screen-feed.ts); `onLiveActivity` is the main window's first-page nudge.
    const transcriptOff = attachTranscriptFeed({
      ...transcriptRouteDeps,
      onLiveActivity: (sid) => firstPages.noteLiveActivity(sid),
    });

    // The computer's shared lines (waiting messages, model label, dividers, compacting, prompt cards). Screens draw them and
    // infer none; only an older computer with no record still infers (capabilities.sessionRecord).
    const liveOff = attachSessionLiveFeed({
      batcher: transcriptBatcher,
      contextTokens: (sid) => statusDataRef.current.sessionStatsMap[sid]?.contextUsedTokens ?? null,
      isNative: (sid) => registry.find(sid)?.provider === 'native',
      setChipModel: (sid, alias) => registry.dispatch({ type: 'model', id: sid, model: alias as ModelAlias }),
      setSessionModel: (sid, model) => registry.dispatch({ type: 'patch', id: sid, patch: { model } }),
    });

    // Sent after each fill: any card still waiting but not named was answered while this screen could not see it, and is marked
    // "answered elsewhere", never failed.
    const hookReplayCompleteOff = (window.claude.on as any).hookReplayComplete?.((p: { sessionId: string; pendingRequestIds: string[] }) => {
      if (!p?.sessionId) return;
      dispatch({ type: 'PERMISSION_REPLAY_COMPLETE', sessionId: p.sessionId, pendingRequestIds: Array.isArray(p.pendingRequestIds) ? p.pendingRequestIds : [] });
    });
    // The dev workbench only (workbench/seed-chat.ts): fixture timelines built through the real reducer, handed in whole. No real bridge
    // declares it.
    const seedChatOff = (window.claude.on as any).seedChat?.((payload: any) => { dispatch({ type: 'CHAT_STATE_SEEDED', sessions: payload }); });

    return () => {
      transcriptBatcher.dispose();
      window.claude.off('hook:event', hookHandler);
      // specialistEvent and shellEvent hand back their own unsubscribe, not a listener for off().
      specialistHandler();
      shellHandler();
      agySideOff?.();
      transcriptOff();
      liveOff();
      if (typeof seedChatOff === 'function') seedChatOff();
      if (typeof hookReplayCompleteOff === 'function') hookReplayCompleteOff();
    };
  }, [dispatch]);

  // A native chat's permission mode, from any screen. Always applied: it corrects the "ask" fallback.
  useEffect(() => {
    const off = window.claude.native?.onPermissionMode?.((e) => {
      if (!e?.sessionId || !NATIVE_MODES.includes(e.mode as NativePermissionMode)) return;
      registry.dispatch({ type: 'nativeMode', id: e.sessionId, mode: e.mode as NativePermissionMode });
    });
    return off;
  }, []);

  // Whether a native chat's local model is loading, loaded, asleep or unloaded, for its loading bar.
  useEffect(() => {
    const off = window.claude.native?.onModelState?.((s: any) => {
      if (!s?.sessionId || !s?.modelId || !s?.state) return;
      dispatch({
        type: 'NATIVE_MODEL_STATE_CHANGED',
        sessionId: s.sessionId,
        state: s.state,
        modelId: s.modelId,
        sizeBytes: typeof s.sizeBytes === 'number' ? s.sizeBytes : null,
        loadedBytes: typeof s.loadedBytes === 'number' ? s.loadedBytes : null,
        loadExpectedMs: typeof s.loadExpectedMs === 'number' ? s.loadExpectedMs : null,
      });
    });
    return () => { off?.(); };
  }, []);

  // What the chat was given, pushed as it opens or resumes: every chat shows the line, even when everything fit.
  useEffect(() => {
    const off = window.claude.native?.onSessionContext?.((e: any) => {
      if (!e?.sessionId) return;
      dispatch({ type: 'SESSION_CONTEXT', sessionId: e.sessionId, context: e.context ?? null });
    });
    return () => { off?.(); };
  }, []);
}
