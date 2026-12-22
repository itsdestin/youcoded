// One evaluation task with its checks and rubric items. CaseRun is re-exported:
// import it from here.
import type { CaseRun } from './run-case';
export type { CaseRun };

export type CheckState = 'passed' | 'failed' | 'never-ran';

export interface CheckResult {
  id: string;
  state: CheckState;
  detail: string;
}

export interface Check {
  id: string;
  run(run: CaseRun): CheckResult;
}

export interface RubricItem {
  id: string;
  ask: string;
}

export interface EvalCase {
  id: string;
  prompt: string;
  wrapUpPrompt: string;
  /** Minimum tool calls for the task to count as attempted. */
  minToolCalls: number;
  expect: Check[];
  rubric: RubricItem[];
}
