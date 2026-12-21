import type { ChatAction, SessionChatState, TimelineEntry } from './chat-types';

type LocalUserAction = Extract<ChatAction, { type: 'USER_PROMPT' | 'UNSENT_RETAINED' }>;

/** A local bubble is either an admitted send or retained text; only the former starts a turn. */
export function localUserMessage(session: SessionChatState, action: LocalUserAction, messageId: string): SessionChatState {
  const message = {
    id: messageId, role: 'user' as const, content: action.content, timestamp: action.timestamp,
    // Exact paths preserve file chips with spaces; content remains the transcript's matching key.
    ...(action.attachments?.length ? { attachments: action.attachments } : {}),
  };
  if (action.type === 'UNSENT_RETAINED') {
    // WHY: a refused draft is not a new turn. Keep the host's error/park/prefill state and recovery controls intact.
    return { ...session, timeline: [...session.timeline,
      { kind: 'user', message, pending: true, sendId: action.sendId, sendNote: action.note,
        ...(action.note === 'not-sent' ? { sendRefused: true as const } : {}) }] };
  }
  // WHY sendId dedup (2026-10-22): a queue send draws its bubble at once; if it then falls back to the terminal path, that
  // path announces the same send again. Same id = same send, never a second bubble.
  if (action.sendId && session.timeline.some(e => e.kind === 'user' && e.sendId === action.sendId && !e.sendRefused)) {
    // A bubble drawn with noTurn (a past chat's first message) gets its turn when the real send of it arrives.
    return action.type === 'USER_PROMPT' && !action.noTurn && !session.isThinking ? { ...session, isThinking: true } : session;
  }
  // WHY (past chat, Destin 2026-12-07): the bubble without a turn: nothing is running to think yet.
  if (action.type === 'USER_PROMPT' && action.noTurn) {
    return { ...session, timeline: [...session.timeline, { kind: 'user', message, pending: true, ...(action.sendId ? { sendId: action.sendId } : {}) }] };
  }
  // WHY no content dedup: two identical explicit submissions are two messages.
  // Recorded echoes confirm submitted pending bubbles; directly refused retained text cannot be confirmed by older identical history.
  // WHY the failure card goes here (waiting-notice T4, deck R-card "leaves once it works"): a new message starts the chat's next turn,
  // and a "Couldn't compact" above it would describe something no longer the latest thing that happened.
  const base = session.timeline.some((e) => e.kind === 'control-failure') ? session.timeline.filter((e) => e.kind !== 'control-failure') : session.timeline;
  return {
    ...session,
    timeline: [...base, { kind: 'user', message, pending: true, ...(action.sendId ? { sendId: action.sendId } : {}),
      ...(action.sendTransport ? { sendTransport: action.sendTransport } : {}), sentAfterTurn: lastTurnId(session.timeline) }],
    // WHY: preserve upstream addressed-Stop fencing; a new send is not the old recorded turn.
    transcriptTurnUuid: undefined,
    isThinking: true,
    // Keep an in-flight reply's grouping until its recorded turn boundary; optimistic input must not split the sender's stream.
    currentGroupId: session.currentTurnId ? session.currentGroupId : null,
    currentTurnId: session.currentTurnId,
    // Only an admitted new prompt clears the previous error/park/prefill state.
    attentionState: 'ok', errorMessage: null, errorCode: null, errorKind: null, stallWarning: null, stalledSince: null, promptProcessing: null,
  };
}

/** The reply a new bubble is drawn after ('' = none yet). WHY (2026-11-18): stale-sends.ts puts a settled bubble straight back after it,
 *  by identity — reply times are when a reply LAST changed, and a phone's clock may not match the computer's. Stops at the first reply found. */
export function lastTurnId(timeline: readonly TimelineEntry[]): string {
  for (let i = timeline.length - 1; i >= 0; i--) { const e = timeline[i]; if (e.kind === 'assistant-turn') return e.turnId; }
  return '';
}
