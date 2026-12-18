// Two refusals that name a smaller reply size the request would have been accepted at. Each earns exactly ONE
// retry per step with a lowered cap; a second refusal is the real error (the existing low-credit or failure card).
//
//  - OpenRouter 402 "...You requested up to 65536 tokens, but can only afford 56272": the account HAS credit, the
//    reply allowance was too large. Retry at the affordable number (Hermes https://github.com/NousResearch/hermes-agent/blob/main/agent/turn_recovery.py _clamp_to_affordable_budget).
//    The fixed 32k ceiling that used to prevent this refusal is gone (output-cap.ts), so this is what keeps a long
//    allowance from turning into a "not enough credit" error on a small balance.
//  - "max_tokens too large" (prompt fits, prompt + reply allowance does not): retry with the room the provider says
//    is left (Hermes https://github.com/NousResearch/hermes-agent/blob/main/agent/turn_overflow.py _clamp_output_cap).
import { affordableTokensFrom402, availableOutputTokensFromError, clampedRetryCap } from '../providers/output-cap';

export interface CapRetry { cap: number; reason: 'afford-402' | 'too-large' }

/** Everything the provider said, lower layers included: OpenRouter's 402 is rethrown as a ProviderAccountError whose
 *  `providerMessage` holds the sentence; an AI SDK error holds it in the JSON body. Bounded: it is read for numbers only. */
function providerErrorText(error: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  for (let e: any = (error as any)?.lastError ?? error, depth = 0; e && typeof e === 'object' && !seen.has(e) && depth < 4; e = e.cause, depth++) {
    seen.add(e);
    if (typeof e.providerMessage === 'string') parts.push(e.providerMessage);
    if (typeof e.message === 'string') parts.push(e.message);
    if (typeof e.responseBody === 'string') parts.push(e.responseBody.slice(0, 4_000));
  }
  return parts.join('\n');
}

function statusOf(error: unknown): number | undefined {
  for (let e: any = (error as any)?.lastError ?? error, depth = 0; e && typeof e === 'object' && depth < 4; e = e.cause, depth++) {
    const s = e.statusCode ?? e.status;
    if (typeof s === 'number') return s;
    if (e.errorCode === 'openrouter-credit-short') return 402;
  }
  return undefined;
}

/** The retry to make for `error`, or null (not one of these refusals, or the lowered cap would not be lower). */
export function capRetryFor(error: unknown, failedCap: number): CapRetry | null {
  const status = statusOf(error);
  const text = providerErrorText(error);
  if (status === 402) {
    const afford = affordableTokensFrom402(text);
    return afford !== null && afford < failedCap ? { cap: afford, reason: 'afford-402' } : null;
  }
  if (status === 400 || status === undefined) {
    const available = availableOutputTokensFromError(text);
    if (available === null) return null;
    const cap = clampedRetryCap(available, failedCap);
    return cap === null ? null : { cap, reason: 'too-large' };
  }
  return null;
}
