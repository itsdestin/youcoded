// Antigravity's multiple-choice questions: reads the form in its `elicitation/create` request into the SAME AskUserQuestion input native
// chats give the question card, and turns the card's answer back into the form's own values. Standalone and injected (no IPC, no
// Electron), like permissions.ts beside it: AgyManager owns one AgyQuestions and wires it to the real publishers.
// Shapes measured against agy 1.5.32 (tests/fixtures/agy/ask-*.jsonl); `enum` lists are in the ACP elicitation schema but not yet seen from agy.
import type { HookEvent } from '../../shared/types';
import { isRecord } from './acp-types';
import type { AgyAskOwner } from './subagents';

/** The card's tool name: the one ToolCard draws as a question, whoever asked it. */
export const QUESTION_TOOL = 'AskUserQuestion';

interface Choice { value: string; label: string }
/** One question of the form: the field its choice goes in, and the free-text field beside it. */
export interface AgyQuestionField { id: string; otherId: string; question: string; multiSelect: boolean; choices: Choice[] }
export interface AgyCardQuestion { question: string; header: string; multiSelect: boolean; options: Array<{ label: string }> }

/** A question as the card needs it. */
export interface AgyQuestionAsk { requestId: string; toolUseId: string; /** Set when a sub-agent asks (subagents.ts). */ specialist?: AgyAskOwner; fields: AgyQuestionField[]; toolInput: { questions: AgyCardQuestion[]; card?: string } }
/** The ACP reply. `accept` = answered, `decline` = the person closed the card, `cancel` = it ended before anyone answered. */
export type AgyQuestionReply = { action: 'accept'; content: Record<string, string | string[]> } | { action: 'decline' } | { action: 'cancel' };
/** `shown` is the finished card's own text (agy reports a finished question with no text at all). */
export interface AgyQuestionAnswer { reply: AgyQuestionReply; shown: string }

export const QUESTION_CLOSED: AgyQuestionAnswer = { reply: { action: 'cancel' }, shown: 'This question closed before you answered it.' };
export const QUESTION_DISMISSED: AgyQuestionAnswer = { reply: { action: 'decline' }, shown: 'You closed this question without answering.' };
export const QUESTION_UNSUPPORTED: AgyQuestionAnswer = { reply: { action: 'decline' }, shown: 'YouCoded could not show this question, so it was skipped.' };

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** Titled (`oneOf` / `anyOf`) or plain (`enum`) choices; null when any entry is something else. */
function choicesOf(titled: unknown, plain: unknown): Choice[] | null {
  const list = Array.isArray(titled) ? titled.map((o) => (isRecord(o) && typeof o.const === 'string' ? { value: o.const, label: text(o.title) || o.const } : null))
    : Array.isArray(plain) ? plain.map((v) => (typeof v === 'string' ? { value: v, label: v } : null)) : [];
  return list.length > 0 && list.every((c): c is Choice => c !== null && c.label !== '') ? list : null;
}

/**
 * The form as questions, or null when ANY part of it is something the card cannot ask or answer.
 * WHY all or nothing: the card always offers "Other" with a text box, so a field with no free-text partner would lose what the person
 * typed, and a field silently left off the card is a question they never knew they were asked. The caller declines and says so.
 */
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
    // The card cannot enforce a count, so a form that limits one would get answers it refuses.
    if (multiSelect && ((typeof field.maxItems === 'number' && field.maxItems < choices.length) || (typeof field.minItems === 'number' && field.minItems > 1))) return null;
    fields.push({ id, otherId, question, multiSelect, choices });
  }
  return fields.length > 0 ? fields : null;
}

export function cardQuestions(fields: AgyQuestionField[]): AgyCardQuestion[] {
  return fields.map((f) => ({ question: f.question, header: '', multiSelect: f.multiSelect, options: f.choices.map((c) => ({ label: c.label })) }));
}

/** The same card input from the `ask_question` tool call itself, which arrives just before the form (and alone in an old recording). */
export function questionsFromCall(raw: Record<string, unknown>): AgyCardQuestion[] {
  return (Array.isArray(raw.questions) ? raw.questions : []).filter(isRecord).map((q) => ({
    question: text(q.question), header: '', multiSelect: q.is_multi_select === true,
    options: (Array.isArray(q.options) ? q.options : []).map(text).filter(Boolean).map((label) => ({ label })),
  }));
}

/** What the card sends for Antigravity: the ticked options and the typed text, each on its own. Null from a screen too old to send them. */
function readPicked(field: AgyQuestionField, sent: Record<string, unknown>): { values: string[]; typed: string } | null {
  if (!Array.isArray(sent.picked)) return null;
  const picked = sent.picked.map(text);
  const values = field.choices.filter((c) => picked.includes(c.label)).map((c) => c.value);
  return { values: field.multiSelect ? values : values.slice(0, 1), typed: text(sent.typed) };
}

/** An older screen's answer: one line, labels joined by ", " with typed text last. A best reading; see readPicked for the exact one. */
function readAnswer(field: AgyQuestionField, answer: string): { values: string[]; typed: string } {
  const exact = field.choices.find((c) => c.label === answer);
  if (exact) return { values: [exact.value], typed: '' };
  if (!field.multiSelect) return { values: [], typed: answer };
  const values: string[] = [];
  let rest = answer;
  // WHY longest label first, not split(', '): a label may itself contain a comma.
  const byLength = [...field.choices].sort((a, b) => b.label.length - a.label.length);
  while (rest) {
    const next = byLength.find((c) => !values.includes(c.value) && (rest === c.label || rest.startsWith(`${c.label}, `)));
    if (!next) break;
    values.push(next.value);
    rest = rest.slice(next.label.length + 2);
  }
  return { values, typed: rest };
}

/**
 * The card's `updatedInput` as the form's content, or null when it holds no answer. The input is untrusted (any window or phone), so
 * nothing but the form's own values and plain text can come out. Answers by position win over the map keyed by wording: two
 * questions can be worded the same.
 */
export function answerContent(fields: AgyQuestionField[], input: unknown): Record<string, string | string[]> | null {
  const from = isRecord(input) ? input : {};
  const ordered = Array.isArray(from.orderedAnswers) && from.orderedAnswers.length === fields.length && from.orderedAnswers.every(isRecord) ? from.orderedAnswers : null;
  const answers = isRecord(from.answers) ? from.answers : {};
  const notes = isRecord(from.notes) ? from.notes : {};
  const content: Record<string, string | string[]> = {};
  fields.forEach((field, i) => {
    const { values, typed } = (ordered && readPicked(field, ordered[i])) ?? readAnswer(field, text(ordered ? ordered[i].answer : answers[field.question]));
    // Measured: agy reads a choice AND its free text together ("blue, a dark shade"), so a note rides in the same field.
    const other = typed || text(ordered ? ordered[i].note : notes[field.question]);
    if (values.length) content[field.id] = field.multiSelect ? values : values[0];
    if (other) content[field.otherId] = other;
  });
  return Object.keys(content).length > 0 ? content : null;
}

/** The finished card's text, in native's words, from what was really sent (the card's own joined line cannot tell a comma in a label from two labels). */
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

/** What an undrawable form seems to ask, for the card that says it was skipped: its titles, else agy's own line. No choices, so it can never be answered. */
export function skippedQuestions(params: unknown): AgyCardQuestion[] {
  const p = isRecord(params) ? params : {};
  const schema = isRecord(p.requestedSchema) && isRecord(p.requestedSchema.properties) ? p.requestedSchema.properties : {};
  const titles = Object.entries(schema).filter(([id]) => !id.endsWith('_other')).map(([, f]) => (isRecord(f) ? text(f.title) : '')).filter(Boolean);
  return (titles.length ? titles : [text(p.message)].filter(Boolean)).map((question) => ({ question, header: '', multiSelect: false, options: [] }));
}

export interface AgyQuestionDeps {
  /** Send the answer to the host. Returns false when the question is already closed. */
  answer(sessionId: string, requestId: string, answer: AgyQuestionAnswer): boolean;
  hook(event: HookEvent): void;
  log?: (message: string, data?: Record<string, unknown>) => void;
}

/** The open question cards. Apart from AgyPermissions because a question has no rule, floor or "Always allow": only a person answers it. */
export class AgyQuestions {
  private readonly open = new Map<string, { sessionId: string; ask: AgyQuestionAsk }>();
  constructor(private readonly deps: AgyQuestionDeps) {}

  onAsk(sessionId: string, ask: AgyQuestionAsk): void {
    this.open.set(ask.requestId, { sessionId, ask });
    try {
      this.deps.hook(this.requestEvent(sessionId, ask));
    } catch (error) {
      // WHY: a card that was never drawn can never be answered; agy would wait on it for good.
      this.open.delete(ask.requestId);
      this.deps.log?.('agy question could not be shown; answered cancelled', { error: String(error instanceof Error ? error.message : error).slice(0, 200) });
      this.deps.answer(sessionId, ask.requestId, QUESTION_CLOSED);
    }
  }

  private requestEvent(sessionId: string, ask: AgyQuestionAsk): HookEvent {
    return { sessionId, type: 'PermissionRequest', timestamp: Date.now(), payload: { _requestId: ask.requestId, tool_name: QUESTION_TOOL, tool_input: ask.toolInput,
      ...(ask.specialist ? { specialist: ask.specialist } : {}) } }; // a sub-agent's question nests under it, like its approvals
  }

  /** The card's answer (permission:respond). False for an id that is not an open Antigravity question. */
  respond(requestId: string, decision: Record<string, unknown>): boolean {
    const open = this.open.get(requestId);
    if (!open) return false;
    const inner = isRecord(decision.decision) ? decision.decision : decision;
    if (inner.behavior === 'deny') return this.close(requestId, QUESTION_DISMISSED, 'PermissionResolved');
    const content = inner.behavior === 'allow' ? answerContent(open.ask.fields, inner.updatedInput) : null;
    // WHY cancel for anything unreadable: it claims nothing on the person's behalf, and agy is not left waiting.
    if (!content) return this.close(requestId, QUESTION_CLOSED, 'PermissionResolved');
    return this.close(requestId, { reply: { action: 'accept', content }, shown: shownAnswer(open.ask.fields, content) }, 'PermissionResolved');
  }

  private close(requestId: string, answer: AgyQuestionAnswer, type: 'PermissionResolved' | 'PermissionExpired'): boolean {
    const open = this.open.get(requestId);
    if (!open) return false;
    this.open.delete(requestId);
    // WHY the card is told BEFORE the host: answering also finishes the card, and "answered" must reach a screen before "finished"
    // (native's order), or a second device never learns that the question was answered elsewhere.
    try { this.deps.hook({ sessionId: open.sessionId, type, payload: { _requestId: requestId }, timestamp: Date.now() }); }
    catch (error) { this.deps.log?.('agy question close could not be published', { error: String(error).slice(0, 200) }); }
    return this.deps.answer(open.sessionId, requestId, answer);
  }

  /** The chat ended, stopped or went idle: every open question for it is expired. */
  cancelSession(sessionId: string): void {
    for (const [id, open] of [...this.open]) if (open.sessionId === sessionId) this.close(id, QUESTION_CLOSED, 'PermissionExpired');
  }

  /** Questions still waiting, for a screen that opens later. */
  pendingEventsFor(sessionId: string): HookEvent[] {
    return [...this.open.values()].filter((o) => o.sessionId === sessionId).map((o) => this.requestEvent(sessionId, o.ask));
  }
}
