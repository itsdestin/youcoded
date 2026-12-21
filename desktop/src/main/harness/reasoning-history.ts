// Keeping the model's thinking in history (plan §1d, rules 1-8).
//
// WHY this module exists: until now only the ChatGPT route kept a step's
// reasoning (openai-continuation.ts). Every other route flattened the step to
// "text + tool calls", so the model re-read its own work without the plan that
// produced it, and Claude/Gemini tool loops lost their signatures. This file is
// the ONE place that decides what thinking survives into the next request.
//
// Everything here is pure (no I/O, no session state) so each rule has an offline
// pinning test (tests/reasoning-history.test.ts). The session owns only the
// wiring: which route it is on and when to call us (no switch since 2026-12-19; the session skips ChatGPT and routes that refused replay).
import type { ModelMessage } from 'ai';

/** What kind of reasoning a route can replay.
 *  - anthropic / google / openai: signed or encrypted blocks that only the producing model accepts.
 *  - openrouter: `reasoning_details` entries, signed for Claude/Gemini, plain for DeepSeek and friends.
 *  - plain: ordinary text in `reasoning_content` / `reasoning` (DeepSeek, Kimi, Qwen, local, custom). */
type ThinkingFamily = 'anthropic' | 'google' | 'openai' | 'openrouter' | 'plain';

/** The request field a plain-text model reads its earlier thinking from (rule 5). */
export type ReasoningField = 'reasoning_content' | 'reasoning' | 'reasoning_details';

export interface ThinkingRoute {
  /** ProfileProviderType: 'anthropic' | 'openai' | 'google' | 'openrouter' | 'openai-compatible' | 'local-engine' | 'chatgpt'. */
  providerType: string;
  providerId: string;
  modelId: string;
  /** models.dev `interleaved` field name, when the catalog knows it. */
  field?: ReasoningField;
}

function familyOf(providerType: string): ThinkingFamily {
  switch (providerType) {
    case 'anthropic': return 'anthropic';
    case 'google': return 'google';
    case 'openai': case 'chatgpt': return 'openai';
    case 'openrouter': return 'openrouter';
    default: return 'plain';
  }
}

/** Provider-option namespaces that belong to each family. Everything else is foreign on that route. */
const NAMESPACES: Record<ThinkingFamily, readonly string[]> = {
  anthropic: ['anthropic'], google: ['google', 'vertex'], openai: ['openai'], openrouter: ['openrouter'], plain: [],
};
/** Every namespace that can carry provider-private thinking data. */
const ALL_PRIVATE_NAMESPACES = ['anthropic', 'google', 'vertex', 'openai', 'openrouter'] as const;

/** DeepSeek and Kimi reject (or silently degrade) a tool-calling assistant turn with no
 *  reasoning field, so an empty one is sent as a single space (Hermes). */
const NEEDS_SPACE = /deepseek|kimi|moonshot/i;
/** Models served through the `reasoning` field instead of `reasoning_content` (gpt-oss, Cerebras). */
const READS_REASONING_FIELD = /gpt-oss|cerebras/i;

/** Rule 5: the field this route's model reads. `undefined` = it reads typed content blocks (Claude, Gemini, ChatGPT). */
export function reasoningFieldFor(route: ThinkingRoute): ReasoningField | undefined {
  const family = familyOf(route.providerType);
  if (family === 'openrouter') return 'reasoning_details';
  if (family !== 'plain') return undefined;
  return route.field ?? (READS_REASONING_FIELD.test(route.modelId) ? 'reasoning' : 'reasoning_content');
}

/** The identity a kept block belongs to. ChatGPT supplies its own (account-aware) string. */
export function routeKey(route: ThinkingRoute): string {
  return `${route.providerId}\u0000${route.modelId}`;
}

// --- Which route produced each kept message ---------------------------------
// WHY a WeakMap (not a property): the tag must never reach the SDK, the
// transcript or the private sidecar, and a message that is copied loses it —
// which fails SAFE, because an untagged message that still holds thinking is
// treated as foreign and stripped.
const MESSAGE_ROUTE = new WeakMap<object, string>();
export function tagThinkingRoute<T extends object>(message: T, key: string): T { MESSAGE_ROUTE.set(message, key); return message; }
export function thinkingRouteOf(message: object): string | undefined { return MESSAGE_ROUTE.get(message); }

// --- Part helpers ------------------------------------------------------------
type Part = Record<string, any>;

function optionsOf(part: Part): Record<string, any> | undefined {
  const o = part?.providerOptions ?? part?.providerMetadata;
  return o && typeof o === 'object' ? o : undefined;
}

/** Only this route's own namespaces, copied; `undefined` when nothing is left. */
function ownOptions(part: Part, family: ThinkingFamily): Record<string, any> | undefined {
  const all = optionsOf(part);
  if (!all) return undefined;
  const out: Record<string, any> = {};
  for (const ns of NAMESPACES[family]) if (all[ns] !== undefined && all[ns] !== null) out[ns] = all[ns];
  return Object.keys(out).length ? out : undefined;
}

function detailsOf(o: Record<string, any> | undefined): any[] {
  const d = o?.openrouter?.reasoning_details;
  return Array.isArray(d) ? d : [];
}

/** Rule 3: signed or redacted (or id-bearing) blocks are real even when their text is empty. */
function isSignedReasoning(part: Part, family: ThinkingFamily): boolean {
  const o = ownOptions(part, family);
  if (!o) return false;
  switch (family) {
    case 'anthropic': return !!o.anthropic?.signature || !!o.anthropic?.redactedData;
    case 'google': return !!(o.google?.thoughtSignature ?? o.vertex?.thoughtSignature);
    case 'openai': return !!o.openai?.itemId || typeof o.openai?.reasoningEncryptedContent === 'string';
    case 'openrouter':
      return detailsOf(o).some(d => !!d?.signature || d?.type === 'reasoning.encrypted' || typeof d?.data === 'string');
    default: return false;
  }
}

const blank = (text: unknown): boolean => typeof text !== 'string' || text.trim().length === 0;

/** A reasoning step that ended badly. 'unknown' and a missing reason are treated as orderly, as the loop already does. */
const CUT_OFF = new Set(['length', 'content-filter', 'error', 'other']);

export interface KeptStepInput {
  /** The SDK's finished response for the step (result.response.messages). */
  responseMessages: ModelMessage[];
  /** Calls the harness accepted as complete (parsed input), in order. */
  toolCalls: Array<{ toolCallId: string; toolName: string; input: unknown }>;
  finishReason?: string;
  route: ThinkingRoute;
}

/** Rules 1, 3, 4, 5: the assistant content to store for this step, or `null` when the
 *  step has nothing worth keeping beyond text + calls (the caller then uses today's flat message). */
export function keptStepContent(input: KeptStepInput): any[] | null {
  const { route, toolCalls } = input;
  const family = familyOf(route.providerType);
  const acceptedIds = new Map(toolCalls.map(c => [c.toolCallId, c]));
  const raw: Part[] = [];
  for (const message of input.responseMessages) {
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue;
    for (const part of message.content as Part[]) raw.push(part);
  }

  // Pass 1: classify in order, so "what follows" is known for rule 4.
  type Item = { kind: 'reasoning' | 'text' | 'call'; part: Part };
  const items: Item[] = [];
  for (const part of raw) {
    if (part?.type === 'reasoning') items.push({ kind: 'reasoning', part });
    else if (part?.type === 'text' && !blank(part.text)) items.push({ kind: 'text', part });
    else if (part?.type === 'tool-call' && acceptedIds.has(part.toolCallId)) items.push({ kind: 'call', part });
  }
  // A call the SDK did not echo back (should not happen) still has to be in history.
  for (const call of toolCalls) {
    if (!items.some(i => i.kind === 'call' && i.part.toolCallId === call.toolCallId)) {
      items.push({ kind: 'call', part: { type: 'tool-call', toolCallId: call.toolCallId, toolName: call.toolName, input: call.input } });
    }
  }

  const cut = input.finishReason !== undefined && CUT_OFF.has(input.finishReason);
  let droppedReasoning = false;
  const kept: any[] = [];
  let plainText = '';
  const flushPlain = () => {
    if (plainText && !blank(plainText)) kept.push({ type: 'reasoning', text: plainText });
    else if (plainText) droppedReasoning = true;
    plainText = '';
  };

  items.forEach((item, index) => {
    if (item.kind === 'reasoning') {
      const part = item.part;
      const signed = isSignedReasoning(part, family);
      // Rule 4: a cut-off step keeps a thinking block only if something real comes after it.
      const followedByReal = items.slice(index + 1).some(i => i.kind !== 'reasoning');
      if (cut && !followedByReal) { droppedReasoning = true; return; }
      // Rule 3: an empty block with no signature carries nothing.
      if (blank(part.text) && !signed) { droppedReasoning = true; return; }
      if (family === 'plain') { plainText += (typeof part.text === 'string' ? part.text : ''); return; }
      const options = ownOptions(part, family);
      kept.push({ type: 'reasoning', text: typeof part.text === 'string' ? part.text : '', ...(options ? { providerOptions: options } : {}) });
      return;
    }
    // Plain thinking is one block, in front of whatever follows it.
    if (plainText) flushPlain();
    const options = ownOptions(item.part, family);
    if (item.kind === 'text') {
      kept.push({ type: 'text', text: item.part.text, ...(options ? { providerOptions: options } : {}) });
    } else {
      const call = acceptedIds.get(item.part.toolCallId)!;
      kept.push({ type: 'tool-call', toolCallId: call.toolCallId, toolName: call.toolName, input: call.input,
        ...(options ? { providerOptions: options } : {}) });
    }
  });
  if (plainText) flushPlain();

  // Rule 5: DeepSeek / Kimi want a reasoning field on every tool-calling turn.
  const hasReasoning = kept.some(p => p.type === 'reasoning');
  if (family === 'plain' && !hasReasoning && toolCalls.length > 0 && NEEDS_SPACE.test(route.modelId)) {
    kept.unshift({ type: 'reasoning', text: ' ' });
  }

  // OpenAI-style ids: a text/call item that points at a reasoning item we dropped is refused by the
  // API ("provided without its required reasoning item"), so its ids go too.
  if (family === 'openai' && droppedReasoning) {
    for (const part of kept) if (part.type !== 'reasoning') delete part.providerOptions;
  }

  const anyPrivate = kept.some(p => p.providerOptions);
  if (!kept.some(p => p.type === 'reasoning') && !anyPrivate) return null;
  // Keep a message that is only reasoning out of history: nothing real follows it.
  if (!kept.some(p => p.type !== 'reasoning')) return null;
  return kept;
}

// --- Rules 2, 6: removing thinking ------------------------------------------

/** True when the part carries any provider-private thinking metadata. */
function hasPrivateOptions(part: Part): boolean {
  const o = part?.providerOptions;
  return !!o && typeof o === 'object' && ALL_PRIVATE_NAMESPACES.some(ns => o[ns] !== undefined);
}

/** True when the message holds any thinking block or provider-private metadata. */
export function holdsThinking(message: ModelMessage): boolean {
  return message.role === 'assistant' && Array.isArray(message.content) &&
    (message.content as Part[]).some(p => p?.type === 'reasoning' || hasPrivateOptions(p));
}

/** A copy of one part without provider-private options (the part itself when it had none). */
function withoutPrivateOptions<T extends Part>(part: T): T {
  if (!hasPrivateOptions(part)) return part;
  const rest: Record<string, any> = { ...part.providerOptions };
  for (const ns of ALL_PRIVATE_NAMESPACES) delete rest[ns];
  const { providerOptions: _old, ...plain } = part;
  return (Object.keys(rest).length ? { ...plain, providerOptions: rest } : plain) as T;
}

/** The message with every thinking block and private option removed; `null` when nothing remains. */
export function withoutThinkingMessage(message: ModelMessage): ModelMessage | null {
  if (!holdsThinking(message)) return message;
  const content = (message.content as Part[]).filter(p => p?.type !== 'reasoning').map(withoutPrivateOptions);
  return content.length ? ({ ...message, content } as ModelMessage) : null;
}

/** Rule 8: the summariser's copy leaves thinking out (pi). Same objects when there is none. */
export function withoutThinking(messages: ModelMessage[]): ModelMessage[] {
  if (!messages.some(holdsThinking)) return messages;
  return messages.flatMap(m => { const r = withoutThinkingMessage(m); return r ? [r] : []; });
}

// --- Rule 6: self-heal -------------------------------------------------------

/** What a provider refused about replayed thinking, or `null` when the error is about something else. */
export function thinkingRefusal(error: unknown): 'signature' | 'field' | null {
  const e = error as any;
  let body = '';
  try { body = typeof e?.responseBody === 'string' ? e.responseBody : e?.data ? JSON.stringify(e.data) : ''; } catch { /* benign: an unreadable error body just means no refusal text to match, so the error is treated as unrelated */ }
  const text = `${e?.message ?? (typeof error === 'string' ? error : '')} ${body}`;
  if (!text.trim()) return null;
  // A MISSING Gemini signature is the opposite problem (we dropped it); never "heal" that by dropping more.
  if (/missing a? ?thought_?signature/i.test(text)) return null;
  if (/invalid\s+`?signature`?|thinking\.signature|signature[^.]{0,40}\bthinking\b|thought_?signature|cannot be modified|expected `?thinking`? or `?redacted_thinking`?|of type 'reasoning'|reasoning item|required following item|without its required/i.test(text)) return 'signature';
  // WHY the early exit (review F9): a refused thinking LEVEL ("Unsupported value: 'reasoning.effort' ...", "reasoning_effort
  // is not supported", a thinking-level 400) is handled by the effort ladder's own retry; mistaking it for a refused REPLAY
  // would strip every kept thinking block and mark the route as refusing thinking until the app restarts.
  if (/reasoning[._\s-]?(effort|summary|enabled|max_tokens)|thinking[._\s-]?(level|budget)|\beffort\b/i.test(text)) return null;
  // Only a refused message FIELD counts: reasoning_content / reasoning_details, or `reasoning` inside a messages path.
  if (/(reasoning_content|reasoning_details|messages?[\w.\[\]-]{0,30}\breasoning\b)[^.]{0,60}(not allowed|not permitted|unknown|unrecognized|unsupported|extra inputs|unexpected)|(unknown|unrecognized|unexpected|extra)[^.]{0,40}(reasoning_content|reasoning_details)/i.test(text)) return 'field';
  return null;
}

// WHY module-level: "the app remembers that for the route" — every session on that route
// stops sending the refused blocks until the app restarts (opencode's thinking-signature service).
const REFUSED_ROUTES = new Set<string>();
export function rememberThinkingRefusal(key: string): void { REFUSED_ROUTES.add(key); }
export function thinkingRefusedFor(key: string): boolean { return REFUSED_ROUTES.has(key); }
/** Test seam. */
export function forgetThinkingRefusals(): void { REFUSED_ROUTES.clear(); }

// --- For the recovery helper -------------------------------------------------

/** Plain-text reasoning from a (possibly cut-off) step that may be replayed to this route, or `undefined`.
 *  Signed or encrypted thinking (Claude, ChatGPT, Gemini, signed OpenRouter blocks) is never returned:
 *  a cut-off block cannot be replayed, so those routes use the thinking-off retry instead.
 *  `step` is the StepResult; only `rawResponseMessages` is read. */
export function carryableReasoning(step: { rawResponseMessages?: ModelMessage[] }, route: ThinkingRoute): string | undefined {
  const family = familyOf(route.providerType);
  if (family !== 'plain' && family !== 'openrouter') return undefined;
  if (thinkingRefusedFor(routeKey(route))) return undefined;
  let text = '';
  for (const message of step.rawResponseMessages ?? []) {
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue;
    for (const part of message.content as Part[]) {
      if (part?.type !== 'reasoning' || blank(part.text)) continue;
      if (isSignedReasoning(part, family)) continue;
      text += part.text;
    }
  }
  return blank(text) ? undefined : text;
}

/** Request-body transform for plain endpoints whose model reads thinking from `reasoning` rather than
 *  `reasoning_content` (rule 5). Only assistant messages that carry the field are touched. */
export function renameReasoningContentField(body: Record<string, any>): Record<string, any> {
  if (!Array.isArray(body?.messages)) return body;
  return {
    ...body,
    messages: body.messages.map((m: any) => {
      if (m?.role !== 'assistant' || m.reasoning_content === undefined) return m;
      const { reasoning_content, ...rest } = m;
      return { ...rest, reasoning: reasoning_content };
    }),
  };
}
