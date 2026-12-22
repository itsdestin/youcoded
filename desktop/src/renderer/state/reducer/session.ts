import { ChatAction, ChatState, createSessionChatState, deserializeChatState } from '../chat-types';
import { addTurnUsage } from '../session-totals';
import { stopRunningBackground, stopRunningCommands } from '../cc-background';
import { endUnloadedWorkflows } from '../workflow-progress-fact';
import { markSeen, endTurn } from './shared';

// Reducer cases for the chat itself: created, removed, moved, refilled, and what the host says about it.

export function sessionCases(state: ChatState, action: ChatAction, next: ChatState): ChatState | undefined {
  switch (action.type) {
    case 'RESET': {
      return new Map();
    }

    // WHY (one-core R5-2): a screen is filled by `session:open` (main/session-open.ts), not by a copy of another window's chat
    // state, so the old HYDRATE_CHAT_STATE (the phone's snapshot apply, with its degraded/kept/carry-unsent rules) is gone. What is
    // left is the dev workbench's seeding: it builds timelines by replaying fixtures through this reducer and hands the result in
    // whole (workbench/seed-chat.ts). Nothing on a real screen dispatches it.
    case 'CHAT_STATE_SEEDED': {
      if (action.sessions.sessions.length === 0) return state;
      const copies = deserializeChatState(action.sessions);
      for (const [id, copy] of copies) next.set(id, copy);
      return next;
    }

    // A fresh page is about to be applied to a session this screen already shows (a reconnect that found the record changed or
    // the gap too old, a Refresh, or the first open): start the session over so the answer is the only source. What is
    // renderer-local survives: rows this screen queued (a native queued send waits for the host to drain it).
    case 'SESSION_FILL_RESET': {
      const prev = next.get(action.sessionId);
      // Also kept: this screen's own sends the transcript has not echoed yet (pending bubbles). The echo, when the fill's recent past or a
      // later live event carries it, confirms the oldest matching pending (TRANSCRIPT_USER_MESSAGE) instead of appending a second copy.
      // WHY the failure card too (waiting-notice T4): it is not in the page the fill brings, so a refresh would silently remove a
      // "Couldn't compact" the person has not acted on yet.
      const pending = prev ? prev.timeline.filter((e) => (e.kind === 'user' && e.pending) || e.kind === 'control-failure') : [];
      next.set(action.sessionId, { ...createSessionChatState(), ...(prev ? { queuedMessages: prev.queuedMessages, timeline: pending } : {}) });
      return next;
    }

    // The record says a turn is in flight and this screen's copy, filled from a page, does not show it (a page read from disk cannot
    // say; a Claude Code turn that was mid-answer when this screen opened). Only ever turns the thinking indicator ON: ending a
    // turn is the transcript's job (turn-complete / the idle marker), never a fill's.
    case 'SESSION_WORKING_SYNCED': {
      const session = next.get(action.sessionId);
      if (!session || !action.working || session.isThinking) return state;
      next.set(action.sessionId, { ...session, isThinking: true });
      return next;
    }

    case 'SESSION_INIT': {
      if (!next.has(action.sessionId)) {
        next.set(action.sessionId, createSessionChatState());
      }
      return next;
    }

    case 'SESSION_REMOVE': {
      next.delete(action.sessionId);
      return next;
    }

    case 'SESSION_STATE_MOVE': {
      const moving = next.get(action.from);
      if (!moving) return state;
      next.delete(action.from);
      next.set(action.to, moving);
      return next;
    }

    // Process exited — if the session was still working (in-flight tools OR
    // isThinking) OR exited nonzero, surface this as 'session-died'. Clean
    // exits during idle are no-ops (we don't want a banner when the user
    // intentionally closes a quiet session).
    case 'SESSION_PROCESS_EXITED': {
      const exited = next.get(action.sessionId);
      if (!exited) return state;
      // Nothing is running any more, whatever the computer's last list said.
      const workflowRuns = endUnloadedWorkflows(exited);
      const session = exited.runningWork || workflowRuns !== exited.workflowRuns ? { ...exited, runningWork: undefined, workflowRuns } : exited;
      const hadInFlight = session.isThinking || session.activeTurnToolIds.size > 0;
      // Claude Code's background helpers and commands die with its process,
      // and no notice will ever say so — without this their cards spin forever.
      const toolCalls = stopRunningBackground(session.toolCalls, () => true);
      // The background-command list ends with the process too (a persistent Monitor included).
      const backgroundCommands = stopRunningCommands(session.backgroundCommands, () => true);
      if (action.exitCode === 0 && !hadInFlight) {
        if (session === exited && toolCalls === session.toolCalls && backgroundCommands === session.backgroundCommands) return state;
        next.set(action.sessionId, { ...session, toolCalls, backgroundCommands });
        return next;
      }
      next.set(action.sessionId, {
        ...session,
        toolCalls,
        backgroundCommands,
        ...endTurn({ ...session, toolCalls }),
        // Override endTurn's 'ok' reset — this is the state we want to surface.
        attentionState: 'session-died',
      });
      return next;
    }

    // Native runtime: a provider/stream failure ended the turn. endTurn()
    // resets attentionState to 'ok' and clears errorMessage; we override with
    // 'error' + the message AFTER the spread — same spread-then-override
    // pattern SESSION_PROCESS_EXITED uses for 'session-died'.
    case 'NATIVE_SESSION_ERROR': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      // Same reasoning as TRANSCRIPT_INTERRUPT's: a turn that died on a provider
      // error still spent whatever its completed steps spent, and turn-complete —
      // the only event that used to carry usage — never fires for it. Totals
      // only; never stamped on the turn (see that case for why).
      const totals = action.usage && action.uuid && !session.seenUuids.has(action.uuid)
        ? addTurnUsage(session.totals, action.usage)
        : session.totals;
      next.set(action.sessionId, {
        ...session,
        totals,
        seenUuids: totals === session.totals || !action.uuid
          ? session.seenUuids
          : markSeen(session, action.uuid),
        ...endTurn(session, action.message, undefined, action.timestamp),
        attentionState: 'error',
        errorMessage: action.message,
        errorCode: action.errorCode ?? null,
        errorKind: action.errorKind ?? null,
      });
      return next;
    }

    // Step 3 (2026-08-17, broadened): the session's STARTING context — the full
    // accounting the session-start panel renders (system prompt, project
    // instructions as-truncated, skills, tools, dropped MCP servers). Session
    // level (not a timeline entry) so it survives resume. No-op when unchanged.
    case 'SESSION_CONTEXT': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      const ctx = action.context ?? null;
      if (JSON.stringify(session.sessionContext) === JSON.stringify(ctx)) return state;
      next.set(action.sessionId, { ...session, sessionContext: ctx });
      return next;
    }

    // Native model residency changed (loaded/loading/sleeping/unloaded). Purely
    // informational — does NOT touch the turn/attention machinery. Drives the
    // ModelLoadingBar (unloaded → reload; loading → loading indicator).
    case 'NATIVE_MODEL_STATE_CHANGED': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      const loadedBytes = action.loadedBytes ?? null;
      const loadExpectedMs = action.loadExpectedMs ?? null;
      // Latches true the first time the model reaches 'loaded'. The Reload prompt
      // keys on this so a fresh session's initial 'unloaded'/'loading' (before its
      // eager load completes) shows the loading bar, not a spurious Reload button.
      // Per MODEL: after a switch, the old model having loaded says nothing about
      // the new one — carrying it over offered "Reload" for a model never loaded.
      const sameModel = session.modelInfo?.modelId === action.modelId;
      const everResident = (sameModel && session.modelEverResident) || action.state === 'loaded';
      // No-op unless state, model, load-progress bytes, OR the ever-resident latch
      // changed (bytes climb while state stays 'loading', and must re-render).
      if (session.modelState === action.state
          && session.modelInfo?.modelId === action.modelId
          && session.modelLoadedBytes === loadedBytes
          && session.modelLoadExpectedMs === loadExpectedMs
          && session.modelEverResident === everResident) return state;
      next.set(action.sessionId, {
        ...session,
        modelState: action.state,
        modelInfo: { modelId: action.modelId, sizeBytes: action.sizeBytes },
        modelLoadedBytes: loadedBytes,
        modelLoadExpectedMs: loadExpectedMs,
        modelEverResident: everResident,
      });
      return next;
    }

    // Plan 2b: another device took over this session's lease. See the inline
    // comment below — as of the "Moved Gate" follow-up this only ends the turn
    // cleanly; the user-facing surface moved to App.tsx's MovedGate.
    case 'SESSION_MOVED': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      // Plan 2b "Moved Gate" (2026-07-14): SESSION_MOVED now ONLY ends the
      // in-flight turn cleanly (endTurn — attention resets to 'ok', NOT a
      // terminal error). It NO LONGER appends a timeline marker: the holder side
      // destroys the session immediately after (SESSION_REMOVE wipes the whole
      // chat state, so any appended marker was deleted back-to-back and never
      // rendered). The user-facing "this session was taken over on <device>"
      // surface is now App.tsx's MovedGate (a full-page gate over the session),
      // driven off the enriched session:moved push — not this reducer.
      next.set(action.sessionId, { ...session, ...endTurn(session) });
      return next;
    }

    // Pure state write from the classifier driver hook. Gated by the hook
    // itself (only dispatches when mapped state differs), so no guard needed.
    case 'ATTENTION_STATE_CHANGED': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      if (session.attentionState === action.state) return state;
      // WHY onlyFrom (R5-4b): the computer says "no longer stuck" about ITS own reading; it must not wipe a state another writer set (died, error).
      if (action.onlyFrom !== undefined && session.attentionState !== action.onlyFrom) return state;
      next.set(action.sessionId, { ...session, attentionState: action.state });
      return next;
    }

    default:
      return undefined;
  }
}
