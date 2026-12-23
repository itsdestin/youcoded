// What to do when a step stops at its output limit (finishReason 'length'). Pure; the turn loop asks.
// Within one turn: cut-off text gets "continue exactly where you stopped"; a cut-off tool call is never
// run and the model is told to split the work; capped so it cannot spend without end.
// A thinking-only cut-off keeps plain-text thinking (carried forward), but signed thinking cannot be
// replayed, so retry once with thinking off and a bigger cap; a second one ends the turn.
// The nudges and carried thinking are history-only notes: a made-up reasoning part has no transcript
// event, so the accepted-history store could never publish it.
import { boostedOutputCap } from '../providers/output-cap';
import type { EffortLevel } from '../../shared/reasoning-types';

const MAX_TRUNCATION_RECOVERIES = 2;

// `stepEffortOverride: 'off'` turns thinking off for this request only; `maxTokensOverride` replaces
// the output cap (still clamped by window room).
export interface StepOptions { stepEffortOverride?: EffortLevel; maxTokensOverride?: number }

export interface RecoveryState {
  /** continue-text + split-tool-call nudges. */
  textRecoveries: number;
  /** Reset by any step that gets somewhere. */
  thinkingRecovered: boolean;
  /** The cap was raised once for a cut-off tool call. */
  toolCapBoosted: boolean;
}
export function newRecoveryState(): RecoveryState { return { textRecoveries: 0, thinkingRecovered: false, toolCapBoosted: false }; }
export function noteProgress(state: RecoveryState): void { state.thinkingRecovered = false; }

// Try again / Keep going re-runs the history with NO new user message. If it ends on the assistant,
// this history-only note is added so the request never does.
export const CONTINUE_TURN_TEXT = 'Continue from where you left off.';

export type TruncationAction =
  | { kind: 'continue-text' | 'split-tool-call' | 'continue-thinking'; message: string; boostCap?: boolean }
  | { kind: 'retry-without-thinking' }
  | { kind: 'stop'; reason: 'max_tokens' | 'thinking_exhausted' };

export interface CutOffStep {
  maxTokens: number;
  wroteText: boolean;
  cutOffToolNames: string[];
  reasoningText: string;
  /** Signed or encrypted thinking cannot be replayed as text. */
  reasoningSigned: boolean;
}

// The END of cut-off thinking is kept (where the model had got to), ~6k tokens.
const MAX_CARRIED_THINKING_CHARS = 24_000;

function carriedThinking(text: string): string {
  const t = text.trim();
  return t.length <= MAX_CARRIED_THINKING_CHARS ? t : `[earlier part of your thinking left out]\n${t.slice(-MAX_CARRIED_THINKING_CHARS)}`;
}

// Mutates `state`; pure otherwise.
export function truncationRecovery(step: CutOffStep, state: RecoveryState): TruncationAction {
  const limit = step.maxTokens.toLocaleString('en-US');
  if (step.cutOffToolNames.length) {
    if (state.textRecoveries >= MAX_TRUNCATION_RECOVERIES) return { kind: 'stop', reason: 'max_tokens' };
    state.textRecoveries++;
    // Once: a model still cut off after the bigger cap must split the work.
    const boostCap = !state.toolCapBoosted;
    state.toolCapBoosted = true;
    const names = [...new Set(step.cutOffToolNames)].join(', ');
    return { kind: 'split-tool-call', boostCap, message:
      `Your last ${names} call was cut off at the ${limit}-token reply limit before it was complete, so it was NOT run and nothing was changed. `
      + `Split the work into smaller pieces: write a large file in parts (Write the first part, then Edit to append the rest), or make several smaller calls. Then continue the task.` };
  }
  if (step.wroteText) {
    if (state.textRecoveries >= MAX_TRUNCATION_RECOVERIES) return { kind: 'stop', reason: 'max_tokens' };
    state.textRecoveries++;
    return { kind: 'continue-text', message:
      'Your reply was cut off at the reply length limit. Continue exactly where you stopped — do not repeat anything you already wrote.' };
  }
  // All allowance went into thinking.
  if (state.thinkingRecovered) return { kind: 'stop', reason: 'thinking_exhausted' };
  state.thinkingRecovered = true;
  if (step.reasoningText.trim() && !step.reasoningSigned) {
    return { kind: 'continue-thinking', message:
      `Your last reply was cut off at the ${limit}-token reply limit while you were still thinking, before you wrote anything. `
      + `Your thinking so far is below, so you do not have to start over.\n\n<your-earlier-thinking>\n${carriedThinking(step.reasoningText)}\n</your-earlier-thinking>\n\n`
      + 'Stop deliberating now. Use what you already worked out and either answer, or make the tool call you need.' };
  }
  return { kind: 'retry-without-thinking' };
}

/** Retry options: less thinking, and a bigger cap only when a cap is sent. `effort` null = no thinking
 * change is possible, so only raise the cap; an "off" the model rejects or an identical request wastes
 * a retry. */
export function retryWithoutThinkingOptions(cap: number | undefined, modelMax?: number | null, effort: EffortLevel | null = 'off'): StepOptions {
  const opts: StepOptions = {};
  if (effort !== null) opts.stepEffortOverride = effort;
  if (cap !== undefined) opts.maxTokensOverride = boostedOutputCap(cap, 1, modelMax);
  return opts;
}

// Empty reply after thinking: say so before the plain retry. History-only.
export const THOUGHT_BUT_NO_ANSWER_TEXT =
  'You thought about this but did not write a reply. Answer now, or make the tool call you need.';

export function helperCutOffNote(stopReason: string): string | null {
  if (stopReason === 'max_tokens') return '\n\n[This specialist was cut off at its reply length limit, so its report above may be incomplete.]';
  if (stopReason === 'thinking_exhausted') return '\n\n[This specialist used up its whole reply allowance thinking, so its report above may be missing or incomplete.]';
  return null;
}

// Signed or encrypted thinking cannot be replayed once cut off. Reads every provider's bag.
export function reasoningMetadataIsSigned(metadata: unknown): boolean {
  if (!metadata || typeof metadata !== 'object') return false;
  for (const bag of Object.values(metadata as Record<string, unknown>)) {
    if (!bag || typeof bag !== 'object') continue;
    for (const [key, value] of Object.entries(bag as Record<string, unknown>)) {
      if (value && /signature|redacted|encrypted|itemid/i.test(key)) return true;
      // OpenRouter nests signatures inside `reasoning_details`.
      if (key === 'reasoning_details' && Array.isArray(value)
        && value.some((d: any) => !!d && (!!d.signature || d.type === 'reasoning.encrypted' || typeof d.data === 'string'))) return true;
    }
  }
  return false;
}
