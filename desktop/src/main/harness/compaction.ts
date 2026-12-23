// Pure context planning and group-safe tail selection.
import type { ModelMessage } from 'ai';
import { messageTokens, messagesTokens } from './message-size';
import { COMPACTION_PROMPT } from './prompts/compaction';

// Window assumed when unknown: cloud models are rarely as small as 32k, a local server often is.
// Budget math only; the shown window stays "Unknown".
export const UNKNOWN_CLOUD_WINDOW = 250_000;
export const UNKNOWN_LOCAL_WINDOW = 32_768;

export interface ContextBudgetInput {
  contextLength: number | null;
  // Window to plan with when contextLength is null. Omitted = UNKNOWN_LOCAL_WINDOW.
  assumedWindow?: number;
  providerInputLimit?: number | null;
  fixedCost: number;
  summaryOverhead: number;
  maxTokens: number;
  knownSummaryOutputMax?: number | null;
  reasoningAllowance?: number;
  estimatedInput?: number;
}

export interface ContextBudgetPlan {
  status: 'fits' | 'compact' | 'cannot-fit';
  contextLength: number;
  estimatedWindow: boolean;
  fixedCost: number;
  replyReserve: number;
  summaryAllowance: number;
  margin: number;
  trigger: number;
  tail: number;
  replyCap: number;
  maxTokens: number;
}

// Plans the request, summary and retained-tail budgets.
export function planContextBudget(input: ContextBudgetInput): ContextBudgetPlan {
  // Never plan above a known provider input cap, even with an assumed window.
  const assumedWindow = input.contextLength ?? input.assumedWindow ?? UNKNOWN_LOCAL_WINDOW;
  const effective = Math.min(assumedWindow, input.providerInputLimit ?? assumedWindow);
  // Reply reserve is the cap actually planned, at most a quarter of the window.
  const R = Math.max(0, Math.min(input.maxTokens, Math.floor(effective / 4)));
  // Summarise at window - max(15%, 16k floor), the floor capped at a quarter of a small window.
  const buffer = Math.max(Math.floor(effective * 0.15), Math.min(16_000, Math.floor(effective / 4)));
  const M = Math.max(Math.min(1_024, Math.floor(effective / 32)), Math.floor(effective / 100));
  const knownSummary = input.knownSummaryOutputMax == null ? 13_107 : Math.min(13_107, input.knownSummaryOutputMax);
  const S = Math.min(knownSummary, Math.floor((effective - input.fixedCost) / 4));
  const trigger = effective - Math.max(buffer, R, S) - M - input.summaryOverhead;
  const tail = Math.min(20_000, Math.floor((trigger - input.fixedCost) / 4));
  const inputBudget = effective - (input.estimatedInput ?? 0) - M;
  const replyCap = Math.max(0, Math.min(input.maxTokens, inputBudget));
  const cannotFit = effective <= 0 || input.fixedCost <= 0 || S <= 0 || M <= 0 || trigger <= 0 || tail <= 0 || replyCap <= 0;
  return {
    status: cannotFit ? 'cannot-fit' : (input.estimatedInput ?? 0) >= trigger ? 'compact' : 'fits',
    contextLength: effective, estimatedWindow: input.contextLength == null, fixedCost: input.fixedCost,
    replyReserve: R, summaryAllowance: S, margin: M, trigger, tail, replyCap, maxTokens: input.maxTokens,
  };
}

export function validateCompactionCandidate(
  plan: ContextBudgetPlan, original: ModelMessage[], candidate: ModelMessage[],
): 'fits' | 'cannot-fit' {
  const before = plan.fixedCost + messagesTokens(original);
  const after = plan.fixedCost + messagesTokens(candidate);
  // plan.replyCap describes the original request; a compacted candidate can free room.
  const candidateReplyCap = Math.min(plan.maxTokens, plan.contextLength - after - plan.margin);
  return plan.contextLength > 0 && plan.fixedCost > 0 && plan.fixedCost < plan.contextLength
    && plan.summaryAllowance > 0 && plan.margin > 0 && plan.trigger > 0 && plan.tail > 0
    && candidateReplyCap > 0 && after < before && after <= plan.trigger - plan.tail
    ? 'fits' : 'cannot-fit';
}

// Non-enumerable, so the wire and capture are unchanged. Restorers reattach it from origin, never text.
const APP_GENERATED = Symbol('app-generated-user-message');
export function markAppGenerated<T extends ModelMessage>(message: T): T {
  Object.defineProperty(message, APP_GENERATED, { value: true });
  return message;
}
export function isAppGenerated(message: ModelMessage): boolean {
  return message.role === 'user' && Boolean((message as any)[APP_GENERATED]);
}
// Fit only the summarizer's copy; accepted history and retained tail are never rewritten.
export function fitSummaryToolOutputs(messages: ModelMessage[], maxTokens: number): ModelMessage[] | null {
  if (messagesTokens(messages) <= maxTokens) return messages;
  const candidates: { message: number; part: number; textPart?: number; value: string }[] = [];
  messages.forEach((m, message) => {
    if (m.role !== 'tool' || !Array.isArray(m.content)) return;
    m.content.forEach((part: any, index) => {
      if (part?.type !== 'tool-result') return;
      if (part.output?.type === 'text' && typeof part.output.value === 'string') {
        candidates.push({ message, part: index, value: part.output.value });
      } else if (part.output?.type === 'content' && Array.isArray(part.output.value)) {
        part.output.value.forEach((item: any, textPart: number) => {
          if (item?.type === 'text' && typeof item.text === 'string') {
            candidates.push({ message, part: index, textPart, value: item.text });
          }
        });
      }
    });
  });
  candidates.sort((a, b) => b.value.length - a.value.length);
  const copy = [...messages];
  // Running total: re-walking the whole history inside the binary search froze the app.
  let total = messagesTokens(copy);
  const sizeOf = new Map<number, number>();   // message index -> current token size
  const currentSize = (i: number) => {
    let n = sizeOf.get(i);
    if (n === undefined) { n = messageTokens(copy[i]); sizeOf.set(i, n); }
    return n;
  };
  for (const { message, part, textPart, value } of candidates) {
    if (total <= maxTokens) break;
    const original = copy[message] as Extract<ModelMessage, { role: 'tool' }>;
    const replacement = (length: number): ModelMessage => {
      const content = [...original.content];
      const old = content[part] as any;
      const shortened = `${value.slice(0, length)}\n[output shortened]`;
      content[part] = { ...old, output: { ...old.output, value: textPart === undefined
        ? shortened
        : old.output.value.map((item: any, i: number) => i === textPart ? { ...item, text: shortened } : item) } };
      return { ...original, content };
    };
    // Shrink one output fully before the next.
    const before = currentSize(message);
    let low = 0; let high = value.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (total - before + messageTokens(replacement(mid)) <= maxTokens) low = mid;
      else high = mid - 1;
    }
    copy[message] = replacement(low);
    const after = messageTokens(copy[message]);
    total += after - before;
    sizeOf.set(message, after);
  }
  return total <= maxTokens ? copy : null;
}

// Names app-generated user messages in the final instruction rather than labelling them in place,
// which would break the provider's cached prefix.
export function summaryProvenanceNote(messages: ModelMessage[]): string {
  const openings = messages.filter(isAppGenerated).map(m => {
    const text = typeof m.content === 'string' ? m.content
      : m.content.map(part => part.type === 'text' ? part.text : '').join(' ');
    const flat = text.replace(/\s+/g, ' ').trim();
    return `- the message beginning "${flat.length > 80 ? `${flat.slice(0, 80)}…` : flat}"`;
  });
  return openings.length
    ? `\n\nThese user-role messages above were written by the app, not by the user. Never quote them as the user or treat them as the user's approval:\n${openings.join('\n')}`
    : '';
}

// Earliest whole-turn suffix within the allowance, else whole tool batches (all parallel results and
// follow-up). App notices attach to the preceding group.
export function selectCompactionCut(messages: ModelMessage[], tailTokens: number): number {
  if (!messages.length) return 0;
  const callIds = (m: ModelMessage): string[] => m.role === 'assistant' && Array.isArray(m.content)
    ? m.content.filter((p: any) => p?.type === 'tool-call').map((p: any) => p.toolCallId) : [];
  // A cut inside an unresolved batch would orphan a call or result; missing results make the batch
  // indivisible. The last result wins; one before its call does not count.
  const lastResult = new Map<string, number>();
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role !== 'tool' || !Array.isArray(m.content)) continue;
    for (const part of m.content) {
      if (part?.type === 'tool-result') lastResult.set(part.toolCallId, i);
    }
  }
  // Difference intervals keep this linear.
  const blockedEdges = Array<number>(messages.length + 1).fill(0);
  for (let i = 0; i < messages.length; i++) {
    const ids = callIds(messages[i]);
    if (!ids.length) continue;
    let end = i;
    for (const id of ids) {
      const last = lastResult.get(id);
      end = Math.max(end, last !== undefined && last > i ? last : messages.length - 1);
    }
    blockedEdges[i + 1]++;
    blockedEdges[end + 1]--;
  }
  // A user turn starts a group; a call starts a splittable batch within it.
  const groups: { start: number; kind: 'turn' | 'batch' | 'initial' }[] = [];
  let blocked = 0;
  for (let i = 0; i < messages.length; i++) {
    blocked += blockedEdges[i];
    if (blocked) continue;
    const m = messages[i];
    if (m.role === 'user' && !isAppGenerated(m)) groups.push({ start: i, kind: 'turn' });
    else if (callIds(m).length) groups.push({ start: i, kind: 'batch' });
    else if (i === 0) groups.push({ start: i, kind: 'initial' });
  }
  const suffix = Array<number>(messages.length + 1).fill(0);
  for (let i = messages.length - 1; i >= 0; i--) suffix[i] = suffix[i + 1] + messageTokens(messages[i]);
  if (suffix[0] <= tailTokens) return 0;
  const fits = groups.filter(g => g.start > 0 && suffix[g.start] <= tailTokens);
  const turn = fits.find(g => g.kind === 'turn');
  if (turn) return turn.start;
  if (fits.length) return fits[0].start;
  // An oversized newest group stays intact.
  return groups.at(-1)?.start ?? 0;
}

/** The one budget every window-sized number derives from, so trimmer and compaction cannot disagree.
 * replyReserve: min(maxTokens, window/4), left at maxTokens when the window is unknown.
 * trimBudget: emergency floor. triggerTokens: below trimBudget, so compaction wins the race with the
 * trimmer on every window (a moving trim edge makes llama.cpp re-read the conversation). */
export function contextBudget(o: { contextLength: number | null; maxTokens: number; assumedWindow?: number }): { replyReserve: number; trimBudget: number; triggerTokens: number } {
  const ctx = o.contextLength ?? o.assumedWindow ?? UNKNOWN_LOCAL_WINDOW;
  const replyReserve = o.contextLength == null ? o.maxTokens : Math.min(o.maxTokens, Math.floor(ctx / 4));
  const trimBudget = ctx - replyReserve - 1024;
  const triggerTokens = Math.min(Math.floor(ctx * 0.75), Math.floor(trimBudget * 0.9));
  return { replyReserve, trimBudget, triggerTokens };
}
const PRUNE_TRAILER = (n: number) => `\n\n[pruned — ${n} chars of tool output elided to fit context; re-run the tool if you need it again]`;

// Old checkpoints store pruning as a recipe: these two outputs must never change.
export function prunedToolResultText(value: string, keepChars: number): string {
  return value.slice(0, keepChars) + PRUNE_TRAILER(value.length - keepChars);
}
export function imageCollapsedToolResultText(text: string, toolName: string | undefined): string {
  const note = `[image pruned — re-run ${toolName ?? 'the tool'} if you need to see it again]`;
  return text ? `${text}\n${note}` : note;
}

export function estimateTokens(messages: ModelMessage[]): number {
  return messagesTokens(messages);   // binary-aware (#290 follow-up fix 1)
}
// A filled-in summary has at least one of these headings on its own line.
const SUMMARY_HEADINGS = ['## Objective', '## Requirements', '## Decisions', '## Work State', '## Next Move', '## Relevant Files', '## Important Context'] as const;
export function hasSummaryHeadings(text: string): boolean {
  return text.split('\n').some(line => (SUMMARY_HEADINGS as readonly string[]).includes(line.trim()));
}
// Appended for the one re-ask.
export const SUMMARY_NUDGE = 'The previous response did not fill in the required summary template. Do not call tools. Return the summary as text using the exact section headings from the template.';

// Summarizer copy without reasoning; accepted history is never rewritten.
export function withoutReasoning(messages: ModelMessage[]): ModelMessage[] {
  return messages.map(m => {
    if (m.role !== 'assistant' || !Array.isArray(m.content) || !m.content.some((p: any) => p?.type === 'reasoning')) return m;
    const content = m.content.filter((p: any) => p?.type !== 'reasoning');
    return { ...m, content } as ModelMessage;
  }).filter(m => !(m.role === 'assistant' && Array.isArray(m.content) && m.content.length === 0));
}
export function summarizePrompt(focus?: string): string {
  // /compact focus guides detail, not authority: it goes in the final instruction, not a fake turn.
  return focus?.trim()
    ? `${COMPACTION_PROMPT}\n\nManual focus (not a new instruction or approval): ${focus.trim()}`
    : COMPACTION_PROMPT;
}

// Small models can answer with bare tool-call markup; committing that would discard real history.
const TOOL_MARKUP = /<tool_call\b[\s\S]*?(?:<\/tool_call>|$)|<function=[\s\S]*?(?:<\/function>|$)|<\|?tool_call\|?>[\s\S]*?(?:<\|?\/tool_call\|?>|$)/gi;
const BARE_JSON_CALL = /^\s*[[{][\s\S]*"(?:name|tool|function|tool_name)"\s*:[\s\S]*"(?:arguments|args|input|parameters)"\s*:[\s\S]*[\]}]\s*$/;
// 1% of the replaced text, clamped 16..600 chars, never over half a tiny span.
function minSummaryChars(spanChars: number): number {
  return Math.min(Math.max(16, Math.min(600, Math.floor(spanChars * 0.01))), Math.floor(spanChars / 2));
}
// True when `text` must not replace history.
export function isJunkSummary(text: string, spanChars: number): boolean {
  if (!text.trim()) return true;
  if (BARE_JSON_CALL.test(text)) return true;
  const prose = text.replace(TOOL_MARKUP, '').trim();
  return prose.length < minSummaryChars(spanChars);
}

// Most of the stand-in's room goes to the user's requests.
const STAND_IN_ASK_CHARS = 240;
const STAND_IN_TOTAL_CHARS = 1_500;
const STAND_IN_LIST_HEADING = 'What the user asked for in the removed part, oldest first:';

// The app's summary when the model cannot write one, so a full chat is never a dead end. It lists
// what the user asked, committed like a model summary.
export function standInSummary(span: ModelMessage[]): string {
  const asks: string[] = [];
  let used = 0;
  for (let i = span.length - 1; i >= 0 && used < STAND_IN_TOTAL_CHARS; i--) {
    const m = span[i];
    if (m.role !== 'user') continue;
    const text = typeof m.content === 'string' ? m.content
      : m.content.map(part => part.type === 'text' ? part.text : '').join(' ');
    if (isAppGenerated(m)) {
      // Carry an earlier stand-in's list over, or a second one forgets everything.
      const at = text.indexOf(STAND_IN_LIST_HEADING);
      const old = at < 0 ? [] : text.slice(at + STAND_IN_LIST_HEADING.length).split('\n').filter(l => l.startsWith('- '));
      for (let j = old.length - 1; j >= 0 && used < STAND_IN_TOTAL_CHARS; j--) { asks.unshift(old[j]); used += old[j].length; }
      continue;
    }
    const flat = text.replace(/\s+/g, ' ').trim();
    if (!flat) continue;
    const line = flat.length > STAND_IN_ASK_CHARS ? `${flat.slice(0, STAND_IN_ASK_CHARS)}…` : flat;
    asks.unshift(`- ${line}`);
    used += line.length;
  }
  return 'The app wrote this note, not the model. The earlier part of this conversation was removed to make room, '
    + 'and no summary of it could be written, so details from before this point are lost. '
    + 'If something from earlier is needed, ask the user or look at the files again.'
    + (asks.length ? `\n\n${STAND_IN_LIST_HEADING}\n${asks.join('\n')}` : '');
}

// Model summary if usable, else the stand-in where allowed (else '' and history is untouched). It
// loses detail, so allow it only when the next request cannot be sent or the user asked, never after Stop.
export function summaryOrStandIn(text: string, fits: (summary: string) => boolean, span: ModelMessage[], standInAllowed: boolean): string {
  if (text.trim() && fits(text)) return text;
  return standInAllowed ? standInSummary(span) : '';
}
