// Refusals naming a smaller reply size that would be accepted (OpenRouter 402 "can only afford N",
// and prompt + reply too large): one retry per step with a lowered cap.
import { affordableTokensFrom402, availableOutputTokensFromError, clampedRetryCap } from '../providers/output-cap';

export interface CapRetry { cap: number; reason: 'afford-402' | 'too-large' }

// Includes lower layers: OpenRouter's 402 sentence is in `providerMessage`, the SDK's in the body.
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

// null = not such a refusal, or no lower cap.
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
