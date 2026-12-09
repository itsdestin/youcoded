import { useCallback, useSyncExternalStore } from 'react';
import { useChatStore } from '../state/chat-context';
import type { SessionChatState } from '../state/chat-types';
import type { ToolCallState } from '../../shared/types';
import { parseWorkflowScript, workflowSteps, currentStepNumber, type WorkflowPlan, type WorkflowProgress, type ShownStep } from '../../shared/workflow-plan';
import { asString } from '../utils/tool-input';

/**
 * A Claude Code workflow as the card and the Workflow chip draw it (deck cc-workflows-messaging A-4, A-5): its plan read
 * from the script, and the live progress the computer publishes (state/workflow-progress-fact.ts). Both read the same
 * snapshot, so the chip and the card never disagree.
 *
 * Cost (perf rules 3, 4): each hook returns a cached object rebuilt only when the session's workflow progress or tool map
 * changes, never per streamed word; the chip walks only the workflows with progress (at most 8), not the tool history.
 */

type WorkflowRunState = 'running' | 'completed' | 'stopped' | 'failed';
export interface WorkflowRunView {
  toolUseId: string;
  name?: string;
  description?: string;
  steps: ShownStep[];
  /** "step N of M": N counted from 1. */
  stepNumber: number;
  state: WorkflowRunState;
  progress?: WorkflowProgress;
}

// One parse per script, kept for the few scripts a session runs (a parse reads the whole script).
const planCache = new Map<string, WorkflowPlan>();
function workflowPlanOf(tool: Pick<ToolCallState, 'input'>): WorkflowPlan {
  const script = asString(tool.input.script);
  let plan = planCache.get(script);
  if (!plan) {
    plan = parseWorkflowScript(script);
    if (planCache.size >= 32) planCache.delete(planCache.keys().next().value as string);
    planCache.set(script, plan);
  }
  return plan;
}

/** How a run stands: Claude Code's end notice first (ccBackground), then the computer's reading of its record. */
function stateOf(tool: ToolCallState | undefined, progress: WorkflowProgress | undefined): WorkflowRunState {
  const bg = tool?.ccBackground?.status;
  if (bg === 'completed') return 'completed';
  if (bg === 'failed') return 'failed';
  if (bg === 'stopped') return 'stopped';
  if (progress?.over) return progress.status === 'completed' ? 'completed' : progress.status === 'failed' ? 'failed' : 'stopped';
  return tool?.status === 'failed' ? 'failed' : 'running';
}

export function workflowRunView(tool: ToolCallState, progress: WorkflowProgress | undefined): WorkflowRunView {
  const plan = workflowPlanOf(tool);
  const steps = workflowSteps(plan, progress);
  return {
    toolUseId: tool.toolUseId,
    ...(plan.name ? { name: plan.name } : {}),
    ...(plan.description ? { description: plan.description } : {}),
    steps,
    stepNumber: currentStepNumber(steps),
    state: stateOf(tool, progress),
    ...(progress ? { progress } : {}),
  };
}

/** One workflow card's live progress (undefined until the computer has read any). */
export function useWorkflowProgress(sessionId: string | undefined, toolUseId: string): WorkflowProgress | undefined {
  const store = useChatStore();
  const get = useCallback(() => (sessionId ? store.getSession(sessionId)?.workflowRuns?.[toolUseId] : undefined), [store, sessionId, toolUseId]);
  const sub = useCallback((l: () => void) => (sessionId ? store.subscribeSession(sessionId, l) : () => {}), [store, sessionId]);
  return useSyncExternalStore(sub, get);
}

// The chip's list, cached on the two references it is built from.
const listCache = new WeakMap<object, { tools: unknown; list: WorkflowRunView[] }>();
const EMPTY: WorkflowRunView[] = [];
function runsOf(s: SessionChatState | undefined): WorkflowRunView[] {
  const runs = s?.workflowRuns;
  if (!s || !runs) return EMPTY;
  const hit = listCache.get(runs);
  if (hit && hit.tools === s.toolCalls) return hit.list;
  const list: WorkflowRunView[] = [];
  for (const [id, progress] of Object.entries(runs)) {
    const tool = s.toolCalls.get(id);
    if (tool) list.push(workflowRunView(tool, progress));
  }
  listCache.set(runs, { tools: s.toolCalls, list });
  return list;
}

/** Every workflow this chat ran while open here, oldest first (the Workflow chip). */
export function useWorkflowRuns(sessionId: string | null | undefined): WorkflowRunView[] {
  const store = useChatStore();
  const get = useCallback(() => (sessionId ? runsOf(store.getSession(sessionId)) : EMPTY), [store, sessionId]);
  const sub = useCallback((l: () => void) => (sessionId ? store.subscribeSession(sessionId, l) : () => {}), [store, sessionId]);
  return useSyncExternalStore(sub, get);
}
