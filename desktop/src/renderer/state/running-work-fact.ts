// What runs in the background of a Claude Code conversation (session:live `running-work`,
// main/running-work-tracker.ts). The list corrects cards as well as chips so they cannot
// disagree: notices say how work ended, but can report "completed" for a waiting or woken
// helper, or never arrive.
import type { CcBackgroundRun, ToolCallState } from '../../shared/types';
import type { ChatAction, ChatState, SessionChatState } from './chat-types';
import { settleCommands } from './background-commands';
import { endUnloadedWorkflows } from './workflow-progress-fact';

const taskIdOf = (card: ToolCallState): string | undefined => card.ccBackground?.taskId ?? card.agentId;

/** Same session when nothing changed. */
function reconcile(session: SessionChatState): SessionChatState {
  const work = session.runningWork;
  if (!work) return session;
  const byId = new Map(work.items.map((i) => [i.id, i]));
  let toolCalls = session.toolCalls;
  for (const [cardId, card] of session.toolCalls) {
    // Only after the launch receipt landed; before that the card's status is right.
    if (card.toolName !== 'Agent' || card.status !== 'complete') continue;
    const taskId = taskIdOf(card);
    if (!taskId) continue;
    const item = byId.get(taskId);
    const bg = card.ccBackground;
    let next: CcBackgroundRun | undefined;
    if (item) {
      if (bg?.status !== 'running' || !!bg.waiting !== !!item.waiting) next = { taskId, status: 'running', ...(item.waiting ? { waiting: true } : {}) };
    } else if (work.settled && bg?.status === 'running') {
      // "completed" only when no notice ever said how it ended.
      const known = session.ccBackgroundOutcomes[taskId];
      next = known && known.status !== 'running' ? { ...known, taskId } : { taskId, status: 'completed' };
    }
    if (!next) continue;
    if (toolCalls === session.toolCalls) toolCalls = new Map(toolCalls);
    toolCalls.set(cardId, { ...card, ccBackground: next });
  }
  // Commands only end here. asOf: a command begun after the list was read may not be in it
  // yet, and ending it is for good.
  const backgroundCommands = work.settled
    ? settleCommands(session.backgroundCommands, (c) => c.provider === 'claude-code' && !!c.taskId && !byId.has(c.taskId) && (c.startedAt ?? 0) < (work.asOf ?? Infinity), { status: 'completed' })
    : session.backgroundCommands;
  // A listed workflow with no known launch can't be told apart, so end none.
  const flows = work.items.filter((i) => i.kind === 'workflow');
  const workflowRuns = work.settled && flows.every((i) => i.toolUseId)
    ? endUnloadedWorkflows(session, new Set(flows.map((i) => i.toolUseId!))) : session.workflowRuns;
  return toolCalls === session.toolCalls && backgroundCommands === session.backgroundCommands && workflowRuns === session.workflowRuns
    ? session : { ...session, toolCalls, backgroundCommands, workflowRuns };
}

/** Null for any other action; the same state when nothing changed. */
export function applyRunningWork(state: ChatState, action: ChatAction): ChatState | null {
  if (action.type !== 'RUNNING_WORK_CHANGED') return null;
  const session = state.get(action.sessionId);
  if (!session || !Array.isArray(action.work?.items)) return state;
  // One settled reading arrives per reply; an identical one must not redraw.
  const prev = session.runningWork;
  const same = !!prev && prev.settled === action.work.settled && JSON.stringify(prev.items) === JSON.stringify(action.work.items);
  const listed = { ...session, runningWork: action.work };
  let fixed = reconcile(listed);
  if (same && fixed === listed) return state; // only `asOf` moved
  // A helper listed again is on a new run; drop its earlier outcome.
  const outcomes = { ...fixed.ccBackgroundOutcomes };
  let forgot = false;
  for (const [cardId, card] of fixed.toolCalls) {
    const was = session.toolCalls.get(cardId)?.ccBackground?.status;
    if (card.ccBackground?.status !== 'running' || !was || was === 'running' || !outcomes[card.ccBackground.taskId]) continue;
    delete outcomes[card.ccBackground.taskId];
    forgot = true;
  }
  if (forgot) fixed = { ...fixed, ccBackgroundOutcomes: outcomes };
  const next = new Map(state);
  next.set(action.sessionId, fixed);
  return next;
}

/** Re-applies the running list after an action that writes background state from older
 *  information. */
export function keepCardsWithRunningWork(state: ChatState, id: string, action: ChatAction): ChatState {
  if (action.type !== 'TRANSCRIPT_BACKGROUND_TASK' && action.type !== 'HISTORY_PAGE_LOADED') return state;
  // A failed or stopped helper is over, and only this notice says so.
  if (action.type === 'TRANSCRIPT_BACKGROUND_TASK' && action.status !== 'completed') return state;
  const session = state.get(id);
  if (!session?.runningWork) return state;
  const fixed = reconcile(session);
  if (fixed === session) return state;
  const next = new Map(state);
  next.set(id, fixed);
  return next;
}
