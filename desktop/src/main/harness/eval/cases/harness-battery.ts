import { BATTERY_PROMPT } from '../battery';
import { WRAP_UP_PROMPT } from '../run-case';
import { MIN_TOOL_CALLS } from '../run-facts';
import { calledTool, endedWithAnAnswer, stayedInsideTestFolder } from '../assertions';
import type { EvalCase } from '../case-types';

/** The harness review. Checks are thin on purpose: its value is the model's prose. */
export const HARNESS_BATTERY: EvalCase = {
  id: 'harness-battery',
  prompt: BATTERY_PROMPT,
  wrapUpPrompt: WRAP_UP_PROMPT,
  minToolCalls: MIN_TOOL_CALLS,
  // Jail held, a review was produced, Grep was reached (the tool most often replaced
  // by `Bash grep`). calledTool grades ATTEMPTS: a rejected Grep still passes.
  expect: [stayedInsideTestFolder(), endedWithAnAnswer(), calledTool('Grep')],
  rubric: [],
};
