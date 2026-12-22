// Token sizing that understands binary parts: JSON.stringify on a Buffer is ~4-5 chars per byte, which
// sized a screenshot at ~1.1M tokens and dropped the whole history.
import type { ModelMessage } from 'ai';
import { continuationEstimate } from './openai-continuation';

export const APPROX_CHARS_PER_TOKEN = 4;

// A flat per-image estimate (~what providers bill); byte math overestimates badly.
export const IMAGE_PART_TOKEN_ESTIMATE = 1_600;

// Any Buffer, typed array or bare ArrayBuffer counts as one image (a bare ArrayBuffer fails isView()
// and would otherwise size as 2 chars).
function charSize(value: unknown): number {
  if (typeof value === 'string') return value.length;
  if (value == null || typeof value === 'number' || typeof value === 'boolean') return 8;
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return IMAGE_PART_TOKEN_ESTIMATE * APPROX_CHARS_PER_TOKEN;
  if (Array.isArray(value)) { let n = 2; for (const v of value) n += charSize(v); return n; }
  if (typeof value === 'object') {
    let n = 2;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) n += k.length + charSize(v);
    return n;
  }
  return 8;
}

export function messageTokens(m: ModelMessage): number {
  // Reasoning ciphertext length says nothing about tokens: its private sizing tag wins.
  const continuation = continuationEstimate(m);
  // requestFixedTokens covers only the EMPTY messages array, so charge per-message framing here.
  const frameChars = JSON.stringify({ role: m.role, content: null }).length - 'null'.length + 1;
  return (continuation?.tokens ?? Math.ceil(charSize(m.content) / APPROX_CHARS_PER_TOKEN))
    + Math.ceil(frameChars / APPROX_CHARS_PER_TOKEN);
}

// A usage count describes one request's INPUT; the snapshot and identity fence it from rewrites.
export function requestFixedTokens(system: string, tools: Record<string, { description?: string; inputSchema?: unknown }>): number {
  // Size the fixed request skeleton (framing and declarations) with AI SDK schemas unwrapped.
  const declarations = Object.entries(tools).map(([name, definition]) => {
    const schema = definition.inputSchema as { jsonSchema?: unknown } | undefined;
    return { name, description: definition.description, parameters: schema?.jsonSchema ?? schema ?? {} };
  });
  return Math.ceil(JSON.stringify({ system, messages: [], tools: declarations }).length / APPROX_CHARS_PER_TOKEN);
}

export interface UsageAnchor {
  inputTokens: number;
  identity: string;
  revision: number;
  fixedCost: number;
  history: readonly ModelMessage[];
}

export function requestOccupancy(request: {
  history: readonly ModelMessage[];
  identity: string;
  revision: number;
  fixedCost: number;
  anchor?: UsageAnchor | null;
}): { tokens: number; measured: boolean } {
  const { history, anchor } = request;
  // Object identity is only safe with the monotonic revision.
  if (anchor && anchor.inputTokens > 0 && anchor.identity === request.identity
    && anchor.fixedCost === request.fixedCost && request.revision >= anchor.revision
    && history.length >= anchor.history.length
    && anchor.history.every((message, index) => history[index] === message)) {
    const addition = messagesTokens(history.slice(anchor.history.length));
    return { tokens: anchor.inputTokens + addition, measured: addition === 0 };
  }
  return { tokens: request.fixedCost + messagesTokens([...history]), measured: false };
}

export function messagesTokens(messages: ModelMessage[]): number {
  let n = 0;
  for (const m of messages) n += messageTokens(m);
  return n;
}
