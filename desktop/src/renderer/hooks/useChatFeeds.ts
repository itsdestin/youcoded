// Everything the computer streams into a conversation: hook events, transcript events (batched per frame), live facts,
// helper, shell and Antigravity updates. Registered once per window.
import { useEffect } from 'react';
import { type ModelAlias } from '../components/StatusBar';
import { useChatDispatch, useChatStore } from '../state/chat-context';
import { installTranscriptBatcher, flushTranscriptActions } from '../state/transcript-batch';
import { attachTranscriptFeed, attachSessionLiveFeed } from '../state/screen-feed';
import { applyHookEvent } from '../state/hook-dispatcher';
import { type FirstPageLoader } from '../state/first-page-loader';
import { isRemoteMode } from '../platform';
import { getWatchState } from '../state/watch-state';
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
    // Helper record changes. MUST mirror useBuddyFeed.ts. Returns its own unsubscribe.
    const specialistHandler = window.claude.on.specialistEvent((event) => {
      if (event.kind === 'run') {
        dispatch({ type: 'SPECIALIST_RUN_CHANGED', sessionId: event.sessionId, run: event.run });
      }
    });

    // Background command records. MUST mirror useBuddyFeed.ts.
    const shellHandler = window.claude.on.shellEvent((event) => {
      flushTranscriptActions();
      dispatch({ type: 'SHELL_RUN_CHANGED', sessionId: event.sessionId, run: event.run });
    });

    // Antigravity side updates. Flush first: they dispatch at once, their transcript lines may not have.
    const agySideOff = window.claude.on.agySideUpdate?.((event) => {
      flushTranscriptActions();
      handleAgySideUpdate(event, dispatch);
    });

    const hookHandler = window.claude.on.hookEvent((event) => {
      applyHookEvent(event, dispatch, (a) => {
        // A desktop must clear the card silently (a phone's answer can get lost), never say "Answered on the computer".
        if (a.type === 'PERMISSION_RESOLVED_ELSEWHERE' && !isRemoteMode()) a.silent = true;
        // Destin, watching deck W-12: the "Allowed from Phone" line is for the device that RUNS the chat; a window that only watches it never shows it.
        if (a.type === 'PERMISSION_RESOLVED_ELSEWHERE' && getWatchState(a.sessionId)) delete a.answeredFrom;
      });
      // First hook event = Claude is initialized.
      if (event.sessionId && !registry.get().started.has(event.sessionId)) {
        registry.dispatch({ type: 'started', ids: [event.sessionId] });
        // So other devices leave Initializing too.
        window.claude?.remote?.broadcastAction({ type: '_SESSION_INITIALIZED', sessionId: event.sessionId });
      }
    });

    // Events within a frame become one render (state/transcript-batch.ts).
    const transcriptBatcher = installTranscriptBatcher(chatStore.dispatchMany);

    // Everything goes through the batcher in arrival order, or a later action (/clear) draws above an earlier one.
    const transcriptRouteDeps = {
      batcher: transcriptBatcher,
      // Did THIS window run /compact?
      compactionPending: (sid: string) => !!chatStore.getState().get(sid)?.compactionPending,
      // The marker's "after" figure when the event has none.
      fallbackContextTokens: (sid: string) => statusDataRef.current.sessionStatsMap[sid]?.contextUsedTokens ?? null,
    };
    // Shared with the buddy (state/screen-feed.ts).
    const transcriptOff = attachTranscriptFeed({
      ...transcriptRouteDeps,
      onLiveActivity: (sid) => firstPages.noteLiveActivity(sid),
    });

    // The computer's shared lines (queue, model label, dividers, compacting, prompt cards). Only a computer without
    // capabilities.sessionRecord still infers them.
    const liveOff = attachSessionLiveFeed({
      batcher: transcriptBatcher,
      contextTokens: (sid) => statusDataRef.current.sessionStatsMap[sid]?.contextUsedTokens ?? null,
      isNative: (sid) => registry.find(sid)?.provider === 'native',
      setChipModel: (sid, alias) => registry.dispatch({ type: 'model', id: sid, model: alias as ModelAlias }),
      setSessionModel: (sid, model) => registry.dispatch({ type: 'patch', id: sid, patch: { model } }),
    });

    // After each fill: a waiting card it does not name was answered elsewhere, never failed.
    const hookReplayCompleteOff = (window.claude.on as any).hookReplayComplete?.((p: { sessionId: string; pendingRequestIds: string[] }) => {
      if (!p?.sessionId) return;
      dispatch({ type: 'PERMISSION_REPLAY_COMPLETE', sessionId: p.sessionId, pendingRequestIds: Array.isArray(p.pendingRequestIds) ? p.pendingRequestIds : [] });
    });
    // Dev workbench only (workbench/seed-chat.ts).
    const seedChatOff = (window.claude.on as any).seedChat?.((payload: any) => { dispatch({ type: 'CHAT_STATE_SEEDED', sessions: payload }); });

    return () => {
      transcriptBatcher.dispose();
      window.claude.off('hook:event', hookHandler);
      specialistHandler();
      shellHandler();
      agySideOff?.();
      transcriptOff();
      liveOff();
      if (typeof seedChatOff === 'function') seedChatOff();
      if (typeof hookReplayCompleteOff === 'function') hookReplayCompleteOff();
    };
  }, [dispatch]);

  // A native chat's permission mode; always applied, correcting the "ask" fallback.
  useEffect(() => {
    const off = window.claude.native?.onPermissionMode?.((e) => {
      if (!e?.sessionId || !NATIVE_MODES.includes(e.mode as NativePermissionMode)) return;
      registry.dispatch({ type: 'nativeMode', id: e.sessionId, mode: e.mode as NativePermissionMode });
    });
    return off;
  }, []);

  // Local model loading state, for the loading bar.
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

  // What the chat was given, pushed on open or resume.
  useEffect(() => {
    const off = window.claude.native?.onSessionContext?.((e: any) => {
      if (!e?.sessionId) return;
      dispatch({ type: 'SESSION_CONTEXT', sessionId: e.sessionId, context: e.context ?? null });
    });
    return () => { off?.(); };
  }, []);
}
