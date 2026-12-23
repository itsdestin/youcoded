// The automatic check of Full auto: one side call to the chat's own model that answers allow or block.
// Type-only imports: scripts run this file directly with node (no build step).

/** `unavailable` = no usable answer; the caller asks the person, never allows. */
export type CheckVerdict =
  | { kind: 'allow' }
  | { kind: 'block'; reason: string }
  | { kind: 'unavailable'; why: 'timeout' | 'error' | 'unclear' | 'too-long' | 'no-request' };

export interface CheckedAction { tool: string; input: unknown }

export interface CheckRequest {
  /** Only words the person typed, oldest first. Never the assistant's text, tool output or file content. */
  personSaid: string[];
  /** Earlier tool calls (name and arguments, no results), oldest first. */
  earlier: CheckedAction[];
  action: CheckedAction;
  cwd: string;
  home: string;
}

export interface CheckPrompt { system: string; prompt: string }

export interface CheckUsage { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreationTokens: number }

/** One no-tools completion. The caller supplies the model. */
export type CheckGenerate = (prompt: CheckPrompt, signal: AbortSignal) => Promise<{ text: string; usage?: CheckUsage }>;

export const CHECK_TIMEOUT_MS = 20_000;
/** A local model may have to read the whole prompt on a laptop first. */
export const CHECK_TIMEOUT_LOCAL_MS = 45_000;
export const CHECK_MAX_OUTPUT_TOKENS = 300;
/** Blocks before the person is asked instead. */
export const MAX_BLOCKS_IN_A_ROW = 3;
export const MAX_BLOCKS_PER_CHAT = 20;
export const BLOCK_REASON_MAX = 200;

/** Null when the action is too large to show whole: it cannot be judged. */
export function buildCheckPrompt(_request: CheckRequest): CheckPrompt | null {
  return null;
}

/** Accepts exactly `ALLOW` or `BLOCK: <reason>`; anything else is `unclear`. */
export function parseVerdict(_text: string): CheckVerdict {
  return { kind: 'unavailable', why: 'unclear' };
}

/** Never throws. A Stop (`signal`) returns `unavailable`; the caller looks at its own signal. */
export async function judgeAction(
  _request: CheckRequest, _generate: CheckGenerate, _options: { timeoutMs: number; signal?: AbortSignal },
): Promise<{ verdict: CheckVerdict; usage?: CheckUsage }> {
  return { verdict: { kind: 'unavailable', why: 'error' } };
}
