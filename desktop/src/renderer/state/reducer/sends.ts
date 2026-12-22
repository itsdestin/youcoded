import { ChatAction, ChatState, SessionChatState } from '../chat-types';
import { appendSystemMarker } from '../timeline-boundaries';
import { localUserMessage } from '../local-user-message';
import { reconcileQueueBubbles, sendingBubblesFromStrip } from '../queue-bubbles';
import { reduceSendsStale } from '../stale-sends';
import { updatePendingSendEntry } from '../pending-send-entry';
import { nextMessageId } from './shared';

// Reducer cases for this screen's own messages: sent, queued, held, taken back.

/** A stall WARNING belongs to the amber 'stuck' state and nothing else.
 *
 *  WHY (roadmap: the amber "Still waiting" card and the "Retrying in 15s…"
 *  countdown could flicker back and forth): only the heartbeat case writes
 *  `stallWarning`, but a dozen cases write `attentionState: 'ok'` and leave it
 *  set. ChatView shows ThinkingIndicator whenever the state is 'ok', and
 *  ThinkingIndicator turns a leftover warning into the countdown — so an
 *  unrelated update (a helper's permission card, a tool event) swapped the
 *  amber card for a countdown the host never announced, and the next warning
 *  swapped it back. Same shape as `stalledSince`: one rule at one place, not a
 *  `stallWarning: null` line in every 'ok' writer (and the next one forgotten). */
/**
 * USER_PROMPT turns the working spinner on at send time. When the message turns out never to have reached the computer, that spinner is cleared, but ONLY
 * if nothing else is going on in the conversation (no turn in flight, no tool, no compaction): a message sent mid-turn must not stop the running turn's spinner.
 */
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

      // WHY separate: admitted sends and retained refusals share a bubble, not turn-start side effects.
      next.set(action.sessionId, localUserMessage(session, action, nextMessageId()));
      return next;
    }

    case 'SEND_TRANSPORT':
    case 'SEND_NOTE': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      const timeline = updatePendingSendEntry(session.timeline, action);
      if (!timeline) return state;
      // A definitely unreceived message starts no turn; unknown remains pending without PTY retries.
      next.set(action.sessionId, { ...session, timeline, ...(action.type === 'SEND_NOTE' && action.note === 'not-sent' ? spinnerWithNoTurn(session) : {}) });
      return next;
    }

    case 'SENDS_STALE': { // a sent bubble is never pinned at the bottom forever (stale-sends.ts, Destin 2026-11-18)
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

    // One-core R5-4a: the host's queue as it is now. Same rows and order = the very same state back (no redraw).
    case 'QUEUE_SYNCED': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      const cur = session.queuedMessages;
      const reconciled = reconcileQueueBubbles(session.timeline, action.queue, action.bound), movedToStrip = reconciled.movedToStrip;
      // A strip row Claude Code just took starts its turn now: the thinking spinner shows under its new bubble.
      const { timeline, added: startedTurn } = sendingBubblesFromStrip(reconciled.timeline, cur, action.queue, action.sending, action.bound, action.at, nextMessageId);
      // Bounded host rows include epoch/pause/checkout/status; equal text is not equal ownership.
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

    // One-core R5-4a: the host announced the session's model (see SessionChatState.modelAnnounced for why it waits for a later turn).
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
      // WHY only below the last "Conversation cleared" line: a plan written after a Clear is a new one; editing the note above the line would
      // change what was said before it and show nothing where the person is reading. Its id then carries the time, so the two stay apart.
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
      if (idx === -1) return state; // the recorded line already took the row and drew the bubble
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

    // Task 12 (replaces QUEUED_PROMPT_CANCELED): removes a queuedMessages
    // entry by queueId. Dispatched by the strip's Cancel/Edit handlers on
    // BOTH native:queue-remove outcomes (see App.tsx) — success (the row is
    // genuinely gone) and too-late (the row's counterpart is about to land,
    // or already has landed, in the timeline via TRANSCRIPT_USER_MESSAGE's
    // drain-side removal below, so removing it here too is a harmless
    // possible-no-op that guarantees the strip row doesn't linger). No-op
    // (not an error) when the id isn't found.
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
