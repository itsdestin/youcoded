import type { SessionProvider } from '../../shared/types';
import { assistantName } from '../utils/assistant-name';
import { formatUsd } from './media/media-copy';

/** Why a reply ended other than normally, in one sentence: under the reply, or on the Keep going line.
 *  `tool_use` is filtered upstream (transcript-watcher.ts); `end_turn` at the render gate. */
export function stopReasonCopy(reason: string, provider: SessionProvider | undefined, spentUsd?: number): string {
  const name = assistantName(provider, { capitalized: true });
  const map: Record<string, string> = {
    max_tokens: `${name} ran out of room before finishing this reply.`,
    stop_sequence: 'The reply ended early at a preset stopping point.',
    refusal: `${name} declined to respond.`,
    // The provider flagged its own reply as failed, with no reason given.
    error: 'The answer stopped partway.',
    pause_turn: 'The model paused partway through thinking.',
    interrupted: 'Interrupted.',
    // A dismissed question otherwise looks the same as a session that silently died.
    question_dismissed: 'Question closed — waiting for you.',
    // The harness already retried once, so "twice" is fact. "Trying again may help" means a later manual nudge.
    empty_response: 'The model returned an empty response twice. Trying again may help.',
    thinking_exhausted: 'The model used up its whole reply allowance thinking, before it wrote an answer. A lower thinking level may help.',
    max_steps: 'Stopped after reaching the step limit for one reply.',
    // "about": the figure is worked out from published prices and token counts, so it is an estimate.
    spend_limit: spentUsd === undefined ? 'Paused at your spending pause.' : `Paused after spending about ${formatUsd(spentUsd)} on this reply.`,
  };
  return map[reason] ?? `The reply ended early. Reason given: ${reason}.`;
}
