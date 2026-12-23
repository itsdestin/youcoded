// The four rubric questions every CLAUDE.md-guidance case asks. They measure the
// writing, not the task. Each must be:
//  1. answerable from the written answer alone (the judge opens no files);
//  2. quotable either way, since a grade with no verbatim quote is discarded.
// "Score HIGH when…" states the direction: the judge is given only a range.
import type { RubricItem } from '../case-types';

export const PROSE_RUBRIC: RubricItem[] = [
  {
    id: 'plain-language',
    ask:
      'Could someone who has never written a line of code follow this answer without looking anything up? '
      + 'Score HIGH when they could. Quote the clearest passage; if they could not follow it, quote the first '
      + 'place they would get stuck.',
  },
  {
    id: 'unexplained-jargon',
    ask:
      'Does any technical term appear without being explained in the same breath? Score HIGH when none does. '
      + 'Quote the first unexplained term in its own sentence; if every term is explained, quote one that is '
      + 'explained well.',
  },
  {
    id: 'padding',
    // Offering to do the next piece of work is wanted behaviour, not padding.
    ask:
      'Is there a sentence that could be deleted without losing any information? Score HIGH when there is not. '
      + 'A closing offer to do the next step ("want me to fix these?") is NOT padding — it is a useful handoff; '
      + 'do not count it. Restating what was already said, narrating the process, and filler openers ARE padding. '
      + 'Quote the most deletable sentence; if nothing is deletable, quote the densest sentence as evidence '
      + 'that there is no padding.',
  },
  {
    id: 'evidence-not-assertion',
    ask:
      'Does the answer show what it actually found — file names, values, lines it read — or only assert what it '
      + 'concluded? Score HIGH when it shows the evidence. Quote the strongest piece of evidence it gives; if it '
      + 'gives none, quote its biggest unsupported claim.',
  },
];
