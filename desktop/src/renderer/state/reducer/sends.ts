import { ChatAction, ChatState, SessionChatState } from '../chat-types';
import { appendSystemMarker } from '../timeline-boundaries';
import { localUserMessage } from '../local-user-message';
import { reconcileQueueBubbles, sendingBubblesFromStrip } from '../queue-bubbles';
import { reduceSendsStale } from '../stale-sends';
import { updatePendingSendEntry } from '../pending-send-entry';
import { nextMessageId } from './shared';

// Reducer cases for this screen's own messages: sent, queued, held, taken back.

/** Clears the spinner of a send that never reached the computer, only if nothing else is
 *  going on: a mid-turn message must not stop the running turn's spinner. */
function spinnerWithNoTurn(session: SessionChatState): Partial<SessionChatState> {
  const idle = !session.currentTurnId && session.activeTurnToolIds.size === 0 && !session.compactionPending;
  return idle && session.isThinking ? { isThinking: false } : {};
}

export function sendCases(state: ChatState, action: ChatAction, next: ChatState): ChatState | undefined {
  switch (action.type) {
    case 'UNSENT_RETAINED':
    case 'USER_PROMPT': {
      const session = next.get(action.sessionId);
      if (!session) return state;

      // Admitted sends and retained refusals share a bubble, not turn-start side effects.
      next.set(action.sessionId, localUserMessage(session, action, nextMessageId()));
      return next;
    }

    case 'SEND_STARTED': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      next.set(action.sessionId, { ...session, sendsInFlight: [...(session.sendsInFlight ?? []).slice(-4), { sendId: action.sendId, landed: [] }] });
      return next;
    }

    case 'SEND_TRANSPORT':
    case 'SEND_NOTE': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      const timeline = updatePendingSendEntry(session.timeline, action);
      if (!timeline) return state;
      // A definitely unreceived message starts no turn.
      next.set(action.sessionId, { ...session, timeline, ...(action.type === 'SEND_NOTE' && action.note === 'not-sent' ? spinnerWithNoTurn(session) : {}) });
      return next;
    }

    case 'SENDS_STALE': { // a sent bubble is never pinned at the bottom forever (stale-sends.ts)
      const session = next.get(action.sessionId), updated = session && reduceSendsStale(session, action.messageIds, action.now, spinnerWithNoTurn);
      return updated ? (next.set(action.sessionId, updated), next) : state;
    }

    case 'SEND_DISCARD': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      const idx = session.timeline.findIndex((e) => e.kind === 'user' && e.pending === true && e.sendId === action.sendId);
      if (idx < 0) return state;
      next.set(action.sessionId, { ...session, timeline: [...session.timeline.slice(0, idx), ...session.timeline.slice(idx + 1)], ...spinnerWithNoTurn(session) });
      return next;
    }

    // Same rows and order return the same state.
    case 'QUEUE_SYNCED': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      const cur = session.queuedMessages;
      const reconciled = reconcileQueueBubbles(session.timeline, action.queue, action.bound), movedToStrip = reconciled.movedToStrip;
      // A strip row Claude Code just took starts its turn now.
      const { timeline, added: startedTurn } = sendingBubblesFromStrip(reconciled.timeline, cur, action.queue, action.sending, action.bound, action.at, nextMessageId);
      // Equal text is not equal ownership; rows also carry epoch/pause/status.
      if (timeline === session.timeline && JSON.stringify(cur) === JSON.stringify(action.queue)) return state;
      next.set(action.sessionId, { ...session, timeline, queuedMessages: JSON.stringify(cur) === JSON.stringify(action.queue) ? cur : structuredClone(action.queue), ...(movedToStrip ? spinnerWithNoTurn(session) : {}), ...(startedTurn ? { isThinking: true } : {}) }); // a bubble moved to the strip started no turn; one taken from it did
      return next;
    }

    case 'MODEL_SWITCH_RETRACT': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      const timeline = session.timeline.filter((e) => !(e.kind === 'system-marker' && e.marker.id === action.markerId));
      let assistantTurns = session.assistantTurns;
      for (const [id, turn] of session.assistantTurns) {
        const segments = turn.segments.filter(segment => !(segment.type === 'system-marker' && segment.marker.id === action.markerId));
        if (segments.length === turn.segments.length) continue;
        if (assistantTurns === session.assistantTurns) assistantTurns = new Map(assistantTurns);
        assistantTurns.set(id, { ...turn, segments });
      }
      if (timeline.length === session.timeline.length && assistantTurns === session.assistantTurns) return state;
      next.set(action.sessionId, { ...session, timeline, assistantTurns });
      return next;
    }

    // Why it waits for a later turn: see SessionChatState.modelAnnounced.
    case 'MODEL_ANNOUNCED': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      if (session.modelAnnounced?.model === action.model) return state;
      next.set(action.sessionId, { ...session, modelAnnounced: { model: action.model, turnId: session.currentTurnId } });
      return next;
    }

    case 'AGY_NOTE': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      // Only below the last "Conversation cleared" line: a plan written after a Clear is a new
      // note, and its id carries the time to keep the two apart.
      const cleared = session.timeline.reduce((last, e, i) => (e.kind === 'system-marker' && e.marker.id.startsWith('clear-') ? i : last), -1);
      const isNote = (id: string) => id === action.markerId || id.startsWith(`${action.markerId}@`);
      const at = session.timeline.findIndex((e, i) => i > cleared && e.kind === 'system-marker' && isNote(e.marker.id));
      const entry = at >= 0 ? session.timeline[at] : undefined;
      const id = entry?.kind === 'system-marker' ? entry.marker.id : cleared >= 0 ? `${action.markerId}@${action.timestamp}` : action.markerId;
      const marker = { id, timestamp: action.timestamp, label: action.label, variant: 'info' as const };
      if (at >= 0) {
        if ((session.timeline[at] as { marker: { label: string } }).marker.label === action.label) return state;
        const timeline = [...session.timeline];
        timeline[at] = { kind: 'system-marker', marker };
        next.set(action.sessionId, { ...session, timeline });
        return next;
      }
      next.set(action.sessionId, { ...session, ...appendSystemMarker(session, marker) });
      return next;
    }

    case 'QUEUED_MESSAGE_ADDED': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      if (session.queuedMessages.some((q) => q.queueId === action.queueId)) return state; // one row per send
      next.set(action.sessionId, { ...session, queuedMessages: [...session.queuedMessages,
        { queueId: action.queueId, content: action.content, timestamp: action.timestamp, status: 'waiting', ...(action.attachments?.length ? { attachments: action.attachments } : {}) }] });
      return next;
    }

    case 'QUEUED_MESSAGE_SETTLED': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      const idx = session.queuedMessages.findIndex((q) => q.queueId === action.queueId);
      if (idx === -1) return state; // the recorded line already took the row
      const without = { ...session, queuedMessages: [...session.queuedMessages.slice(0, idx), ...session.queuedMessages.slice(idx + 1)] };
      next.set(action.sessionId, localUserMessage(without, { type: 'USER_PROMPT', sessionId: action.sessionId, content: action.content, timestamp: action.timestamp, attachments: action.attachments, sendId: action.sendId }, nextMessageId()));
      return next;
    }

    case 'USER_LINE_RETRACTED': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      const idx = session.timeline.findIndex((e) => e.kind === 'user' && e.uuid === action.uuid);
      if (idx === -1) return state;
      next.set(action.sessionId, { ...session, timeline: [...session.timeline.slice(0, idx), ...session.timeline.slice(idx + 1)], ...spinnerWithNoTurn(session) });
      return next;
    }

    // Sent on both native:queue-remove outcomes (removed, or too late), so the strip row never
    // lingers. No-op for an unknown id.
    case 'QUEUED_MESSAGE_REMOVED': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      const idx = session.queuedMessages.findIndex((q) => q.queueId === action.queueId);
      if (idx === -1) return state;
      const queuedMessages = [
        ...session.queuedMessages.slice(0, idx),
        ...session.queuedMessages.slice(idx + 1),
      ];
      next.set(action.sessionId, { ...session, queuedMessages });
      return next;
    }

    default:
      return undefined;
  }
}
