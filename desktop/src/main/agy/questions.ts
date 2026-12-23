// agy's multiple-choice form (`elicitation/create`) as the AskUserQuestion card's input, and the answer back.
// `enum` lists are in the ACP schema but not yet seen from agy.
import type { HookEvent } from '../../shared/types';
import { isRecord } from './acp-types';
import type { AgyAskOwner } from './subagents';
import { failureKind } from './helpers';

/** The card's tool name: the one ToolCard draws as a question, whoever asked it. */
export const QUESTION_TOOL = 'AskUserQuestion';

interface Choice { value: string; label: string }
/** `otherId` is the free-text field beside `id`. */
export interface AgyQuestionField { id: string; otherId: string; question: string; multiSelect: boolean; choices: Choice[] }
export interface AgyCardQuestion { question: string; header: string; multiSelect: boolean; options: Array<{ label: string }> }

/** A question as the card needs it. */
export interface AgyQuestionAsk { requestId: string; toolUseId: string; /** Set when a sub-agent asks (subagents.ts). */ specialist?: AgyAskOwner; fields: AgyQuestionField[]; toolInput: { questions: AgyCardQuestion[]; card?: string } }
/** The ACP reply. `accept` = answered, `decline` = the person closed the card, `cancel` = it ended before anyone answered. */
export type AgyQuestionReply = { action: 'accept'; content: Record<string, string | string[]> } | { action: 'decline' } | { action: 'cancel' };
/** `shown` is the finished card's text (agy's has none). */
export interface AgyQuestionAnswer { reply: AgyQuestionReply; shown: string }

export const QUESTION_CLOSED: AgyQuestionAnswer = { reply: { action: 'cancel' }, shown: 'This question closed before you answered it.' };
export const QUESTION_DISMISSED: AgyQuestionAnswer = { reply: { action: 'decline' }, shown: 'You closed this question without answering.' };
export const QUESTION_UNSUPPORTED: AgyQuestionAnswer = { reply: { action: 'decline' }, shown: 'YouCoded could not show this question, so it was skipped.' };

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** `oneOf`/`anyOf` or `enum`; null when any entry is something else. */
function choicesOf(titled: unknown, plain: unknown): Choice[] | null {
  const list = Array.isArray(titled) ? titled.map((o) => (isRecord(o) && typeof o.const === 'string' ? { value: o.const, label: text(o.title) || o.const } : null))
    : Array.isArray(plain) ? plain.map((v) => (typeof v === 'string' ? { value: v, label: v } : null)) : [];
  return list.length > 0 && list.every((c): c is Choice => c !== null && c.label !== '') ? list : null;
}

/** Null when ANY part cannot be asked: the card always offers "Other", and a dropped field is a question never seen. */
export function parseQuestionForm(params: unknown): AgyQuestionField[] | null {
  if (!isRecord(params) || params.mode !== 'form' || !isRecord(params.requestedSchema) || !isRecord(params.requestedSchema.properties)) return null;
  const properties = params.requestedSchema.properties;
  const fields: AgyQuestionField[] = [];
  for (const [id, field] of Object.entries(properties)) {
    if (!isRecord(field)) return null;
    if (id.endsWith('_other') && field.type === 'string' && isRecord(properties[id.slice(0, -'_other'.length)])) continue; // read with its question
    const otherId = `${id}_other`;
    const other = properties[otherId];
    const question = text(field.title);
    if (!isRecord(other) || other.type !== 'string' || question === '') return null;
    const multiSelect = field.type === 'array';
    if (!multiSelect && field.type !== 'string') return null;
    const items = multiSelect ? field.items : field;
    const choices = isRecord(items) ? choicesOf(multiSelect ? items.anyOf : items.oneOf, items.enum) : null;
    if (!choices) return null;
    // The card cannot enforce a count limit.
    if (multiSelect && ((typeof field.maxItems === 'number' && field.maxItems < choices.length) || (typeof field.minItems === 'number' && field.minItems > 1))) return null;
    fields.push({ id, otherId, question, multiSelect, choices });
  }
  return fields.length > 0 ? fields : null;
}

export function cardQuestions(fields: AgyQuestionField[]): AgyCardQuestion[] {
  return fields.map((f) => ({ question: f.question, header: '', multiSelect: f.multiSelect, options: f.choices.map((c) => ({ label: c.label })) }));
}

/** The same input from the `ask_question` call, which precedes the form. */
export function questionsFromCall(raw: Record<string, unknown>): AgyCardQuestion[] {
  return (Array.isArray(raw.questions) ? raw.questions : []).filter(isRecord).map((q) => ({
    question: text(q.question), header: '', multiSelect: q.is_multi_select === true,
    options: (Array.isArray(q.options) ? q.options : []).map(text).filter(Boolean).map((label) => ({ label })),
  }));
}

/** Null from a screen too old to send them. */
function readPicked(field: AgyQuestionField, sent: Record<string, unknown>): { values: string[]; typed: string } | null {
  if (!Array.isArray(sent.picked)) return null;
  const picked = sent.picked.map(text);
  const values = field.choices.filter((c) => picked.includes(c.label)).map((c) => c.value);
  return { values: field.multiSelect ? values : values.slice(0, 1), typed: text(sent.typed) };
}

/** An older screen's answer: one line, labels joined by ", ", typed text last. */
function readAnswer(field: AgyQuestionField, answer: string): { values: string[]; typed: string } {
  const exact = field.choices.find((c) => c.label === answer);
  if (exact) return { values: [exact.value], typed: '' };
  if (!field.multiSelect) return { values: [], typed: answer };
  const values: string[] = [];
  let rest = answer;
  // Longest label first: a label may contain a comma.
  const byLength = [...field.choices].sort((a, b) => b.label.length - a.label.length);
  while (rest) {
    const next = byLength.find((c) => !values.includes(c.value) && (rest === c.label || rest.startsWith(`${c.label}, `)));
    if (!next) break;
    values.push(next.value);
    rest = rest.slice(next.label.length + 2);
  }
  return { values, typed: rest };
}

/** Input is untrusted (any window or phone): only the form's values and plain text come out. Positions beat wording, which may
 *  repeat. */
export function answerContent(fields: AgyQuestionField[], input: unknown): Record<string, string | string[]> | null {
  const from = isRecord(input) ? input : {};
  const ordered = Array.isArray(from.orderedAnswers) && from.orderedAnswers.length === fields.length && from.orderedAnswers.every(isRecord) ? from.orderedAnswers : null;
  const answers = isRecord(from.answers) ? from.answers : {};
  const notes = isRecord(from.notes) ? from.notes : {};
  const content: Record<string, string | string[]> = {};
  fields.forEach((field, i) => {
    const { values, typed } = (ordered && readPicked(field, ordered[i])) ?? readAnswer(field, text(ordered ? ordered[i].answer : answers[field.question]));
    // agy reads a choice and its free text together.
    const other = typed || text(ordered ? ordered[i].note : notes[field.question]);
    if (values.length) content[field.id] = field.multiSelect ? values : values[0];
    if (other) content[field.otherId] = other;
  });
  return Object.keys(content).length > 0 ? content : null;
}

/** Built from what was sent, which keeps commas in labels unambiguous. */
export function shownAnswer(fields: AgyQuestionField[], content: Record<string, string | string[]>): string {
  const lines = fields.map((f) => {
    const values = [content[f.id] ?? []].flat();
    const labels = f.choices.filter((c) => values.includes(c.value)).map((c) => c.label);
    const typed = content[f.otherId];
    const picked = labels.join(labels.some((l) => l.includes(',')) ? '; ' : ', ');
    if (!picked) return `Q: ${f.question}\nA${typed ? ` (the user typed their own answer): ${typed}` : ': (no answer)'}`;
    return `Q: ${f.question}\nA: ${picked}${typed ? `\nNote from the user: ${typed}` : ''}`;
  });
  return `The user answered:\n\n${lines.join('\n\n')}`;
}

/** For the "skipped" card: no choices, so never answerable. */
export function skippedQuestions(params: unknown): AgyCardQuestion[] {
  const p = isRecord(params) ? params : {};
  const schema = isRecord(p.requestedSchema) && isRecord(p.requestedSchema.properties) ? p.requestedSchema.properties : {};
  const titles = Object.entries(schema).filter(([id]) => !id.endsWith('_other')).map(([, f]) => (isRecord(f) ? text(f.title) : '')).filter(Boolean);
  return (titles.length ? titles : [text(p.message)].filter(Boolean)).map((question) => ({ question, header: '', multiSelect: false, options: [] }));
}

export interface AgyQuestionDeps {
  /** False when already closed. */
  answer(sessionId: string, requestId: string, answer: AgyQuestionAnswer): boolean;
  hook(event: HookEvent): void;
  log?: (message: string, data?: Record<string, unknown>) => void;
}

/** Apart from AgyPermissions: a question has no rule or floor; only a person answers. */
export class AgyQuestions {
  private readonly open = new Map<string, { sessionId: string; ask: AgyQuestionAsk }>();
  constructor(private readonly deps: AgyQuestionDeps) {}

  onAsk(sessionId: string, ask: AgyQuestionAsk): void {
    this.open.set(ask.requestId, { sessionId, ask });
    try {
      this.deps.hook(this.requestEvent(sessionId, ask));
    } catch (error) {
      // A card never drawn can never be answered.
      this.open.delete(ask.requestId);
      this.deps.log?.('agy question could not be shown; answered cancelled', { error: failureKind(error) });
      this.deps.answer(sessionId, ask.requestId, QUESTION_CLOSED);
    }
  }

  private requestEvent(sessionId: string, ask: AgyQuestionAsk): HookEvent {
    return { sessionId, type: 'PermissionRequest', timestamp: Date.now(), payload: { _requestId: ask.requestId, tool_name: QUESTION_TOOL, tool_input: ask.toolInput,
      ...(ask.specialist ? { specialist: ask.specialist } : {}) } }; // a sub-agent's question nests under it, like its approvals
  }

  /** False for an id that is not an open agy question. */
  respond(requestId: string, decision: Record<string, unknown>): boolean {
    const open = this.open.get(requestId);
    if (!open) return false;
    const inner = isRecord(decision.decision) ? decision.decision : decision;
    if (inner.behavior === 'deny') return this.close(requestId, QUESTION_DISMISSED, 'PermissionResolved');
    const content = inner.behavior === 'allow' ? answerContent(open.ask.fields, inner.updatedInput) : null;
    // Unreadable = cancel: claims nothing for the person.
    if (!content) return this.close(requestId, QUESTION_CLOSED, 'PermissionResolved');
    return this.close(requestId, { reply: { action: 'accept', content }, shown: shownAnswer(open.ask.fields, content) }, 'PermissionResolved');
  }

  private close(requestId: string, answer: AgyQuestionAnswer, type: 'PermissionResolved' | 'PermissionExpired'): boolean {
    const open = this.open.get(requestId);
    if (!open) return false;
    this.open.delete(requestId);
    // Card before host, so "answered" reaches screens before "finished".
    try { this.deps.hook({ sessionId: open.sessionId, type, payload: { _requestId: requestId }, timestamp: Date.now() }); }
    catch (error) { this.deps.log?.('agy question close could not be published', { error: failureKind(error) }); }
    return this.deps.answer(open.sessionId, requestId, answer);
  }

  cancelSession(sessionId: string): void {
    for (const [id, open] of [...this.open]) if (open.sessionId === sessionId) this.close(id, QUESTION_CLOSED, 'PermissionExpired');
  }

  /** Questions still waiting, for a screen that opens later. */
  pendingEventsFor(sessionId: string): HookEvent[] {
    return [...this.open.values()].filter((o) => o.sessionId === sessionId).map((o) => this.requestEvent(sessionId, o.ask));
  }
}
