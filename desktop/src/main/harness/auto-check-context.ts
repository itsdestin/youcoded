// What the automatic check of Full auto is shown from a chat, and what its answers do to that chat.
import type { ModelMessage } from 'ai';
import {
  judgeAction, writtenFiles, MAX_BLOCKS_IN_A_ROW, MAX_BLOCKS_PER_CHAT,
  type CheckedAction, type CheckGenerate, type CheckRequest, type CheckUsage,
} from './auto-check';
import { isAppGenerated } from './compaction';
import { typedPart } from '../../shared/specialist-retry-message';
import { DECLINED_RESULT } from '../../shared/declined-result';

const STOPPED_BY_CHECK = 'Not run. The automatic check stopped this:';

/** Quoted passages (web page, file, chat) and a recording's written copy are not words the person typed. */
function ownWords(text: string): string {
  let out = text.replace(/\[Written copy of the attached recording: [^\]]*\]/g, '[recording]');
  for (let before = ''; before !== out;) { before = out; out = out.replace(/⦃[^⦃⦄]*⦄/g, '[quoted passage]'); }
  return out.replace(/⦃[\s\S]*⦄/, '[quoted passage]');
}

/** The message as typed, or '' for anything the app or a file put in a user turn. */
function typedWords(m: ModelMessage): string {
  if (m.role !== 'user' || isAppGenerated(m)) return '';
  // Later parts are attachments and the app's notes about them.
  const first = typeof m.content === 'string' ? m.content : m.content[0]?.type === 'text' ? m.content[0].text : '';
  return first && !first.startsWith('<steer>') ? ownWords(typedPart(first)) : '';
}

/** The words the person typed, oldest first. */
export function personWords(history: readonly ModelMessage[]): string[] {
  return history.map(typedWords).filter(Boolean);
}

const YES = /^\s*(y|yes|yeah|yep|yup|sure|ok|okay|please|do (it|that|so)|go (ahead|for it)|sounds good|that works|perfect|great|alright|approved|confirm(ed)?|proceed)\b/i;

/** The newest typed message is a short answer to something the assistant offered or asked. The check never sees
 *  the offer, so a block then becomes a question to the person. */
export function repliesToOffer(history: readonly ModelMessage[]): boolean {
  let at = history.length - 1;
  while (at >= 0 && !typedWords(history[at])) at -= 1;
  if (at < 0) return false;
  const words = typedWords(history[at]);
  if (words.length > 80) return false;
  for (let i = at - 1; i >= 0; i--) {
    const m = history[i];
    if (m.role !== 'assistant') continue;
    const said = typeof m.content === 'string' ? m.content : m.content.map((p) => (p.type === 'text' ? p.text : '')).join('');
    if (said) return YES.test(words) || said.includes('?');
  }
  return false;
}

/** The tool calls before `beforeCallId`: names and arguments, never results (only whether one was refused). */
export function recentActions(history: readonly ModelMessage[], beforeCallId: string): CheckedAction[] {
  const calls: CheckedAction[] = [];
  // An id can repeat from an earlier turn, so results are matched to the assistant message just before them.
  let open = new Map<string, CheckedAction>();
  // The call being judged is already in the newest assistant message.
  let newest = history.length - 1;
  while (newest >= 0 && history[newest].role !== 'assistant') newest -= 1;
  collect: for (const [i, m] of history.entries()) {
    if (m.role === 'tool') {
      for (const part of m.content) {
        if (part.type !== 'tool-result') continue;
        const call = open.get(part.toolCallId);
        const value = (part.output as { value?: unknown }).value;
        if (!call || typeof value !== 'string') continue;
        if (value === DECLINED_RESULT) call.refused = 'the person said no';
        else if (value.startsWith(STOPPED_BY_CHECK)) call.refused = 'stopped by this check';
      }
    }
    if (m.role !== 'assistant' || typeof m.content === 'string') continue;
    open = new Map();
    for (const part of m.content) {
      if (part.type !== 'tool-call') continue;
      if (i === newest && part.toolCallId === beforeCallId) break collect;
      const call: CheckedAction = { tool: part.toolName, input: part.input ?? {} };
      open.set(part.toolCallId, call);
      calls.push(call);
    }
  }
  return calls;
}

export type CheckOutcome =
  | { kind: 'run' }
  /** Not run, and no card: the text is the tool's result. */
  | { kind: 'blocked'; text: string }
  /** Ask the person, with this line on the card. */
  | { kind: 'ask'; note: string }
  | { kind: 'stopped' };

/** One chat's automatic check, its count of blocks and what it has already stopped. */
export class AutoCheckGate {
  private inRow = 0;
  private total = 0;
  private messages = -1;
  private readonly stopped = new Map<string, string>();

  async check(
    request: CheckRequest, generate: CheckGenerate,
    options: { timeoutMs: number; signal: AbortSignal; onUsage: (usage: CheckUsage) => void; answering?: boolean },
  ): Promise<CheckOutcome> {
    if (request.personSaid.length !== this.messages) {
      this.messages = request.personSaid.length;
      this.inRow = 0;
      this.stopped.clear();
    }
    // The same call over the same written files gets the same answer until the person says something.
    const key = JSON.stringify([request.action, request.earlier.filter((c) => !c.refused && writtenFiles(c)).map((c) => c.input)]);
    let reason = this.stopped.get(key);
    if (reason === undefined) {
      const judged = await judgeAction(request, generate, { timeoutMs: options.timeoutMs, signal: options.signal });
      if (judged.usage) options.onUsage(judged.usage);
      if (options.signal.aborted) return { kind: 'stopped' };
      const { verdict } = judged;
      if (verdict.kind === 'allow') {
        this.inRow = 0;
        return { kind: 'run' };
      }
      if (verdict.kind !== 'block') {
        return { kind: 'ask', note: verdict.why === 'unseen' ? 'The automatic check could not see the whole script this runs.'
          : 'The automatic check could not judge this one.' };
      }
      reason = verdict.reason;
    }
    if (options.answering) return { kind: 'ask', note: `The automatic check wants your OK: ${reason}` };
    this.inRow += 1;
    this.total += 1;
    if (this.inRow >= MAX_BLOCKS_IN_A_ROW || this.total >= MAX_BLOCKS_PER_CHAT) {
      if (this.total >= MAX_BLOCKS_PER_CHAT) this.total = 0;
      this.inRow = 0;
      return { kind: 'ask', note: `The automatic check has stopped several actions. This one: ${reason}` };
    }
    this.stopped.set(key, reason);
    return {
      kind: 'blocked',
      text: `${STOPPED_BY_CHECK} ${reason} Do not work around it. Find a safer way, or tell the user what you need; if they ask for it in their own words it can run.`,
    };
  }
}
