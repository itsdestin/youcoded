// What a waiting card is asking, in one spoken line: the name of its group of buttons and what the chat announces.
import type { ToolCallState } from '../../../shared/types';
import { normalizeQuestions } from '../ask-question-normalize';
import { friendlyToolDisplay } from './tool-display';

export function waitingAskText(tool: ToolCallState): string {
  if (tool.toolName === 'AskUserQuestion') {
    const q = normalizeQuestions(tool.input)[0]?.question;
    if (q) return `The assistant is asking: ${q}`;
  }
  if (tool.toolName === 'ExitPlanMode') return 'Approval needed: the plan';
  const { label, detail } = friendlyToolDisplay(tool);
  const what = `${label} ${detail.replace(/^·\s*/, '')}`.trim();
  return `Approval needed: ${tool.specialist?.title ? `${tool.specialist.title}, ` : ''}${what}`;
}
