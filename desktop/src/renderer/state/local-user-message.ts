import type { ChatAction, SessionChatState, TimelineEntry } from './chat-types';
import { sameUserMessage } from './reducer/turns';

type LocalUserAction = Extract<ChatAction, { type: 'USER_PROMPT' | 'UNSENT_RETAINED' }>;

/** A local bubble is either an admitted send or retained text; only the former starts a turn. */
export function localUserMessage(before: SessionChatState, action: LocalUserAction, messageId: string): SessionChatState {
  const flight = before.sendsInFlight?.find((f) => f.sendId === action.sendId);
  const session = flight ? { ...before, sendsInFlight: before.sendsInFlight!.filter((f) => f !== flight) } : before;
  const accepted = action.type === 'USER_PROMPT' && action.accepted ? { sendAccepted: true as const } : {};
  const message = {
    id: messageId, role: 'user' as const, content: action.content, timestamp: action.timestamp,
    // Exact paths preserve file chips with spaces; content remains the transcript's matching key.
    ...(action.attachments?.length ? { attachments: action.attachments } : {}),
  };
  // WHY only for a send the runner took: a line that names no send may be anyone's with these words. A refused or unanswered send always keeps its own bubble
  const landed = !!flight?.landed.some((text) => sameUserMessage(message, text));
  if (action.type === 'USER_PROMPT' && action.accepted && landed) return session;
  if (action.type === 'UNSENT_RETAINED') {
    // The host's queue already lists it: its row is the one copy.
    if (action.sendId && session.queuedMessages.some((q) => q.sendId === action.sendId)) return session;
    // A refused draft is not a new turn: keep the error/park/prefill state and its controls.
    return { ...session, timeline: [...session.timeline,
      // neverTyped outlives the note: these words never went into the terminal, so no recovery Enter is ever theirs.
      { kind: 'user', message, pending: true, sendId: action.sendId, sendNote: action.note, neverTyped: true,
        ...(action.sendTransport ? { sendTransport: action.sendTransport } : {}),
        ...(action.note === 'not-sent' ? { sendRefused: true as const } : {}) }] };
  }
  // A queue send that falls back to the terminal path announces the same send again.
  const same = action.sendId ? session.timeline.find(e => e.kind === 'user' && e.sendId === action.sendId && !e.sendRefused) : undefined;
  if (same?.kind === 'user') {
    // its recorded line is here already: the turn may be over, so nothing restarts it
    if (!same.pending) return session;
    // A noTurn bubble gets its turn when the real send arrives, and its time: stale-sends.ts counts from the send.
    if (action.type !== 'USER_PROMPT' || action.noTurn || session.isThinking) return session;
    return { ...session, isThinking: true, timeline: session.timeline.map((e) => (e.kind === 'user' && e.sendId === action.sendId && e.pending
      ? { ...e, message: { ...e.message, timestamp: action.timestamp } } : e)) };
  }
  // noTurn: nothing is running yet.
  if (action.type === 'USER_PROMPT' && action.noTurn) {
    return { ...session, timeline: [...session.timeline, { kind: 'user', message, pending: true, ...(action.sendId ? { sendId: action.sendId } : {}) }] };
  }
  // No content dedup: identical submissions are two messages. A new message also clears the
  // "Couldn't compact" card, which is no longer the latest event.
  const base = session.timeline.some((e) => e.kind === 'control-failure') ? session.timeline.filter((e) => e.kind !== 'control-failure') : session.timeline;
  const entry = { kind: 'user' as const, message, pending: true, ...(action.sendId ? { sendId: action.sendId } : {}), ...accepted, ...(landed ? { echoed: true as const } : {}),
    ...(action.sendTransport ? { sendTransport: action.sendTransport } : {}), sentAfterTurn: lastTurnId(session.timeline) };
  // a line with these words came during the send: that turn's state is the chat's state, so the bubble starts none of its own
  if (landed) return { ...session, timeline: [...base, entry] };
  return {
    ...session,
    timeline: [...base, entry],
    // A new send is not the old recorded turn, or an addressed Stop would hit it.
    transcriptTurnUuid: undefined,
    isThinking: true,
    // Keep an in-flight reply's grouping so optimistic input doesn't split its stream.
    currentGroupId: session.currentTurnId ? session.currentGroupId : null,
    currentTurnId: session.currentTurnId,
    // Only an admitted prompt clears the previous error state.
    attentionState: 'ok', errorMessage: null, errorCode: null, errorKind: null, stallWarning: null, stalledSince: null, promptProcessing: null,
  };
}

/** The reply a new bubble is drawn after ('' = none). stale-sends.ts re-places bubbles by
 *  this id, since clocks may differ between phone and computer. */
export function lastTurnId(timeline: readonly TimelineEntry[]): string {
  for (let i = timeline.length - 1; i >= 0; i--) { const e = timeline[i]; if (e.kind === 'assistant-turn') return e.turnId; }
  return '';
}
