import { useCallback, useState, useSyncExternalStore } from 'react';
import { useChatStore } from '../state/chat-context';
import type { SessionChatState } from '../state/chat-types';
import type { ToolCallState } from '../../shared/types';
import { workflowPlanOf, workflowSteps, currentStepNumber, type WorkflowProgress, type ShownStep } from '../../shared/workflow-plan';
import { asString } from '../utils/tool-input';

/** A Claude Code workflow for its card and chip: plan from the script, live progress from the computer
*  (state/workflow-progress-fact.ts). Results are cached, never rebuilt per streamed word. */

type WorkflowRunState = 'running' | 'completed' | 'stopped' | 'failed';
export interface WorkflowRunView {
  toolUseId: string;
  name?: string;
  description?: string;
  steps: ShownStep[];
  /** 1-based. */
  stepNumber: number;
  state: WorkflowRunState;
  /** Card not loaded, so name and total steps are unknown. */
  cardNotLoaded?: boolean;
}

/** Claude Code's end notice first, then the computer's record. */
function stateOf(tool: ToolCallState | undefined, progress: WorkflowProgress | undefined): WorkflowRunState {
  const bg = tool?.ccBackground?.status;
  if (bg === 'completed') return 'completed';
  if (bg === 'failed') return 'failed';
  if (bg === 'stopped') return 'stopped';
  if (progress?.over) return progress.status === 'completed' || progress.status === 'failed' ? progress.status : 'stopped';
  return tool?.status === 'failed' ? 'failed' : 'running';
}

export function workflowRunView(tool: ToolCallState, progress: WorkflowProgress | undefined): WorkflowRunView {
  const plan = workflowPlanOf(asString(tool.input.script));
  const steps = workflowSteps(plan, progress);
  return {
    toolUseId: tool.toolUseId,
    ...(plan.name ? { name: plan.name } : {}),
    ...(plan.description ? { description: plan.description } : {}),
    steps,
    stepNumber: currentStepNumber(steps),
    state: stateOf(tool, progress),
  };
}

/** Undefined until the computer has read any. */
export function useWorkflowProgress(sessionId: string | undefined, toolUseId: string): WorkflowProgress | undefined {
  const store = useChatStore();
  const get = useCallback(() => (sessionId ? store.getSession(sessionId)?.workflowRuns?.[toolUseId] : undefined), [store, sessionId, toolUseId]);
  const sub = useCallback((l: () => void) => (sessionId ? store.subscribeSession(sessionId, l) : () => {}), [store, sessionId]);
  return useSyncExternalStore(sub, get);
}

// Two caches: any tool event makes a new tool map; each view is cached on (progress, tool) and the list kept if unchanged.
const viewCache = new WeakMap<WorkflowProgress, { tool: ToolCallState; view: WorkflowRunView }>();
const unloadedCache = new WeakMap<WorkflowProgress, WorkflowRunView>();
const lastList = new WeakMap<object, WorkflowRunView[]>();
const EMPTY: WorkflowRunView[] = [];
function runsOf(owner: object, s: SessionChatState | undefined): WorkflowRunView[] {
  const runs = s?.workflowRuns;
  if (!s || !runs) return EMPTY;
  const list: WorkflowRunView[] = [];
  for (const [id, progress] of Object.entries(runs)) {
    const tool = s.toolCalls.get(id);
    if (!tool) {
      // A running workflow older than the loaded chat still shows; a finished one does not.
      if (progress.over) continue;
      let view = unloadedCache.get(progress);
      if (!view) {
        view = { ...workflowRunView({ toolUseId: id, toolName: 'Workflow', input: {}, status: 'complete' }, progress), cardNotLoaded: true };
        unloadedCache.set(progress, view);
      }
      list.push(view);
      continue;
    }
    let hit = viewCache.get(progress);
    if (!hit || hit.tool !== tool) { hit = { tool, view: workflowRunView(tool, progress) }; viewCache.set(progress, hit); }
    list.push(hit.view);
  }
  const prev = lastList.get(owner);
  if (prev && prev.length === list.length && prev.every((v, i) => v === list[i])) return prev;
  lastList.set(owner, list);
  return list;
}

/** Oldest first. */
export function useWorkflowRuns(sessionId: string | null | undefined): WorkflowRunView[] {
  const store = useChatStore();
  // One remembered list per hook instance.
  const [owner] = useState(() => ({}));
  const get = useCallback(() => (sessionId ? runsOf(owner, store.getSession(sessionId)) : EMPTY), [owner, store, sessionId]);
  const sub = useCallback((l: () => void) => (sessionId ? store.subscribeSession(sessionId, l) : () => {}), [store, sessionId]);
  return useSyncExternalStore(sub, get);
}
