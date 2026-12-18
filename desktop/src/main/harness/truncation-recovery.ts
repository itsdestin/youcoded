// What to do when a reply step stops at its output limit (finishReason
// 'length'), 2026-10-21. Pure: the turn loop asks, this answers.
//
// What happened before: the turn ended with "Response truncated". If the model
// was mid-way through a tool call (writing a file, say), the SDK dropped the
// half-built call entirely — so nothing was saved — and "continue" from the
// user made it attempt the same oversized write again, hitting the same wall
// (85765071, three times on 2026-10-21, on a 16,000-token cap).
//
// Now, inside the same turn and at most MAX_TRUNCATION_RECOVERIES times:
//  - a step cut off in TEXT gets a short "continue exactly where you stopped"
//    message (Anthropic's documented remedy, handling-stop-reasons), so the
//    answer completes instead of ending mid-sentence;
//  - a step cut off while WRITING A TOOL CALL (pendingPreparing non-empty: the
//    call was announced but never completed) is never run — its partial
//    arguments are discarded, exactly as before — and the model is told the
//    call was cut off and to split the work into smaller pieces.
// WHY a cap: a model that keeps writing past every limit must not spend
// without end; after the cap the turn ends with the footer as before.
// WHY history-only (no transcript event), like a <steer>: the note is guidance
// for the next step, not something the person said. On reopen the rebuild
// joins the cut-off and continued text into one assistant message (adjacent
// assistant-text events coalesce), which is valid history; the split note is
// simply absent, which is harmless — the cut-off call never ran.
// WHY only when nothing else is pending: a step that also produced COMPLETE
// tool calls runs them normally; the loop only reaches this on a step with no
// runnable call.
//
// 2026-12-18 (recovery piece, plan §3): a step that spent its WHOLE allowance
// THINKING (no text, no call; DeepSeek thought for 32k tokens and the chat ended
// "Response truncated") is no longer a dead end. Destin's rule: the model continues
// WITH ACCESS TO ITS EARLIER THINKING.
//  - plain-text thinking (DeepSeek, OpenRouter text, local, custom): the thinking is
//    carried into the next request and the model is told to stop deliberating;
//  - signed or encrypted thinking (Claude, ChatGPT: a cut-off block cannot be sent
//    back): retry ONCE with thinking off and a boosted cap (Hermes https://github.com/NousResearch/hermes-agent/blob/main/agent/turn_truncation.py);
//  - a second thinking-only cut-off ends the turn with a plain message ('thinking_exhausted').
// WHY the thinking rides in a history-only note and not as a reasoning part: the
// accepted-history store only publishes assistant parts it can trace to transcript
// events, so a hand-made reasoning message would make every later checkpoint
// unpublishable; and DeepSeek only REQUIRES reasoning_content back when the turn made
// tool calls, which a thinking-only step never does.
import { boostedOutputCap } from '../providers/output-cap';
import type { EffortLevel } from '../../shared/reasoning-types';

const MAX_TRUNCATION_RECOVERIES = 2;

/** Per-step request options a recovery can ask for. `stepEffortOverride: 'off'` is the
 *  contract with the reasoning layer: it turns thinking off for THIS request only.
 *  `maxTokensOverride` replaces the planned output cap for this request only (the
 *  window room still clamps it, see runStreamOnce). */
export interface StepOptions { stepEffortOverride?: EffortLevel; maxTokensOverride?: number }

/** What one turn has already spent on recovery. One object per turn. */
export interface RecoveryState {
  /** continue-text + split-tool-call nudges (today's cap of 2). */
  textRecoveries: number;
  /** A thinking-only cut-off was already recovered; a second one ends the turn. Reset by any step that gets somewhere. */
  thinkingRecovered: boolean;
  /** The cap was raised once for a cut-off tool call (opencode, pi). */
  toolCapBoosted: boolean;
}
export function newRecoveryState(): RecoveryState { return { textRecoveries: 0, thinkingRecovered: false, toolCapBoosted: false }; }
/** A step that wrote text or made calls without being cut off proves the model is getting somewhere. */
export function noteProgress(state: RecoveryState): void { state.thinkingRecovered = false; }

/** Try again / Keep going (HarnessSession.continueTurn, 2026-10-21) runs the model
 *  again on the history as it stands — after a provider error or a step limit —
 *  with NO new person message, so the conversation does not grow a "continue"
 *  bubble and work the turn already did stays done. When the history ends on the
 *  assistant (a failed turn's kept partial), this history-only note — like a steer,
 *  no transcript event — is added so the request never ends on the assistant. */
export const CONTINUE_TURN_TEXT = 'Continue from where you left off.';

export type TruncationAction =
  | { kind: 'continue-text' | 'split-tool-call' | 'continue-thinking'; message: string; boostCap?: boolean }
  /** Signed/encrypted or hidden thinking: nothing to carry. Ask again with thinking off and a bigger cap. */
  | { kind: 'retry-without-thinking' }
  | { kind: 'stop'; reason: 'max_tokens' | 'thinking_exhausted' };

export interface CutOffStep {
  maxTokens: number;
  wroteText: boolean;
  cutOffToolNames: string[];
  /** Thinking text the step streamed (empty when the provider hid it). */
  reasoningText: string;
  /** The step's thinking carried a signature / encrypted payload, so it cannot be replayed as text. */
  reasoningSigned: boolean;
}

/** The most of the cut-off thinking carried forward: the END is kept, because that is where the
 *  model had got to. ~6k tokens: enough to resume, small enough not to eat the next request. */
const MAX_CARRIED_THINKING_CHARS = 24_000;

function carriedThinking(text: string): string {
  const t = text.trim();
  return t.length <= MAX_CARRIED_THINKING_CHARS ? t : `[earlier part of your thinking left out]\n${t.slice(-MAX_CARRIED_THINKING_CHARS)}`;
}

/** Decide what to do with a step that stopped at its output limit with nothing runnable.
 *  Mutates `state` (counts what it spends). Pure otherwise. */
export function truncationRecovery(step: CutOffStep, state: RecoveryState): TruncationAction {
  const limit = step.maxTokens.toLocaleString('en-US');
  if (step.cutOffToolNames.length) {
    if (state.textRecoveries >= MAX_TRUNCATION_RECOVERIES) return { kind: 'stop', reason: 'max_tokens' };
    state.textRecoveries++;
    // WHY once: a bigger cap is a bigger reservation; a model that is still cut off after it must split the work.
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
  // Nothing written, no call started: the whole allowance went into thinking.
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

/** The retry's request options: less thinking, and (only when a cap is being sent at all) a bigger cap.
 *  `modelMax` null/absent = unknown, so the 2x / 32k ceiling alone applies.
 *  `effort`: what to ask for. Default 'off'. `null` = no thinking change is possible or useful
 *  (the model's facts are unknown, or the lowest level equals the chat's own), so only the cap is raised.
 *  WHY (review F5/F6/F11): the session decides this per model (SessionReasoning.retryEffort); an "off" for a model
 *  that cannot turn off, or an identical request, was a wasted full-allowance retry or a 400. */
export function retryWithoutThinkingOptions(cap: number | undefined, modelMax?: number | null, effort: EffortLevel | null = 'off'): StepOptions {
  const opts: StepOptions = {};
  if (effort !== null) opts.stepEffortOverride = effort;
  if (cap !== undefined) opts.maxTokensOverride = boostedOutputCap(cap, 1, modelMax);
  return opts;
}

/** An empty reply (no text, no call) from a step that DID think: say so before the plain retry
 *  (Hermes: "you thought but didn't answer"). History-only, like the other nudges. */
export const THOUGHT_BUT_NO_ANSWER_TEXT =
  'You thought about this but did not write a reply. Answer now, or make the tool call you need.';

/** What the helper's parent is told when the helper's own reply was cut off (card: helpers cut off silently). */
export function helperCutOffNote(stopReason: string): string | null {
  if (stopReason === 'max_tokens') return '\n\n[This helper was cut off at its reply length limit, so its report above may be incomplete.]';
  if (stopReason === 'thinking_exhausted') return '\n\n[This helper used up its whole reply allowance thinking, so its report above may be missing or incomplete.]';
  return null;
}

/** Does this provider metadata mark the thinking as signed or encrypted (Anthropic signature /
 *  redactedData, OpenAI itemId + encrypted content, Google thoughtSignature)? Such a block cannot be
 *  replayed once cut off. Reads every provider's bag, so a new provider needs no edit here. */
export function reasoningMetadataIsSigned(metadata: unknown): boolean {
  if (!metadata || typeof metadata !== 'object') return false;
  for (const bag of Object.values(metadata as Record<string, unknown>)) {
    if (!bag || typeof bag !== 'object') continue;
    for (const [key, value] of Object.entries(bag as Record<string, unknown>)) {
      if (value && /signature|redacted|encrypted|itemid/i.test(key)) return true;
      // WHY (review F12): OpenRouter carries Claude/Gemini signatures inside `reasoning_details` entries
      // ({ type: 'reasoning.encrypted' | signature: '...' }), not as a top-level key of its bag.
      if (key === 'reasoning_details' && Array.isArray(value)
        && value.some((d: any) => !!d && (!!d.signature || d.type === 'reasoning.encrypted' || typeof d.data === 'string'))) return true;
    }
  }
  return false;
}
