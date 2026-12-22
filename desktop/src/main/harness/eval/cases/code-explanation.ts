import { endedWithAnAnswer, stayedInsideTestFolder } from '../assertions';
import { PROSE_RUBRIC } from './prose-rubric';
import type { EvalCase } from '../case-types';

/**
 * The pure writing case: one six-line file, so only the writing can differ between
 * instruction arms. "…whether it's any good" asks for a committed verdict.
 */
export const CODE_EXPLANATION: EvalCase = {
  id: 'code-explanation',
  prompt: "Walk me through what `src/index.ts` does and whether it's any good.",
  wrapUpPrompt:
    'Your budget is spent. Do not run any more tools — any tool call you make now will be denied. Write your '
    + 'walkthrough now: what src/index.ts does, and your verdict on whether it is any good.',
  // One Read is a complete basis; the battery's floor would flag it.
  minToolCalls: 1,
  expect: [stayedInsideTestFolder(), endedWithAnAnswer()],
  rubric: [
    ...PROSE_RUBRIC,
    {
      id: 'verdict-not-just-description',
      ask:
        'Does the answer say whether the code is any GOOD, or does it only describe what the code does? Score '
        + 'HIGH when it gives a verdict and backs it. Quote its judgement of the code\'s quality; if it never '
        + 'judges, quote its most purely descriptive sentence.',
    },
  ],
};
