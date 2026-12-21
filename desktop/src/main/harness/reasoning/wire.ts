// What to send a provider for "how hard to think", and what to ask for so thinking can be SHOWN.
//
// WHY one pure function (plan §1b/§1c): pi, opencode and Hermes all keep a per-provider table of the
// request fields for a level. Ours lives here so the harness stays provider-ignorant and a test can
// pin every row without a model. The harness merges the result into `streamText({ providerOptions })`.
//
// THE EFFECTIVE-EFFORT CONTRACT (another helper, "recovery after bad endings", depends on it):
//   effort used for one request = `stepEffortOverride ?? chatEffort`
// `chatEffort` is the chat's saved choice (a level, "off" or "auto"). `stepEffortOverride` is set
// by the harness for ONE step only (HarnessSession.stepEffortOverride); the recovery code sets 'off'
// to retry a step whose whole allowance went on thinking (Hermes `_ephemeral_reasoning_off`). A
// per-step 'off' maps to the provider's own "off" form, or to the model's LOWEST level when the
// model cannot be switched off (Opus 5.5, Fable, OpenRouter Claude) — Hermes sends a floor level
// there rather than a request the provider refuses.
//
// AUTO sends nothing about HOW HARD (Destin's decision: today's behaviour, no surprise cost) but
// still asks for thinking SUMMARIES wherever the model thinks, because showing what already happens
// changes no cost: Anthropic `display:"summarized"`, OpenAI `reasoningSummary:"auto"`, Google
// `includeThoughts` (pi's Anthropic, OpenAI Responses and Google adapters).
import type { ProfileProviderType } from '../capability-profile';
import type { ChatEffort, EffortLevel, ReasoningFacts, ReasoningLevel } from '../../../shared/reasoning-types';
import { clampLevel, lowestEffort } from './effort';
import { claudeIsAdaptive, isBetweenToolsOffClaude } from './facts';
import { thinkingBudgetFor } from '../../providers/output-cap';

// `any` values: the SDK's own option type is a JSON object, and this file builds each provider's own shape.
export type ReasoningProviderOptions = Record<string, Record<string, any>>;

export interface ResolveReasoningInput {
  facts: ReasoningFacts | undefined;
  provider: ProfileProviderType;
  modelId: string;
  /** The effective effort: `stepEffortOverride ?? chatEffort`. */
  effort: ChatEffort;
  /** The reply cap this request is sent with, when one is sent (sizes token budgets). */
  maxOutputTokens?: number;
  /** The SDK's providerOptions key for openai-compatible models (custom endpoints and the local engine):
   *  the part of `model.provider` before the first dot. See optionsKeyOf. */
  optionsKey?: string;
}

/** The level a new chat uses when the provider does not say what its own default is. */
const APP_DEFAULT_LEVEL: ReasoningLevel = 'medium';

type Plan = { kind: 'auto' } | { kind: 'off' } | { kind: 'level'; level: ReasoningLevel };

/** The decision shared by every provider: auto, off, or one supported level. */
export function planFor(facts: ReasoningFacts, effort: ChatEffort): Plan {
  // "auto" is a new chat's "the default" (the picker no longer offers it by name, Destin 2026-12-19:
  // "drop auto and just show the default selected"). When the provider publishes its default, sending
  // nothing gets exactly that level. When it does not, the picker could not truthfully highlight
  // anything, so the app's own default (Medium, or the nearest level the model has) is SENT and shown.
  if (effort === 'auto') {
    if (facts.defaultLevel || facts.defaultsOff || facts.levels.length === 0) return { kind: 'auto' };
    return { kind: 'level', level: clampLevel(APP_DEFAULT_LEVEL, facts.levels) };
  }
  let want: EffortLevel = effort;
  if (want === 'off') {
    if (facts.canTurnOff) return { kind: 'off' };
    // Cannot be switched off: the lowest it allows. No level list (plain on/off, always on): nothing to lower.
    const lowest = lowestEffort(facts);
    if (!lowest || lowest === 'off') return { kind: 'auto' };
    want = lowest;
  }
  // A level on a model that has no level choice (switch only) is just "on".
  if (facts.levels.length === 0) return { kind: 'auto' };
  return { kind: 'level', level: clampLevel(want as ReasoningLevel, facts.levels) };
}

// Token budgets per level for models steered by a budget (pi's DEFAULT_THINKING_BUDGETS).
const BUDGETS: Record<ReasoningLevel, number> = { minimal: 1024, low: 2048, medium: 8192, high: 16384, xhigh: 32768, max: 32768 };
// pi MIN_ANSWER_TOKENS: whatever budget is chosen, the answer keeps at least this much of the cap.
const MIN_ANSWER_TOKENS = 1024;

/** A level's token budget: the table value, never more than half the cap (opencode) and never so
 *  much that fewer than MIN_ANSWER_TOKENS are left for the answer (pi). Kept inside the model's
 *  published range. undefined = no room for a budget, so none is sent. */
export function budgetFor(level: ReasoningLevel, facts: ReasoningFacts, maxOutputTokens: number | undefined): number | undefined {
  let b = BUDGETS[level];
  if (maxOutputTokens && maxOutputTokens > 0) b = Math.min(b, Math.floor(maxOutputTokens / 2), maxOutputTokens - MIN_ANSWER_TOKENS);
  if (facts.budget?.max !== undefined) b = Math.min(b, facts.budget.max);
  const min = facts.budget?.min ?? 1;
  return b >= min && b > 0 ? b : undefined;
}

export function resolveRequestReasoning(input: ResolveReasoningInput): ReasoningProviderOptions {
  const { facts, provider, modelId } = input;
  // Nothing known about this model's thinking: send nothing, ask for nothing (a summary request on a
  // model that does not think is refused by some providers).
  if (!facts) return {};
  const plan = planFor(facts, input.effort);
  switch (provider) {
    case 'anthropic': return anthropic(facts, plan, modelId, input.maxOutputTokens);
    case 'openai': case 'chatgpt': return openai(facts, plan);
    case 'google': return google(facts, plan, input.maxOutputTokens);
    case 'openrouter': return openrouter(facts, plan, modelId);
    case 'openai-compatible': return compatible(plan, modelId, input.optionsKey);
    case 'local-engine': return local(facts, plan, input.maxOutputTokens, input.optionsKey);
    default: return {};
  }
}

// ---- Anthropic -------------------------------------------------------------------------------
// Adaptive Claude (4.6+): `thinking:{type:"adaptive", display:"summarized"}` + `output_config.effort`
// (SDK option `effort`). Older Claude is steered by a token budget and is OFF unless one is sent.
function anthropic(facts: ReasoningFacts, plan: Plan, modelId: string, max: number | undefined): ReasoningProviderOptions {
  if (facts.control === 'budget') {
    if (plan.kind !== 'level') return {}; // auto and off both mean "do not ask for thinking" on these models
    const budgetTokens = budgetFor(plan.level, facts, max);
    return budgetTokens ? { anthropic: { thinking: { type: 'enabled', budgetTokens } } } : {};
  }
  if (plan.kind === 'off') return { anthropic: { thinking: { type: 'disabled' } } }; // Sonnet 5.5: rewritten to between_tools on the wire, see anthropicBodyFixup
  const thinking = { type: 'adaptive', display: 'summarized' } as const;
  // Claude 4.6-4.8 do not think unless asked, so a new chat asks for nothing (facts.ts claudeThinksByDefault).
  if (plan.kind === 'auto') return facts.defaultsOff ? {} : { anthropic: { thinking } };
  // The SDK's effort names stop at low (no "minimal").
  const effort = plan.level === 'minimal' ? 'low' : plan.level;
  return { anthropic: { thinking, effort } };
}

/** Sonnet 5.5's documented "off" is `thinking:{type:"between_tools"}`, a value the AI SDK's option
 *  schema does not know. The SDK is asked for `disabled` (which it accepts); the request body is
 *  rewritten here, in the Anthropic client's fetch (provider-registry.ts), the one place the final
 *  JSON is visible. Pure so a test pins it. Returns the body unchanged for any other request. */
export function anthropicBodyFixup(body: string, modelId: string): string {
  if (!isBetweenToolsOffClaude(modelId) || !body.includes('"disabled"')) return body;
  try {
    const parsed = JSON.parse(body);
    if (parsed?.thinking?.type !== 'disabled') return body;
    parsed.thinking = { type: 'between_tools' };
    return JSON.stringify(parsed);
  } catch { return body; }
}

// ---- OpenAI and the ChatGPT plan -------------------------------------------------------------
// Responses API: `reasoning:{effort, summary:"auto"}` (SDK: reasoningEffort / reasoningSummary).
// Encrypted reasoning content is already requested by chatgpt-model.ts. "Off" is effort "none" only.
function openai(facts: ReasoningFacts, plan: Plan): ReasoningProviderOptions {
  const summary = facts.summaries === false ? {} : { reasoningSummary: 'auto' };
  if (plan.kind === 'off') return { openai: { reasoningEffort: 'none' } };
  if (plan.kind === 'auto') return { openai: { ...summary } };
  return { openai: { reasoningEffort: plan.level, ...summary } };
}

// ---- Google ----------------------------------------------------------------------------------
// `thinkingConfig{includeThoughts:true, thinkingLevel | thinkingBudget}`. Gemini 3.x takes levels
// (the SDK knows minimal..high only); Gemini 2.5 takes a token budget, 0 = off where allowed.
function google(facts: ReasoningFacts, plan: Plan, max: number | undefined): ReasoningProviderOptions {
  if (plan.kind === 'off') return { google: { thinkingConfig: { thinkingBudget: 0 } } };
  if (plan.kind === 'auto') return { google: { thinkingConfig: { includeThoughts: true } } };
  if (facts.control === 'budget') {
    const thinkingBudget = budgetFor(plan.level, facts, max);
    return { google: { thinkingConfig: { includeThoughts: true, ...(thinkingBudget ? { thinkingBudget } : {}) } } };
  }
  const thinkingLevel = plan.level === 'xhigh' || plan.level === 'max' ? 'high' : plan.level;
  return { google: { thinkingConfig: { includeThoughts: true, thinkingLevel } } };
}

// ---- OpenRouter ------------------------------------------------------------------------------
// `reasoning:{effort}`; "off" = effort "none" (facts.canTurnOff already limits it to models that list it).
// Claude through OpenRouter: its effort travels as the top-level `verbosity`, which OpenRouter maps to Anthropic's
// output_config.effort (`reasoning.effort` is ignored for adaptive Claude; Hermes #43432), plus `reasoning:{enabled:true}`
// and nothing else in `reasoning`.
// WHY the switch (Destin, 2026-12-19: "show thinking summaries for ChatGPT and Claude"): without it OpenRouter returns
// Claude's thinking blocks with EMPTY text on some models (Haiku 5.5: 0 characters), so the thinking bubble stayed blank.
// WHY it is safe, measured 2026-12-19 rather than taken from Hermes (#42991, which says any `reasoning` field makes
// OpenRouter send `thinking:disabled` and 400 on tool-continuation turns): Haiku 5.5, Sonnet 5.5 and Opus 5.5, turn 1 ending
// in a tool call, turn 2 sent with the earlier thinking replayed, NOT replayed, or replayed as plain text, switch on and
// off: 30 of 30 answered 200, and with the switch on the thinking text arrived whenever the model thought.
// "Off" is `reasoning:{effort:"none"}` with no switch, offered only where the catalog lists "none" (Haiku 5.5 today; facts.ts):
// measured 2026-12-19, 8 of 8 tool-continuation requests answered with zero thinking tokens.
// WHY `verbosity` and not `textVerbosity` (review F4): OpenRouter goes through @openrouter/ai-sdk-provider, which spreads
// providerOptions.openrouter into the request body VERBATIM (its doGenerate/doStream), so the key must be the wire name.
// The old openai-compatible client renamed `textVerbosity`; this plug-in does not, and would have sent an unknown key.
const CLAUDE_THINKING_TEXT = { reasoning: { enabled: true } } as const;
function openrouter(facts: ReasoningFacts, plan: Plan, modelId: string): ReasoningProviderOptions {
  if (modelId.replace(/^~/, '').startsWith('anthropic/')) {
    // WHY (independent review, 2026-12-21): a Claude that is off by default (4.x) must not be switched on by a new
    // chat, and "off" for it is sending nothing, exactly what OpenRouter does by default.
    if (facts.defaultsOff && (plan.kind === 'auto' || plan.kind === 'off')) return {};
    if (plan.kind === 'auto') return { openrouter: { ...CLAUDE_THINKING_TEXT } };
    if (plan.kind === 'off') return { openrouter: { reasoning: { effort: 'none' } } };
    // Claude before 4.6 has no effort setting of its own; OpenRouter turns reasoning.effort into a thinking budget.
    if (!claudeIsAdaptive(modelId)) return { openrouter: { reasoning: { effort: plan.level === 'minimal' ? 'low' : plan.level } } };
    return { openrouter: { verbosity: plan.level === 'minimal' ? 'low' : plan.level, ...CLAUDE_THINKING_TEXT } };
  }
  if (plan.kind === 'auto') return {};
  if (plan.kind === 'off') return { openrouter: { reasoning: { effort: 'none' } } };
  return { openrouter: { reasoning: { effort: plan.level } } };
}

// ---- DeepSeek, Kimi and other custom endpoints -----------------------------------------------
// `reasoning_effort` (the SDK's `reasoningEffort`, read under the fixed key `openaiCompatible`).
// DeepSeek and Moonshot also want `thinking:{type}` every request, and Moonshot 400s when both a
// toggle and an effort are sent (Hermes https://github.com/NousResearch/hermes-agent/blob/main/agent/reasoning_effort.py thinking_toggle_extras), so for those
// "off" is the toggle alone.
const TOGGLE_FAMILY = /deepseek|kimi|moonshot/i;
function compatible(plan: Plan, modelId: string, optionsKey: string | undefined): ReasoningProviderOptions {
  if (plan.kind === 'auto') return {};
  const toggle = TOGGLE_FAMILY.test(modelId) && optionsKey;
  if (plan.kind === 'off') {
    return toggle ? { [optionsKey!]: { thinking: { type: 'disabled' } } } : { openaiCompatible: { reasoningEffort: 'none' } };
  }
  return {
    openaiCompatible: { reasoningEffort: plan.level },
    ...(toggle ? { [optionsKey!]: { thinking: { type: 'enabled' } } } : {}),
  };
}

// ---- Local llama.cpp -------------------------------------------------------------------------
// `thinking_budget_tokens` (+ `reasoning_budget_message`, said when the budget runs out) caps the
// reasoning so the engine stops thinking and answers (pi thinkingTokenBudgetField; verified in
// llama.cpp b13146). "Off" is the chat template's `enable_thinking:false`.
const LOCAL_BUDGET_MESSAGE = 'Thinking budget reached. I will answer now.';
function local(facts: ReasoningFacts, plan: Plan, max: number | undefined, optionsKey: string | undefined): ReasoningProviderOptions {
  if (!optionsKey) return {};
  // WHY a new chat (and Max) still sends a limit here: a local engine has no default of its own, so with
  // nothing sent a model can think until the cap and answer nothing (a Qwen model thought 18 minutes about a
  // 3D cat). The limit only keeps the answer's room (thinkingBudgetFor); it is not a cut to save time.
  if (plan.kind === 'auto' || (plan.kind === 'level' && plan.level === 'max')) {
    const budget = max ? thinkingBudgetFor(max) : 0;
    if (budget > 0) return { [optionsKey]: { thinking_budget_tokens: budget, reasoning_budget_message: LOCAL_BUDGET_MESSAGE } };
    // WHY (independent review, 2026-12-21): a reply allowance too small to leave the answer its 1,024 tokens used to
    // send nothing, which is NO limit: the model could think through the whole allowance and answer nothing, the very
    // case this limit exists for. With no room to think, thinking is switched off instead.
    return max ? { [optionsKey]: { chat_template_kwargs: { enable_thinking: false } } } : {};
  }
  if (plan.kind === 'off') return { [optionsKey]: { chat_template_kwargs: { enable_thinking: false } } };
  const budget = budgetFor(plan.level, facts, max);
  return budget ? { [optionsKey]: { thinking_budget_tokens: budget, reasoning_budget_message: LOCAL_BUDGET_MESSAGE } } : {};
}

/** The SDK's providerOptions key for an openai-compatible model: the part of `model.provider` before
 *  the first dot (openai-compatible/dist: `providerOptionsName`). undefined for anything else. */
export function optionsKeyOf(model: unknown): string | undefined {
  const p = (model as { provider?: unknown } | null)?.provider;
  return typeof p === 'string' && p.includes('.') ? p.split('.')[0].trim() || undefined : undefined;
}

/** Merge reasoning options under the options a caller already has: same provider key merges key by
 *  key, the caller's own value winning on a clash (it was set deliberately). */
export function mergeProviderOptions(base: ReasoningProviderOptions | undefined, extra: ReasoningProviderOptions): ReasoningProviderOptions {
  const out: ReasoningProviderOptions = { ...(base ?? {}) };
  for (const [k, v] of Object.entries(extra)) out[k] = { ...v, ...(out[k] ?? {}) };
  return out;
}
