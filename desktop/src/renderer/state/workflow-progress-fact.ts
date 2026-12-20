// A running Claude Code workflow's progress (deck cc-workflows-messaging A-4, A-5). The computer reads it from Claude Code's
// own record and publishes it (session:live `workflow`); the chat card and the Workflow chip read it from here. Kept in its own
// file, applied by chatReducer's wrapper, like browser-ask-fact.ts.
import type { ChatAction, ChatState, SessionChatState } from './chat-types';

/** Most workflows' progress kept per conversation (the host keeps the same number). */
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

/** Workflows still "running" whose card is not loaded are over: Claude Code closed, or its own list no longer has them (`running`:
 *  the launching calls it still lists).
 *  WHY (2026-12-19): a loaded card carries the end itself; without one nothing else ends the chip, so it would spin forever.
 *  The same record when nothing changed. */
export function endUnloadedWorkflows(session: SessionChatState, running?: ReadonlySet<string>): SessionChatState['workflowRuns'] {
  let runs = session.workflowRuns;
  for (const [id, p] of Object.entries(runs ?? {})) {
    if (p.over || session.toolCalls.has(id) || running?.has(id)) continue;
    if (runs === session.workflowRuns) runs = { ...runs };
    runs![id] = { ...p, over: true, status: 'killed' };
  }
  return runs;
}
