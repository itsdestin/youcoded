import { useCallback, useState, useSyncExternalStore } from 'react';
import { useChatStore } from '../state/chat-context';
import type { SessionChatState } from '../state/chat-types';
import type { ToolCallState } from '../../shared/types';
import { workflowPlanOf, workflowSteps, currentStepNumber, type WorkflowProgress, type ShownStep } from '../../shared/workflow-plan';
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
  /** Its card is on a part of the chat that is not loaded, so its script (name, total steps) is unknown here. */
  cardNotLoaded?: boolean;
}

/** How a run stands: Claude Code's end notice first (ccBackground), then the computer's reading of its record. */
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

/** One workflow card's live progress (undefined until the computer has read any). */
export function useWorkflowProgress(sessionId: string | undefined, toolUseId: string): WorkflowProgress | undefined {
  const store = useChatStore();
  const get = useCallback(() => (sessionId ? store.getSession(sessionId)?.workflowRuns?.[toolUseId] : undefined), [store, sessionId, toolUseId]);
  const sub = useCallback((l: () => void) => (sessionId ? store.subscribeSession(sessionId, l) : () => {}), [store, sessionId]);
  return useSyncExternalStore(sub, get);
}

// WHY two caches (perf rule 4): the reducer makes a new tool map on ANY tool event, so a list keyed on the map alone was
// rebuilt, and the status-bar chip redrawn, on every unrelated tool call for the rest of the chat. Each run's view is kept
// on its own (progress, tool) pair, and the previous list is handed back whenever every view in it is unchanged.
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
      // WHY (2026-12-19): after a reload, or on a phone, a workflow started further back than the loaded part of the chat
      // vanished from the bar while still running. A finished one needs no chip, so it stays out.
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

/** Every workflow this chat ran while open here, oldest first (the Workflow chip). */
export function useWorkflowRuns(sessionId: string | null | undefined): WorkflowRunView[] {
  const store = useChatStore();
  // One remembered list per hook (its owner object), so two sessions' chips never trade lists.
  const [owner] = useState(() => ({}));
  const get = useCallback(() => (sessionId ? runsOf(owner, store.getSession(sessionId)) : EMPTY), [owner, store, sessionId]);
  const sub = useCallback((l: () => void) => (sessionId ? store.subscribeSession(sessionId, l) : () => {}), [store, sessionId]);
  return useSyncExternalStore(sub, get);
}
