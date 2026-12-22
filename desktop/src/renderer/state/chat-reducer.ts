import { ChatAction, ChatState } from './chat-types';
import { applyBrowserAsk } from './browser-ask-fact';
import { applyMediaAsk } from './media-ask-fact';
import { applyPeerDelivery } from './peer-delivery-fact';
import { applyWorkflowProgress } from './workflow-progress-fact';
import { applyRunningWork, keepCardsWithRunningWork } from './running-work-fact';
import { touchTurnTime } from './turn-time';
import { findSpecialistCard } from './reducer/shared';
import { sessionCases } from './reducer/session';
import { sendCases } from './reducer/sends';
import { turnCases } from './reducer/turns';
import { toolCases } from './reducer/tools';
import { permissionCases } from './reducer/permissions';
import { runCases } from './reducer/runs';
import { timelineCases } from './reducer/timeline';

export { markOrphanedShellRuns } from './reducer/turns';

export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  const browserAsk = applyBrowserAsk(state, action);
  if (browserAsk) return browserAsk;
  const mediaAsk = applyMediaAsk(state, action);
  if (mediaAsk) return mediaAsk;
  const delivery = applyPeerDelivery(state, action);
  if (delivery) return delivery;
  const workflow = applyWorkflowProgress(state, action);
  if (workflow) return workflow;
  const work = applyRunningWork(state, action);
  if (work) return work;
  let next = chatReducerCases(state, action);
  const id = (action as { sessionId?: string }).sessionId;
  if (next === state || !id) return next;
  next = touchTurnTime(state, next, id, action);
  next = applyParkedSpecialistRuns(state, next, id);
  next = applyParkedShellRuns(state, next, id);
  next = keepCardsWithRunningWork(next, id, action);
  // A stall warning belongs to the 'stuck' state only. Cleared here rather than in every case
  // that sets 'ok', or a leftover one shows as a retry countdown the host never announced.
  const s = next.get(id);
  if (!s || !s.stallWarning || s.attentionState === 'stuck') return next;
  const fixed = new Map(next);
  fixed.set(id, { ...s, stallWarning: null });
  return fixed;
}

/** Applies parked helper records whose card has now appeared. A record can arrive before its
 *  card (history tool events are frame-batched, records are not; or the card is on an older
 *  page), and a finished helper never sends another. */
function applyParkedSpecialistRuns(prev: ChatState, next: ChatState, id: string): ChatState {
  const s = next.get(id);
  if (!s?.parkedSpecialistRuns?.size || prev.get(id)?.toolCalls === s.toolCalls) return next;
  let out = next;
  for (const [childId, run] of s.parkedSpecialistRuns) {
    const current = out.get(id)!;
    if (!findSpecialistCard(current.toolCalls, { parentToolCallId: run.parentToolCallId, childId })) continue;
    const parked = new Map(current.parkedSpecialistRuns);
    parked.delete(childId);
    const unparked = new Map(out);
    unparked.set(id, { ...current, parkedSpecialistRuns: parked.size ? parked : undefined });
    out = chatReducerCases(unparked, { type: 'SPECIALIST_RUN_CHANGED', sessionId: id, run });
  }
  return out;
}

/** The shell-run twin of applyParkedSpecialistRuns. */
function applyParkedShellRuns(prev: ChatState, next: ChatState, id: string): ChatState {
  const s = next.get(id);
  if (!s?.parkedShellRuns?.size || prev.get(id)?.toolCalls === s.toolCalls) return next;
  let out = next;
  for (const [toolUseId, run] of s.parkedShellRuns) {
    const current = out.get(id)!;
    if (!current.toolCalls.has(toolUseId)) continue;
    const parked = new Map(current.parkedShellRuns);
    parked.delete(toolUseId);
    const unparked = new Map(out);
    unparked.set(id, { ...current, parkedShellRuns: parked.size ? parked : undefined });
    out = chatReducerCases(unparked, { type: 'SHELL_RUN_CHANGED', sessionId: id, run });
  }
  return out;
}

// Each group mutates `next` (a copy of the Map) and returns it, returns `state` for a no-op, or
// returns undefined for an action that is not its own.
function chatReducerCases(state: ChatState, action: ChatAction): ChatState {
  const next = new Map(state);
  return (
    sessionCases(state, action, next)
    ?? sendCases(state, action, next)
    ?? turnCases(state, action, next)
    ?? toolCases(state, action, next)
    ?? permissionCases(state, action, next, chatReducer)
    ?? runCases(state, action, next)
    ?? timelineCases(state, action, next, chatReducer)
    ?? state
  );
}
