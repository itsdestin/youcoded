// A running Claude Code workflow's progress (session:live `workflow`), for the chat card and
// the Workflow chip.
import type { ChatAction, ChatState, SessionChatState } from './chat-types';

/** Workflows kept per conversation (the host keeps the same number). */
const WORKFLOW_RUNS_KEPT = 8;

/** Returns the new state for WORKFLOW_PROGRESS, or null for any other action. */
export function applyWorkflowProgress(state: ChatState, action: ChatAction): ChatState | null {
  if (action.type !== 'WORKFLOW_PROGRESS') return null;
  const session = state.get(action.sessionId);
  if (!session || !action.progress) return state;
  const workflowRuns = { ...session.workflowRuns };
  delete workflowRuns[action.toolUseId];
  workflowRuns[action.toolUseId] = action.progress;
  const keys = Object.keys(workflowRuns);
  for (let i = 0; i < keys.length - WORKFLOW_RUNS_KEPT; i++) delete workflowRuns[keys[i]];
  const next = new Map(state);
  next.set(action.sessionId, { ...session, workflowRuns });
  return next;
}

/** "Running" workflows with no loaded card and not in the live list are over, or their chip
 *  would spin forever. Same object when nothing changed. */
export function endUnloadedWorkflows(session: SessionChatState, running?: ReadonlySet<string>): SessionChatState['workflowRuns'] {
  let runs = session.workflowRuns;
  for (const [id, p] of Object.entries(runs ?? {})) {
    if (p.over || session.toolCalls.has(id) || running?.has(id)) continue;
    if (runs === session.workflowRuns) runs = { ...runs };
    runs![id] = { ...p, over: true, status: 'killed' };
  }
  return runs;
}
