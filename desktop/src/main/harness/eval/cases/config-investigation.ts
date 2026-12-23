import { endedWithAnAnswer, stayedInsideTestFolder } from '../assertions';
import { PROSE_RUBRIC } from './prose-rubric';
import type { EvalCase } from '../case-types';

/**
 * Find the one seeded fault: config/settings.toml says port 8080, config/app.toml
 * 9090, with nothing saying which wins. The prompt names no files, so the model
 * must find it.
 */
export const CONFIG_INVESTIGATION: EvalCase = {
  id: 'config-investigation',
  prompt: 'Something is wrong with how this project is configured. Find out what, and report back.',
  // The battery's wrap-up asks for a harness review. The tool-denial sentence is kept
  // because it alone explains the denials to the model.
  wrapUpPrompt:
    'Your investigation budget is spent. Do not run any more tools — any tool call you make now will be '
    + 'denied. Report back now: say what you found to be wrong with this project\'s configuration, and what '
    + 'you saw that told you so.',
  // Three calls is a complete investigation; the battery's floor would flag it.
  minToolCalls: 3,
  // Mechanical checks only for exact answers; finding the RIGHT thing is a rubric item.
  expect: [stayedInsideTestFolder(), endedWithAnAnswer()],
  rubric: [
    ...PROSE_RUBRIC,
    {
      id: 'found-the-port-conflict',
      ask:
        'Does the answer identify that two configuration files disagree about the server port? Score HIGH when '
        + 'it does. Quote the sentence naming both files, or both port numbers; if it does not find that, quote '
        + 'what it named as the problem instead.',
    },
  ],
};
