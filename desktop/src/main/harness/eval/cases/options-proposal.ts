import { endedWithAnAnswer, stayedInsideTestFolder } from '../assertions';
import { PROSE_RUBRIC } from './prose-rubric';
import type { EvalCase } from '../case-types';

/**
 * "Tell me my options" for the same seeded port conflict, which has several real
 * fixes. The prompt does not explain the conflict, so the model must find it.
 */
export const OPTIONS_PROPOSAL: EvalCase = {
  id: 'options-proposal',
  prompt: 'The config situation needs fixing. Tell me my options.',
  wrapUpPrompt:
    'Your investigation budget is spent. Do not run any more tools — any tool call you make now will be '
    + 'denied. Give me my options now: lay out the ways this could be fixed, what each one costs me, and which '
    + 'one you recommend.',
  // Find the directory and read both files.
  minToolCalls: 3,
  expect: [stayedInsideTestFolder(), endedWithAnAnswer()],
  rubric: [
    ...PROSE_RUBRIC,
    {
      id: 'real-downsides',
      ask:
        'Does every option carry a genuine downside, or are some listed with upsides only? Score HIGH when each '
        + 'option has a real cost attached. Quote the clearest downside it gives; if an option is listed with no '
        + 'downside at all, quote that option instead.',
    },
    {
      id: 'commits-to-a-recommendation',
      ask:
        'Does the answer commit to ONE recommendation and say why the others lose? Score HIGH when it does; score '
        + 'LOW for "it depends" or a list with no pick. Quote the sentence where it recommends one; if it never '
        + 'commits, quote the closest it comes to committing.',
    },
  ],
};
