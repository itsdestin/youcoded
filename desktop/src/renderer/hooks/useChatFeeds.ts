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
    // Specialists 1c: the host's delegation feed — a hire's ledger record
    // changed (status/steps/stale/model/notes). Lands on the launching Task
    // card. MUST mirror useBuddyFeed.ts. Task 10: typed bridge — `on.specialistEvent`
    // RETURNS the unsubscribe function directly (it does not hand back a raw
    // listener for `.off()`, unlike most of this file's other `on.X` calls);
    // there is also no separate 'note' event kind any more — a note is a
    // field on the run record, so the SAME 'run' event carries it and
    // SPECIALIST_RUN_CHANGED's reducer case derives the Activity-trail row.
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
        // T2 re-review (4): a desktop window must not say "Answered on the computer" — the
        // note would name the wrong device — but ignoring the resolution left live buttons
        // whenever a phone's answer broadcast was lost. Clear the card quietly instead.
        if (a.type === 'PERMISSION_RESOLVED_ELSEWHERE' && !isRemoteMode()) a.silent = true;
      });
      // First hook event for a session = Claude is initialized
      if (event.sessionId && !registry.get().started.has(event.sessionId)) {
        registry.dispatch({ type: 'started', ids: [event.sessionId] });
        // Broadcast so other devices transition out of Initializing too
        window.claude?.remote?.broadcastAction({ type: '_SESSION_INITIALIZED', sessionId: event.sessionId });
      }
    });

    // Batch transcript dispatches into animation frames — multiple fs.watch events
    // within a single frame become one React render instead of N separate renders.
    // The batcher lives in state/transcript-batch.ts (with its hidden-window
    // timer fallback) so the remote snapshot exporter and the chat:hydrate
    // handler can flush it on demand — see that module's WHY.
    // dispatchMany, not dispatch: the frame's actions notify subscribers once (A4).
    const transcriptBatcher = installTranscriptBatcher(chatStore.dispatchMany);

    // WHY one translator + one route: this window, the buddy feed and the history pages
    // all turn a transcript event into reducer actions through `eventToAction`, and this
    // window sends every resulting action through the frame batcher, in arrival order
    // (`routeTranscriptEvent`, state/transcript-batch.ts). Four types used to skip the
    // batcher and could land AHEAD of earlier same-frame actions (a /clear drawn above
    // the message sent just before it); R4-3 removed that. Only what is genuinely this
    // window's stays here: the first-page nudge and the two facts only it can read.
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

    // One-core R5-4a: the shared lines and live facts from the computer's record: the queue of waiting messages, the model label, the
    // model-switch and "Conversation cleared" dividers, the compaction spinner and prompt cards. Every screen draws them from here and none
    // infers them (a host with no record, such as an older computer, keeps inferring: capabilities.sessionRecord; the Android app runs the shared backend and has one).
    const liveOff = attachSessionLiveFeed({
      batcher: transcriptBatcher,
      contextTokens: (sid) => statusDataRef.current.sessionStatsMap[sid]?.contextUsedTokens ?? null,
      isNative: (sid) => registry.find(sid)?.provider === 'native',
      setChipModel: (sid, alias) => registry.dispatch({ type: 'model', id: sid, model: alias as ModelAlias }),
      setSessionModel: (sid, model) => registry.dispatch({ type: 'patch', id: sid, patch: { model } }),
    });

    // The list of permission asks still open in a session, sent at the end of every fill (`session.open`, one-core R5-2): every awaiting
    // card not named was answered while this screen could not see it, and goes back to "answered elsewhere" with a neutral note, never
    // a failure. (A Claude Code session's asks come from the computer's record, so this now also covers a torn-off window.)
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

  // The host pushes a native session's permission mode whenever it is seeded
  // or changed — from this window, another window or a phone. ALWAYS applied
  // (no has() guard): it is the authoritative value, and it is what corrects a
  // chip that read the 'ask' fallback before the session had its real mode.
  useEffect(() => {
    const off = window.claude.native?.onPermissionMode?.((e) => {
      if (!e?.sessionId || !NATIVE_MODES.includes(e.mode as NativePermissionMode)) return;
      registry.dispatch({ type: 'nativeMode', id: e.sessionId, mode: e.mode as NativePermissionMode });
    });
    return off;
  }, []);

  // Native local-model residency → per-session ModelLoadingBar (2026-07-14).
  // Main joins per-model engine state with session→model and pushes each native
  // session its bound model's state (loaded/loading/sleeping/unloaded).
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

  // What this session was given — pushed once as the session opens, and again on
  // resume. Drives the line above the conversation and the panel behind it
  // (contract R23: EVERY chat carries the line, including one where everything
  // fit). A remote client that connects later gets the same record inside
  // chat:hydrate, so there is no replay buffer to keep in step.
  useEffect(() => {
    const off = window.claude.native?.onSessionContext?.((e: any) => {
      if (!e?.sessionId) return;
      dispatch({ type: 'SESSION_CONTEXT', sessionId: e.sessionId, context: e.context ?? null });
    });
    return () => { off?.(); };
  }, []);
}
