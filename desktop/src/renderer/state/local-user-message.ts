import type { ChatAction, SessionChatState, TimelineEntry } from './chat-types';

type LocalUserAction = Extract<ChatAction, { type: 'USER_PROMPT' | 'UNSENT_RETAINED' }>;

/** A local bubble is either an admitted send or retained text; only the former starts a turn. */
export function localUserMessage(session: SessionChatState, action: LocalUserAction, messageId: string): SessionChatState {
    const accepted = action.type === 'USER_PROMPT' && action.accepted ? { sendAccepted: true as const } : {};
  const byId = action.byId ? { byId: true as const } : {};
  const message = {
    id: messageId, role: 'user' as const, content: action.content, timestamp: action.timestamp,
    // Exact paths preserve file chips with spaces; content remains the transcript's matching key.
    ...(action.attachments?.length ? { attachments: action.attachments } : {}),
  };
  if (action.type === 'UNSENT_RETAINED') {
    // A refused draft is not a new turn: keep the error/park/prefill state and its controls.
    return { ...session, timeline: [...session.timeline,
      { kind: 'user', message, pending: true, sendId: action.sendId, sendNote: action.note, ...byId,
        ...(action.note === 'not-sent' ? { sendRefused: true as const } : {}) }] };
  }
  // A queue send that falls back to the terminal path announces the same send again.
  const same = action.sendId ? session.timeline.find(e => e.kind === 'user' && e.sendId === action.sendId && !e.sendRefused) : undefined;
  if (same?.kind === 'user') {
    // its recorded line is here already: the turn may be over, so nothing restarts it
    if (!same.pending) return session;
    // A noTurn bubble gets its turn when the real send arrives.
    return action.type === 'USER_PROMPT' && !action.noTurn && !session.isThinking ? { ...session, isThinking: true } : session;
  }
  // noTurn: nothing is running yet.
  if (action.type === 'USER_PROMPT' && action.noTurn) {
    return { ...session, timeline: [...session.timeline, { kind: 'user', message, pending: true, ...(action.sendId ? { sendId: action.sendId } : {}), ...byId }] };
  }
  // No content dedup: identical submissions are two messages. A new message also clears the
  // "Couldn't compact" card, which is no longer the latest event.
  const base = session.timeline.some((e) => e.kind === 'control-failure') ? session.timeline.filter((e) => e.kind !== 'control-failure') : session.timeline;
  const entry = { kind: 'user' as const, message, pending: true, ...(action.sendId ? { sendId: action.sendId } : {}), ...accepted, ...byId,
    ...(action.sendTransport ? { sendTransport: action.sendTransport } : {}), sentAfterTurn: lastTurnId(session.timeline) };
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
