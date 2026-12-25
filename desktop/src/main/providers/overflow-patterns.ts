// "Is this provider error really 'the conversation is too long for the window'?" — the wording table.
//
// Ported from pi-mono https://github.com/badlogic/pi-mono/blob/main/packages/ai/src/utils/overflow.ts (MIT).
// Status code decides first (provider-failure.ts); wording is only the second line. `provider` says where a
// wording was seen; matching ignores it (a custom endpoint's id is user-chosen).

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

/** Throttling worded like overflow: AWS says "Too many tokens, please wait before trying again". */
const NON_OVERFLOW_PATTERNS: readonly RegExp[] = [
  // We also see the raw AWS name, "ThrottlingException:".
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

/** Cerebras answers an overflow with a bare 400/413 and no body. */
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

/** Overflows never reported as errors: z.ai answers "stop" with a prompt over the window; Xiaomi MiMo
 *  trims to fill it and answers "length" with no output (prompt within 1% of the window). */
export function silentOverflowKind(u: OverflowUsage): 'accepted-over-window' | 'filled-window-no-room' | null {
  const window = u.contextWindow;
  if (!window || window <= 0) return null;
  const prompt = u.inputTokens + (u.cacheReadTokens ?? 0);
  if (u.finishReason === 'stop' && prompt > window) return 'accepted-over-window';
  if (u.finishReason === 'length' && u.outputTokens === 0 && prompt >= window * 0.99) return 'filled-window-no-room';
  return null;
}
