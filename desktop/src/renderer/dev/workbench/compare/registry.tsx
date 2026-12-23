// The candidate designs a review deck or the comparison view can show. Add a surface while a design
// round is open and remove it when the feature merges. Candidates are built from the real
// components and tokens; only the arrangement under comparison is new code.
import type { ComponentType } from 'react';
import type { CompareSurface } from './types';
import * as D from '../mockups/ChatCardDesigns';

const surface = (id: string, label: string, question: string, all: Array<[string, string, ComponentType]>): CompareSurface => ({
  id, label, question, frame: 'canvas', paneWidth: 640,
  rounds: [{ n: 1, candidates: all.map(([cid, name, C]) => ({ id: cid, label: name, render: () => <C /> })) }],
});

export const COMPARE_SURFACES: CompareSurface[] = [
  surface('card-ask', 'Approval cards', 'What do you see before you press Yes?', [['sentence', 'Sentence, then details', D.AskSentence], ['steps', 'List of steps', D.AskSteps], ['command', 'Command first', D.AskCommand]]),
  surface('card-steps', 'Finished steps', 'How is finished work shown?', [['line', 'One line', D.StepsLine], ['timeline', 'Timeline', D.StepsTimeline], ['results', 'Results first', D.StepsResults]]),
  surface('card-question', 'Questions and startup menus', 'How do you answer a question?', [['tap', 'Press to answer', D.QuestionTap], ['steps', 'One at a time', D.QuestionSteps], ['tiles', 'Side by side', D.QuestionTiles]]),
  surface('card-words', 'Who writes the line', 'Where do the words come from?', [['app', 'App first', D.WordsApp], ['assistant', 'Assistant only', D.WordsAssistant], ['ai', 'Second AI', D.WordsAi]]),
  surface('card-buttons', 'Approval buttons', 'Which buttons does every approval have?', [['reason', 'Same buttons, plus a reason', D.ButtonsReason], ['plain', 'Same buttons', D.ButtonsPlain], ['menu', 'One button with a menu', D.ButtonsMenu]]),
];
