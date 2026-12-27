// permission-answer.ts: the chat state's side of an instant permission answer on a phone.
//
// Instant permission answer on a phone: the card draws as answered with `answerPending`.
//   1. while the answer is on its way, a re-announce of the ask must not redraw the card;
//   2. refused, or no reply and the record still lists the ask: the card goes back;
//   3. a record that no longer lists it confirms the answer.
// Pure; returns the same map when nothing changed.
import type { ToolCallState } from '../../shared/types';

type Tools = Map<string, ToolCallState>;
const isBudgetGate = (t: ToolCallState) => t.toolName === 'max_steps' || t.toolName === 'doom_loop';

/** The id of the card holding this pending answer, or null. */
function holder(tools: Tools, requestId: string): string | null {
  // An ask with no request id must never match.
  for (const [id, t] of tools) if (t.answerPending && t.answerPending.requestId === requestId) return id;
  return null;
}

/** Draw the answer, keeping the id for an undo. */
function answerPending(tools: Tools, requestId: string): Tools | null {
  for (const [id, t] of tools) {
    if (t.status !== 'awaiting-approval' || t.requestId !== requestId) continue;
    const next = new Map(tools);
    // As PERMISSION_RESPONDED: a budget gate has no tool, so no result will close it.
    next.set(id, { ...t, status: isBudgetGate(t) ? 'complete' : 'running', requestId: undefined, startedAt: Date.now(), answerPending: { requestId, inFlight: true }, answeredRequestId: requestId, answerUnconfirmed: undefined });
    return next;
  }
  return null;
}

/** The reply was lost: a re-announce is now evidence the ask is still open. */
function answerWaiting(tools: Tools, requestId: string): Tools | null {
  const id = holder(tools, requestId);
  if (!id) return null;
  const t = tools.get(id)!;
  if (!t.answerPending!.inFlight) return null;
  return new Map(tools).set(id, { ...t, answerPending: { requestId, inFlight: false } });
}

/** Confirmed: drop the mark. */
function answerSettled(tools: Tools, requestId: string): Tools | null {
  const id = holder(tools, requestId);
  if (!id) return null;
  const { answerPending: _drop, ...rest } = tools.get(id)!;
  return new Map(tools).set(id, rest);
}

/** Put the card back, unless a result already proves the computer got the answer. */
function answerUndone(tools: Tools, requestId: string, unconfirmed: boolean): Tools | null {
  const id = holder(tools, requestId);
  if (!id) return null;
  const t = tools.get(id)!;
  const { answerPending: _drop, ...rest } = t;
  const stillAnswered = t.status === 'running' || (t.status === 'complete' && isBudgetGate(t));
  if (!stillAnswered) return new Map(tools).set(id, rest);
  return new Map(tools).set(id, { ...rest, status: 'awaiting-approval', requestId, ...(unconfirmed ? { answerUnconfirmed: true } : {}) });
}

/**
 * The computer announced this ask while the screen holds an answer. `ignore`: the answer is
 * still on its way. A map: it never got there, card back. null: no answer held.
 */
export function reannounced(tools: Tools, requestId: string): 'ignore' | Tools | null {
  const id = holder(tools, requestId);
  if (!id) return null;
  if (tools.get(id)!.answerPending!.inFlight) return 'ignore';
  return answerUndone(tools, requestId, true);
}

/** The reducer's PERMISSION_ANSWER step; null when nothing changes. */
export function answerStep(tools: Tools, a: { requestId: string; step: 'pending' | 'waiting' | 'settled' | 'undone'; unconfirmed?: boolean }): Tools | null {
  return a.step === 'pending' ? answerPending(tools, a.requestId)
    : a.step === 'waiting' ? answerWaiting(tools, a.requestId)
    : a.step === 'settled' ? answerSettled(tools, a.requestId)
    : answerUndone(tools, a.requestId, a.unconfirmed === true);
}

/**
 * A fill listed the open asks. Each answer not on its way: listed = never received, card back;
 * not listed = closed, stays answered. A card is never left "allowed" unconfirmed.
 */
export function reconcileAnswers(tools: Tools, open: ReadonlySet<string>): Tools | null {
  let next: Tools | null = null;
  for (const t of tools.values()) {
    const a = t.answerPending;
    if (!a || a.inFlight) continue;
    next = (open.has(a.requestId) ? answerUndone(next ?? tools, a.requestId, true) : answerSettled(next ?? tools, a.requestId)) ?? next;
  }
  return next;
}
