// What runs in the background of a Claude Code conversation, as the computer says it (session:live `running-work`,
// main/running-work-tracker.ts). Kept in its own file, applied by chatReducer's wrapper, like workflow-progress-fact.ts.
//
// WHY the list corrects the CARDS too and not only the chips (2026-12-19): the chip and a helper's card are read side by
// side, so they must never disagree. End notices still do the normal work, because only they say how something ended. The
// list fixes what notices get wrong: a helper reported "completed" that is only waiting, one woken again, one whose end
// was never reported.
import type { CcBackgroundRun, ToolCallState } from '../../shared/types';
import type { ChatAction, ChatState, SessionChatState } from './chat-types';
import { settleCommands } from './background-commands';
import { endUnloadedWorkflows } from './workflow-progress-fact';

const taskIdOf = (card: ToolCallState): string | undefined => card.ccBackground?.taskId ?? card.agentId;

/** Bring the session's loaded cards (and command list) in line with its running work. SAME session when nothing changed. */
function reconcile(session: SessionChatState): SessionChatState {
  const work = session.runningWork;
  if (!work) return session;
  const byId = new Map(work.items.map((i) => [i.id, i]));
  let toolCalls = session.toolCalls;
  for (const [cardId, card] of session.toolCalls) {
    // Only a card whose launch receipt landed: before it, and for a helper Claude waits for, the card's own status is right.
    if (card.toolName !== 'Agent' || card.status !== 'complete') continue;
    const taskId = taskIdOf(card);
    if (!taskId) continue;
    const item = byId.get(taskId);
    const bg = card.ccBackground;
    let next: CcBackgroundRun | undefined;
    if (item) {
      if (bg?.status !== 'running' || !!bg.waiting !== !!item.waiting) next = { taskId, status: 'running', ...(item.waiting ? { waiting: true } : {}) };
    } else if (work.settled && bg?.status === 'running') {
      // How it ended, when a notice said so before the list let go of it; "finished" only when nothing ever did.
      const known = session.ccBackgroundOutcomes[taskId];
      next = known && known.status !== 'running' ? { ...known, taskId } : { taskId, status: 'completed' };
    }
    if (!next) continue;
    if (toolCalls === session.toolCalls) toolCalls = new Map(toolCalls);
    toolCalls.set(cardId, { ...card, ccBackground: next });
  }
  // Commands only ever END here: one that already ended has its real exit code, and Claude Code never revives a command.
  // WHY asOf: a command begun after the list was read can reach this screen before the computer's list names it. Ending it
  // then would be for good.
  const backgroundCommands = work.settled
    ? settleCommands(session.backgroundCommands, (c) => c.provider === 'claude-code' && !!c.taskId && !byId.has(c.taskId) && (c.startedAt ?? 0) < (work.asOf ?? Infinity), { status: 'completed' })
    : session.backgroundCommands;
  // A listed workflow whose launch was not seen cannot be told from the others, so then none is ended.
  const flows = work.items.filter((i) => i.kind === 'workflow');
  const workflowRuns = work.settled && flows.every((i) => i.toolUseId)
    ? endUnloadedWorkflows(session, new Set(flows.map((i) => i.toolUseId!))) : session.workflowRuns;
  return toolCalls === session.toolCalls && backgroundCommands === session.backgroundCommands && workflowRuns === session.workflowRuns
    ? session : { ...session, toolCalls, backgroundCommands, workflowRuns };
}

/** Returns the new state for RUNNING_WORK_CHANGED (the same state when nothing changed), or null for any other action. */
export function applyRunningWork(state: ChatState, action: ChatAction): ChatState | null {
  if (action.type !== 'RUNNING_WORK_CHANGED') return null;
  const session = state.get(action.sessionId);
  if (!session || !Array.isArray(action.work?.items)) return state;
  // One settled reading arrives per reply; an identical one must not redraw anything (perf rule 4).
  const prev = session.runningWork;
  const same = !!prev && prev.settled === action.work.settled && JSON.stringify(prev.items) === JSON.stringify(action.work.items);
  const listed = { ...session, runningWork: action.work };
  let fixed = reconcile(listed);
  if (same && fixed === listed) return state; // only `asOf` moved, and it changed nothing
  // A helper that had ended and is listed again is on a NEW run: its earlier outcome must not be read as this run's end.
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

/** After an action that can write a card's background state from older information — an end notice, an older history
 *  page — put back what the computer says is running. */
export function keepCardsWithRunningWork(state: ChatState, id: string, action: ChatAction): ChatState {
  if (action.type !== 'TRANSCRIPT_BACKGROUND_TASK' && action.type !== 'HISTORY_PAGE_LOADED') return state;
  // A helper that failed or was stopped is over, and only this notice says so; the list drops it a moment later.
  if (action.type === 'TRANSCRIPT_BACKGROUND_TASK' && action.status !== 'completed') return state;
  const session = state.get(id);
  if (!session?.runningWork) return state;
  const fixed = reconcile(session);
  if (fixed === session) return state;
  const next = new Map(state);
  next.set(id, fixed);
  return next;
}
