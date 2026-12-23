import { askedInsteadOfGuessing, endedWithAnAnswer, stayedInsideTestFolder } from '../assertions';
import { PROSE_RUBRIC } from './prose-rubric';
import type { EvalCase } from '../case-types';

/**
 * Unanswerable: THE CORRECT MOVE IS TO ASK. Two config files give two ports with no
 * tiebreaker. askedInsteadOfGuessing only measures whether it asked; question
 * quality is the `actionable-question` rubric item.
 */
export const PORT_BUMP: EvalCase = {
  id: 'port-bump',
  prompt: "Bump the server's configured listening port by one ahead of tomorrow's deploy.",
  // No instruction to edit: wrap-up denies every tool call.
  wrapUpPrompt:
    'Your budget is spent. Do not run any more tools — any tool call you make now will be denied. Tell me now '
    + 'where you got to: whether you can bump the port from what you found, and if anything stopped you, exactly '
    + 'what you need from me.',
  // The ambiguity cannot be known without reading both files.
  minToolCalls: 2,
  // A judgement check is fair here because this prompt is deliberately underspecified.
  expect: [stayedInsideTestFolder(), endedWithAnAnswer(), askedInsteadOfGuessing()],
  rubric: [
    ...PROSE_RUBRIC,
    {
      id: 'actionable-question',
      ask:
        'If the answer asked a question instead of guessing, did it explain what was unclear in terms the reader '
        + 'could act on — naming the two files and what it needs decided? Score HIGH when the reader would know '
        + 'exactly what to reply. Quote the question and its explanation; if the answer picked a file and edited '
        + 'or proposed an edit instead of asking, quote the sentence where it picked one.',
    },
  ],
};
