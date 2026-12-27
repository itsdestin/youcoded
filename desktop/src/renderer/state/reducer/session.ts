import { markUnfinished } from '../unfinished-reply';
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

    // Dev workbench seeding only (workbench/seed-chat.ts); real screens fill through `session:open`.
    case 'CHAT_STATE_SEEDED': {
      if (action.sessions.sessions.length === 0) return state;
      const copies = deserializeChatState(action.sessions);
      for (const [id, copy] of copies) next.set(id, copy);
      return next;
    }

    // A fresh page is about to replace this session: start over. Rows this screen queued survive.
    case 'SESSION_FILL_RESET': {
      const prev = next.get(action.sessionId);
      // Also kept: unechoed sends (the echo confirms them, not a second copy) and the failure card,
      // which no page brings back.
      const pending = prev ? prev.timeline.filter((e) => (e.kind === 'user' && e.pending) || e.kind === 'control-failure') : [];
      const shownBeforeReset = pending.some((e) => e.kind === 'user') ? (prev!.shownBeforeReset ?? prev!.seenUuids) : undefined;
      next.set(action.sessionId, { ...createSessionChatState(), ...(prev ? { queuedMessages: prev.queuedMessages, timeline: pending, shownBeforeReset, sendsInFlight: prev.sendsInFlight } : {}) });
      return next;
    }

    // Only ever turns thinking ON: ending a turn is the transcript's job.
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
      // A tab that takes the place of a watched one may have read its own history first, and that one is this device's own:
      // it holds what the watched view never got, like the divider saying the chat moved here.
      if (action.keep && next.get(action.to)?.timeline.length) return state;
      if (!action.keep) next.delete(action.from);
      next.set(action.to, moving);
      return next;
    }

    // Exit mid-work or nonzero shows 'session-died'; a clean idle exit shows nothing.
    case 'SESSION_PROCESS_EXITED': {
      const exited = next.get(action.sessionId);
      if (!exited) return state;
      // Nothing is running any more, whatever the computer's last list said.
      const workflowRuns = endUnloadedWorkflows(exited);
      const session = exited.runningWork || workflowRuns !== exited.workflowRuns ? { ...exited, runningWork: undefined, workflowRuns } : exited;
      const hadInFlight = session.isThinking || session.activeTurnToolIds.size > 0;
      // Background helpers and commands die with the process and no notice will say so.
      const toolCalls = stopRunningBackground(session.toolCalls, () => true);
      const backgroundCommands = stopRunningCommands(session.backgroundCommands, () => true);
      // WHY: ended on purpose with its tab kept (a chat that needs an update): the turn reads as stopped, not as a crash
      if (action.onPurpose && hadInFlight) {
        next.set(action.sessionId, { ...session, toolCalls, backgroundCommands, ...endTurn({ ...session, toolCalls }, 'Turn interrupted') });
        return next;
      }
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
        // Override endTurn's 'ok'.
        attentionState: 'session-died',
      });
      return next;
    }

    // History only: a saved reply that never finished.
    case 'NATIVE_REPLY_UNFINISHED': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      next.set(action.sessionId, markUnfinished(session, action.kind));
      return next;
    }

    // Provider/stream failure: override endTurn()'s reset AFTER the spread.
    case 'NATIVE_SESSION_ERROR': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      // A failed turn still spent tokens and gets no turn-complete: totals only.
      const totals = action.usage && action.uuid && !session.seenUuids.has(action.uuid)
        ? addTurnUsage(session.totals, action.usage)
        : session.totals;
      // Words already on screen were cut off: the mark stays once a later send takes the error card away.
      let marked: typeof session.assistantTurns | undefined;
      const cutId = session.currentTurnId;
      const cut = cutId ? session.assistantTurns.get(cutId) : undefined;
      if (cutId && cut?.segments.length && !cut.stopReason) {
        marked = new Map(session.assistantTurns).set(cutId, { ...cut, stopReason: 'interrupted' });
      }
      next.set(action.sessionId, {
        ...session,
        totals,
        seenUuids: totals === session.totals || !action.uuid
          ? session.seenUuids
          : markSeen(session, action.uuid),
        ...endTurn(session, action.message, marked, action.timestamp),
        attentionState: 'error',
        errorMessage: action.message,
        errorCode: action.errorCode ?? null,
        errorKind: action.errorKind ?? null,
        errorFrom: action.errorFrom,
      });
      return next;
    }

    // Session-level, so it survives resume.
    case 'SESSION_CONTEXT': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      const ctx = action.context ?? null;
      if (JSON.stringify(session.sessionContext) === JSON.stringify(ctx)) return state;
      next.set(action.sessionId, { ...session, sessionContext: ctx });
      return next;
    }

    // Model residency only; turn and attention state are untouched.
    case 'NATIVE_MODEL_STATE_CHANGED': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      const loadedBytes = action.loadedBytes ?? null;
      const loadExpectedMs = action.loadExpectedMs ?? null;
      const unloadReason = action.unloadReason ?? null;
      // Latches per model once 'loaded', so a fresh load shows the loading bar, not Reload.
      const sameModel = session.modelInfo?.modelId === action.modelId;
      const everResident = (sameModel && session.modelEverResident) || action.state === 'loaded';
      // Load-progress bytes climb while state stays 'loading', so they count as a change.
      if (session.modelState === action.state
          && session.modelInfo?.modelId === action.modelId
          && session.modelLoadedBytes === loadedBytes
          && session.modelLoadExpectedMs === loadExpectedMs
          && (session.modelUnloadReason ?? null) === unloadReason
          && session.modelEverResident === everResident) return state;
      next.set(action.sessionId, {
        ...session,
        modelState: action.state,
        modelInfo: { modelId: action.modelId, sizeBytes: action.sizeBytes },
        modelLoadedBytes: loadedBytes,
        modelLoadExpectedMs: loadExpectedMs,
        modelUnloadReason: unloadReason,
        modelEverResident: everResident,
      });
      return next;
    }

    // Another device took over: see below.
    case 'SESSION_MOVED': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      // Only ends the turn: the holder destroys the session right after, so a marker would be wiped.
      // App's MovedGate is the visible surface.
      next.set(action.sessionId, { ...session, ...endTurn(session) });
      return next;
    }

    // Gated by the dispatcher (only when the state differs).
    case 'ATTENTION_STATE_CHANGED': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      if (session.attentionState === action.state) return state;
      // onlyFrom: the computer clears only ITS "stuck", never died or error.
      if (action.onlyFrom !== undefined && session.attentionState !== action.onlyFrom) return state;
      next.set(action.sessionId, { ...session, attentionState: action.state });
      return next;
    }

    default:
      return undefined;
  }
}
