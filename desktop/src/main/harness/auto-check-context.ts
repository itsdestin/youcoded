// What the automatic check of Full auto is shown from a chat, and what its answers do to that chat.
import type { ModelMessage } from 'ai';
import {
  judgeAction, MAX_BLOCKS_IN_A_ROW, MAX_BLOCKS_PER_CHAT,
  type CheckedAction, type CheckGenerate, type CheckRequest, type CheckUsage,
} from './auto-check';
import { isAppGenerated } from './compaction';

const EARLIER_CALLS = 10;
const EARLIER_INPUT_CHARS = 600;

/** The words the person typed, oldest first. */
export function personWords(history: readonly ModelMessage[]): string[] {
  const words: string[] = [];
  for (const m of history) {
    if (m.role !== 'user' || isAppGenerated(m)) continue;
    // Later parts are attachments and the app's notes about them.
    const first = typeof m.content === 'string' ? m.content : m.content[0]?.type === 'text' ? m.content[0].text : '';
    if (first && !first.startsWith('<steer>')) words.push(first);
  }
  return words;
}

/** The last tool calls before `beforeCallId`: names and arguments, never results. */
export function recentActions(history: readonly ModelMessage[], beforeCallId: string): CheckedAction[] {
  const calls: CheckedAction[] = [];
  // The call being judged is already in the newest assistant message; an id can repeat from an earlier turn.
  let newest = history.length - 1;
  while (newest >= 0 && history[newest].role !== 'assistant') newest -= 1;
  collect: for (const [i, m] of history.entries()) {
    if (m.role !== 'assistant' || typeof m.content === 'string') continue;
    for (const part of m.content) {
      if (part.type !== 'tool-call') continue;
      if (i === newest && part.toolCallId === beforeCallId) break collect;
      const json = JSON.stringify(part.input ?? {});
      calls.push({ tool: part.toolName, input: json.length > EARLIER_INPUT_CHARS ? json.slice(0, EARLIER_INPUT_CHARS) : part.input });
    }
  }
  return calls.slice(-EARLIER_CALLS);
}

export type CheckOutcome =
  | { kind: 'run' }
  /** Not run, and no card: the text is the tool's result. */
  | { kind: 'blocked'; text: string }
  /** Ask the person, with this line on the card. A Yes calls `approved` when `resets`. */
  | { kind: 'ask'; note: string; resets: boolean }
  | { kind: 'stopped' };

/** One chat's automatic check and its count of blocks. */
export class AutoCheckGate {
  private inRow = 0;
  private total = 0;

  approved(): void {
    this.inRow = 0;
    this.total = 0;
  }

  async check(
    request: CheckRequest, generate: CheckGenerate,
    options: { timeoutMs: number; signal: AbortSignal; onUsage: (usage: CheckUsage) => void },
  ): Promise<CheckOutcome> {
    const unavailable: CheckOutcome = { kind: 'ask', note: 'The automatic check could not judge this one.', resets: false };
    let judged: Awaited<ReturnType<typeof judgeAction>>;
    try {
      judged = await judgeAction(request, generate, { timeoutMs: options.timeoutMs, signal: options.signal });
    } catch {
      return options.signal.aborted ? { kind: 'stopped' } : unavailable; // benign: an unjudged action is asked about
    }
    if (judged.usage) options.onUsage(judged.usage);
    if (options.signal.aborted) return { kind: 'stopped' };
    const { verdict } = judged;
    if (verdict.kind === 'allow') {
      this.inRow = 0;
      return { kind: 'run' };
    }
    if (verdict.kind !== 'block') return unavailable;
    this.inRow += 1;
    this.total += 1;
    if (this.inRow >= MAX_BLOCKS_IN_A_ROW || this.total >= MAX_BLOCKS_PER_CHAT) {
      return { kind: 'ask', note: `The automatic check has stopped several actions. This one: ${verdict.reason}`, resets: true };
    }
    return {
      kind: 'blocked',
      text: `Not run. The automatic check stopped this: ${verdict.reason} Do not work around it. Find a safer way, or tell the user what you need; if they ask for it in their own words it can run.`,
    };
  }
}
