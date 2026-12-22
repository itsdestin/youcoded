// The phone's instant Stop and permission answer (pending-action.ts). On the computer's own
// window they behave as usual, except an Antigravity Stop, marked everywhere because agy can
// take ten seconds.
import type { ChatAction, SessionChatState } from './chat-types';
import type { ChatStore } from './chat-context';
import { isStoppableCompaction } from '../hooks/useStreamingGate';
import { raiseNotice } from './raise-notice';
import { STOP_OFFLINE, STOP_REFUSED, STOP_UNSURE } from '../utils/notice-words';
import { stopClaudeTurn } from './claude-control';
import type { SessionProvider } from '../../shared/types';
import { runPending, optimisticScreen, connected } from './pending-action';

/** How long a reply-less Stop waits before asking the computer. */
export const STOP_SETTLE_MS = 8000;

/** Longer for Antigravity: main ends the turn after ten seconds (agy/host.ts CANCEL_WAIT_MS). */
const AGY_STOP_SETTLE_MS = 20_000;

/** Is the turn still running, and tell me when it changes. */
export interface TurnWatch { running(): boolean; subscribe(notify: () => void): () => void }

/** Antigravity remembers the turn itself: a message sent during Stop starts the next one
 *  at once, so the chat is never seen idle. */
export function turnWatchOf(store: ChatStore, sessionId: string, provider: SessionProvider | undefined): TurnWatch {
  const stopped = provider === 'antigravity' ? store.getSession(sessionId).currentTurnId : null;
  return {
    running: () => {
      const s = store.getSession(sessionId);
      return (s.isThinking && (stopped === null || s.currentTurnId === stopped)) || isStoppableCompaction(s, provider);
    },
    subscribe: (cb) => store.subscribeSession(sessionId, cb),
  };
}

/**
 /** Stop the turn. A phone marks `stop:<session>`; the "Interrupted" line still comes only from
  *  the transcript. Still running after the settle time: the person is told. */
export function stopTurn(o: { sessionId: string; provider: SessionProvider | undefined; turn?: TurnWatch | null }): void {
  const write = () => {
    // Antigravity's Stop is `session/cancel`: Claude's Escape would do nothing.
    switch (o.provider) {
      case 'native': window.claude.native.interrupt(o.sessionId); return;
      case 'claude': case undefined: stopClaudeTurn(o.sessionId); return; // undefined = a screen that never named its provider
      case 'shell': return; // a terminal has no turn to stop
      case 'antigravity': window.claude.native.interrupt(o.sessionId); return; // main turns this into `session/cancel`
    }
  };
  const turn = o.turn;
  const agy = o.provider === 'antigravity';
  if (!(optimisticScreen() || agy) || !turn) { write(); return; }
  // A person's action is never held for later: say it was not sent.
  if (!connected()) { raiseNotice(o.sessionId, 'warn', 'stop-offline', STOP_OFFLINE); return; }
  void runPending({
    key: `stop:${o.sessionId}`,
    sessionId: o.sessionId,
    // The change is the helper's mark.
    apply() {},
    send() { write(); return 'sent'; },
    observe: { done: () => !turn.running(), subscribe: turn.subscribe },
    check: () => (turn.running() ? 'absent' : 'present'),
    undo(reason) {
      raiseNotice(o.sessionId, 'warn', 'stop-unconfirmed', reason.kind === 'refused' ? STOP_REFUSED : STOP_UNSURE);
    },
    settleAfterMs: agy ? AGY_STOP_SETTLE_MS : STOP_SETTLE_MS,
  });
}

/** Answer a permission card. On a phone it draws as answered at once; `false` from the
 *  computer expires it, a rejection puts it back, no reply waits for the record. False when
 *  not a phone: the card answers the usual way. */
export function answerPermission(o: {
  sessionId: string; requestId: string; decision: object;
  dispatch: (a: ChatAction) => void;
  /** The tool map as last filled. */
  tools: () => SessionChatState['toolCalls'];
  /** Tell the other screens. */
  broadcast?: (a: ChatAction) => void;
}): boolean {
  if (!optimisticScreen() || !connected()) return false;
  const { sessionId, requestId } = o;
  const step = (s: 'pending' | 'waiting' | 'settled' | 'undone', unconfirmed?: boolean) => o.dispatch({ type: 'PERMISSION_ANSWER', sessionId, requestId, step: s, ...(unconfirmed ? { unconfirmed } : {}) });
  let closed = false;
  void runPending({
    key: `perm:${requestId}`,
    sessionId,
    apply: () => step('pending'),
    async send() {
      try {
        const delivered = await window.claude.session.respondToPermission(requestId, o.decision);
        // The request is already closed: expired.
        if (delivered === false) { closed = true; return { undo: { kind: 'refused' as const } }; }
        return 'answered';
      } catch (err) {
        // The reply was lost: the computer may have it.
        if ((err as { outcomeUnknown?: boolean } | null)?.outcomeUnknown) step('waiting');
        throw err;
      }
    },
    confirm() {
      step('settled');
      o.broadcast?.({ type: 'PERMISSION_RESPONDED', sessionId, requestId });
    },
    undo() {
      step('undone', !closed);
      if (closed) {
        const expired: ChatAction = { type: 'PERMISSION_EXPIRED', sessionId, requestId, reason: 'delivery-failed' };
        o.dispatch(expired);
        o.broadcast?.(expired);
      }
    },
    // A mark still here means no list of open asks arrived: not confirmation, so throw.
    needsResume: true,
    check() {
      const tools = [...o.tools().values()];
      if (tools.some((t) => t.answerPending?.requestId === requestId)) throw new Error('the computer has not said whether it still has the question');
      return tools.some((t) => t.status === 'awaiting-approval' && t.requestId === requestId) ? 'absent' : 'present';
    },
    settleAfterMs: 7000,
  });
  return true;
}
