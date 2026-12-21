// "Is this provider error really 'the conversation is too long for the window'?" — the wording table.
//
// Ported from pi-mono https://github.com/badlogic/pi-mono/blob/main/packages/ai/src/utils/overflow.ts (MIT, fae6210, 2026-12-18): about 28 provider-labelled
// patterns, rate-limit lookalikes excluded, plus the two overflows a provider never reports as an error.
// WHY (plan §4): ours matched a handful of exact sentences, so every provider not in that handful (xAI, Google,
// Groq, Together, llama.cpp, LM Studio, Kimi, Mistral variants ...) showed a red "failed" card instead of
// summarising and carrying on. Status code decides first (provider-failure.ts); these patterns are the second
// line — pi's own caveat — so they are used only when the status is one a too-long refusal can have.
//
// The first field only says where the wording was seen; matching does not depend on the provider's label
// (a custom endpoint's id is user-chosen), exactly as in pi.

interface OverflowPattern { provider: string; re: RegExp }

export const OVERFLOW_PATTERNS: readonly OverflowPattern[] = [
  { provider: 'anthropic / z.ai', re: /prompt (?:is )?too long/i },
  { provider: 'z.ai (CN)', re: /prompt exceeds max length/i },
  { provider: 'anthropic (byte size)', re: /(?<![a-z0-9_])request_too_large(?![a-z0-9_])/i },
  { provider: 'opencode go (byte size)', re: /decoded body exceeds \d+ bytes/i },
  { provider: 'amazon bedrock', re: /input is too long for requested model/i },
  { provider: 'openai', re: /exceeds the context window/i },
  { provider: 'openai-compatible / litellm', re: /exceeds (?:the )?(?:model'?s )?maximum context length(?: of [\d,]+ tokens?|\s*\([\d,]+\))/i },
  { provider: 'litellm pre-call', re: /context window exceeded/i },
  { provider: 'google', re: /input token count.*exceeds the maximum/i },
  { provider: 'xai', re: /maximum prompt length is \d+/i },
  { provider: 'groq', re: /reduce the length of the messages/i },
  { provider: 'openrouter', re: /maximum context length is \d+ tokens/i },
  { provider: 'openrouter / poolside', re: /exceeds (?:the )?maximum allowed input length of [\d,]+ tokens?/i },
  { provider: 'together', re: /input \(\d+ tokens\) is longer than the model'?s context length \(\d+ tokens\)/i },
  { provider: 'github copilot', re: /exceeds the limit of \d+/i },
  { provider: 'llama.cpp', re: /exceeds the available context size/i },
  { provider: 'lm studio', re: /greater than the context length/i },
  { provider: 'minimax', re: /context window exceeds limit/i },
  { provider: 'kimi', re: /exceeded model token limit/i },
  { provider: 'mistral', re: /too large for model with \d+ maximum context length/i },
  { provider: 'ds4', re: /prompt has [\d,]+ tokens?, but the configured context size is [\d,]+ tokens?/i },
  { provider: 'z.ai (finish reason)', re: /model_context_window_exceeded/i },
  { provider: 'ollama', re: /prompt too long; exceeded (?:max )?context length/i },
  { provider: 'dashscope / qwen', re: /range of input length should be/i },
  { provider: 'generic', re: /context[_ ]length[_ ]exceeded/i },
  { provider: 'generic', re: /too many tokens/i },
  { provider: 'generic', re: /token limit exceeded/i },
];

/** Wording that looks like overflow but is throttling. WHY: AWS formats a throttle as "Too many tokens, please wait
 *  before trying again", which the generic "too many tokens" pattern would turn into a pointless summary
 *  (pi NON_OVERFLOW_PATTERNS). */
const NON_OVERFLOW_PATTERNS: readonly RegExp[] = [
  // pi matches only its own formatted prefix "Throttling error:"; we see the raw AWS name too, so "ThrottlingException:" is added.
  /^(?:Throttling(?: error|Exception)|Service unavailable):/i,
  /rate limit/i,
  /too many requests/i,
];

/** Statuses a too-long refusal can arrive with. 401/402/403/429 are never overflow (account or rate limit). */
const OVERFLOW_STATUSES = new Set<number | undefined>([undefined, 400, 413, 422]);

/** True when `message` is worded like a context overflow and not like throttling. Status must be one a
 *  too-long refusal can have (or unknown, for a failure delivered inside a 200 stream). */
export function isOverflowWording(message: unknown, status?: number): boolean {
  if (!OVERFLOW_STATUSES.has(status)) return false;
  const text = String(message ?? '');
  if (!text) return false;
  if (NON_OVERFLOW_PATTERNS.some(p => p.test(text))) return false;
  return OVERFLOW_PATTERNS.some(p => p.re.test(text));
}

/** Cerebras answers an overflow with a bare 400/413 and no body at all (pi CEREBRAS_BODYLESS_OVERFLOW_PATTERN). */
export function isCerebrasBodylessOverflow(message: unknown, url: unknown): boolean {
  return /cerebras/i.test(String(url ?? '')) && /^4(?:00|13)\s*(?:status code)?\s*\(no body\)/i.test(String(message ?? ''));
}

export interface OverflowUsage {
  finishReason?: string;
  inputTokens: number;
  cacheReadTokens?: number;
  outputTokens: number;
  contextWindow?: number | null;
}

/** The two overflows a provider never reports as an error (pi isContextOverflow cases 2 and 3):
 *  - z.ai accepts an over-long request and answers; the tell is a "stop" whose prompt is bigger than the window.
 *  - Xiaomi MiMo trims the prompt to fill the window exactly and answers "length" with zero output; the tell is
 *    zero output and a prompt within 1% of the window. */
export function silentOverflowKind(u: OverflowUsage): 'accepted-over-window' | 'filled-window-no-room' | null {
  const window = u.contextWindow;
  if (!window || window <= 0) return null;
  const prompt = u.inputTokens + (u.cacheReadTokens ?? 0);
  if (u.finishReason === 'stop' && prompt > window) return 'accepted-over-window';
  if (u.finishReason === 'length' && u.outputTokens === 0 && prompt >= window * 0.99) return 'filled-window-no-room';
  return null;
}
