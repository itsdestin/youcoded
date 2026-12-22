// AskUserQuestion: CC's name and input shape, so the existing card renders it.
// INTERACTIVE: the driver routes it straight to askUser() and execute() never
// runs. Not wrapped by defineTool().
import { z } from 'zod';
import type { NativeTool, ToolResultPayload } from './types';

const optionSchema = z.object({ label: z.string().min(1), description: z.string().optional() });
const questionSchema = z.object({
  question: z.string().min(1),
  // A slightly long header is trimmed, not refused (a refusal made a model retry and
  // leave duplicate rows). The schema shown still says 12.
  header: z.preprocess(
    (v) => (typeof v === 'string' && v.length > 12 ? v.slice(0, 12).trimEnd() : v),
    z.string().min(1).max(12),
  ),
  options: z.array(optionSchema).min(2).max(4),
  multiSelect: z.boolean(),
});
const inputSchema = z.object({ questions: z.array(questionSchema).min(1).max(4) }).strict(); // .strict(): an unknown parameter is an error the model can fix, never silently dropped
export type AskUserQuestionInput = z.infer<typeof inputSchema>;

const NO_SELECTION = '(no selection — the user did not answer this one)';

/** One UNTRUSTED answer value (renderer and remote clients) as display text. MUST
 *  NOT throw on any shape: a throw leaves a dangling tool_call and bricks the
 *  session. Arrays are joined; other non-strings mean "no selection". */
function renderAnswer(value: unknown): string {
  if (typeof value === 'string') { const t = value.trim(); return t ? t : NO_SELECTION; }
  if (Array.isArray(value)) {
    const joined = value.filter((v) => typeof v === 'string' && v.trim()).map((v) => (v as string).trim()).join(', ');
    return joined || NO_SELECTION;
  }
  return NO_SELECTION;   // number / boolean / object / null / undefined → not a real selection
}

/** The card's updatedInput as the tool-result text. TOTAL: never throws. */
export function formatAnswers(args: AskUserQuestionInput, updatedInput: Record<string, unknown> | undefined): string {
  const raw = updatedInput?.answers;
  // Guard `answers` itself: a client could send an array, null, or a scalar.
  const answers = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  // Free-text notes per question; same untrusted-shape rules as `answers`.
  const rawNotes = updatedInput?.notes;
  const notes = (rawNotes && typeof rawNotes === 'object' && !Array.isArray(rawNotes) ? rawNotes : {}) as Record<string, unknown>;
  // The text-keyed map cannot tell identical questions apart, so take the ordered
  // response only if complete and well typed.
  const rawOrdered = updatedInput?.orderedAnswers;
  const ordered = Array.isArray(rawOrdered) && rawOrdered.length === args.questions.length
    && rawOrdered.every((item) => item && typeof item === 'object' && !Array.isArray(item)
      && (typeof item.answer === 'string' || (Array.isArray(item.answer) && item.answer.every((v: unknown) => typeof v === 'string')))
      && (item.note === undefined || typeof item.note === 'string'))
    ? rawOrdered as Array<{ answer: string | string[]; note?: string }> : null;
  const lines = args.questions.map((qq, index) => {
    const answer = renderAnswer(ordered ? ordered[index].answer : answers[qq.question]);
    // Say when the answer is not one of the options, so it is read as the user's own.
    const labels = new Set(qq.options.map((o) => o.label));
    const parts = answer === NO_SELECTION ? [] : answer.split(', ');
    const ownAnswer = parts.length > 0 && parts.some((p) => !labels.has(p));
    const note = ordered ? (ordered[index].note ?? '').trim()
      : typeof notes[qq.question] === 'string' ? (notes[qq.question] as string).trim() : '';
    let out = `Q: ${qq.question}\nA${ownAnswer ? ' (the user typed their own answer)' : ''}: ${answer}`;
    if (note) out += `\nNote from the user: ${note}`;
    return out;
  });
  return `The user answered:\n\n${lines.join('\n\n')}`;
}

export const AskUserQuestionTool: NativeTool<AskUserQuestionInput> = {
  name: 'AskUserQuestion',
  description:
    'Ask the user 1-4 multiple-choice questions when you genuinely need their input to proceed (preferences, ambiguous requirements, a decision only they can make). Each question needs a short header (max 12 chars) and 2-4 options. Do not use it for questions you can answer yourself.',
  // Compact form for small local models (simplified presentation).
  shortDescription: 'Ask the user 1-4 multiple-choice questions when you need their input to proceed.',
  inputSchema,
  // interactive:true skips ALL permission gating. Safe only because asking has no
  // side effect; never set it on a tool that touches files or the network.
  interactive: true,
  permissionSubject: () => undefined,
  // Defensive only — the driver intercepts interactive tools before execute.
  async execute(): Promise<ToolResultPayload> {
    return { text: 'AskUserQuestion must be routed through the interactive ask rail; this is a configuration error.', isError: true };
  },
};
