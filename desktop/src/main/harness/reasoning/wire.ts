// What to send a provider for thinking effort, and to get summaries shown. One pure per-provider table
// so the harness stays provider-ignorant.
// Effective effort per request = `stepEffortOverride ?? chatEffort`. The override is set for one step
// (recovery retries with 'off'); 'off' on a model that cannot be switched off becomes its lowest level.
// AUTO sends nothing about how hard (no surprise cost) but still asks for thinking summaries.
import type { ProfileProviderType } from '../capability-profile';
import type { ChatEffort, EffortLevel, ReasoningFacts, ReasoningLevel } from '../../../shared/reasoning-types';
import { clampLevel, lowestEffort } from './effort';
import { claudeIsAdaptive, isBetweenToolsOffClaude } from './facts';
import { thinkingBudgetFor } from '../../providers/output-cap';

// `any`: each provider has its own shape.
export type ReasoningProviderOptions = Record<string, Record<string, any>>;

export interface ResolveReasoningInput {
  facts: ReasoningFacts | undefined;
  provider: ProfileProviderType;
  modelId: string;
  effort: ChatEffort;
  maxOutputTokens?: number;
  /** providerOptions key for openai-compatible models (see optionsKeyOf). */
  optionsKey?: string;
}

const APP_DEFAULT_LEVEL: ReasoningLevel = 'medium';

type Plan = { kind: 'auto' } | { kind: 'off' } | { kind: 'level'; level: ReasoningLevel };

export function planFor(facts: ReasoningFacts, effort: ChatEffort): Plan {
  // "auto": if the provider publishes its default, send nothing; else send and show the app's own.
  if (effort === 'auto') {
    if (facts.defaultLevel || facts.defaultsOff || facts.levels.length === 0) return { kind: 'auto' };
    return { kind: 'level', level: clampLevel(APP_DEFAULT_LEVEL, facts.levels) };
  }
  let want: EffortLevel = effort;
  if (want === 'off') {
    if (facts.canTurnOff) return { kind: 'off' };
    // Cannot be switched off: the lowest allowed.
    const lowest = lowestEffort(facts);
    if (!lowest || lowest === 'off') return { kind: 'auto' };
    want = lowest;
  }
  // A switch-only model: any level is "on".
  if (facts.levels.length === 0) return { kind: 'auto' };
  return { kind: 'level', level: clampLevel(want as ReasoningLevel, facts.levels) };
}

// Token budgets per level for budget-steered models.
const BUDGETS: Record<ReasoningLevel, number> = { minimal: 1024, low: 2048, medium: 8192, high: 16384, xhigh: 32768, max: 32768 };
// The answer always keeps at least this much of the cap.
const MIN_ANSWER_TOKENS = 1024;

// Table value, at most half the cap and leaving MIN_ANSWER_TOKENS, within the model's range.
// undefined = no room.
export function budgetFor(level: ReasoningLevel, facts: ReasoningFacts, maxOutputTokens: number | undefined): number | undefined {
  let b = BUDGETS[level];
  if (maxOutputTokens && maxOutputTokens > 0) b = Math.min(b, Math.floor(maxOutputTokens / 2), maxOutputTokens - MIN_ANSWER_TOKENS);
  if (facts.budget?.max !== undefined) b = Math.min(b, facts.budget.max);
  const min = facts.budget?.min ?? 1;
  return b >= min && b > 0 ? b : undefined;
}

export function resolveRequestReasoning(input: ResolveReasoningInput): ReasoningProviderOptions {
  const { facts, provider, modelId } = input;
  // Unknown: send nothing; some providers refuse a summary request on a non-thinking model.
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

// Anthropic. Adaptive Claude (4.6+) takes `thinking:{type:"adaptive"}` + `effort`; older Claude takes
// a token budget and is off without one.
function anthropic(facts: ReasoningFacts, plan: Plan, modelId: string, max: number | undefined): ReasoningProviderOptions {
  if (facts.control === 'budget') {
    if (plan.kind !== 'level') return {}; // auto and off both mean "do not ask for thinking" on these models
    const budgetTokens = budgetFor(plan.level, facts, max);
    return budgetTokens ? { anthropic: { thinking: { type: 'enabled', budgetTokens } } } : {};
  }
  if (plan.kind === 'off') return { anthropic: { thinking: { type: 'disabled' } } }; // Sonnet 5.5: rewritten to between_tools on the wire, see anthropicBodyFixup
  const thinking = { type: 'adaptive', display: 'summarized' } as const;
  // 4.6-4.8 think only when asked, so a new chat asks nothing (facts.ts claudeThinksByDefault).
  if (plan.kind === 'auto') return facts.defaultsOff ? {} : { anthropic: { thinking } };
  // No "minimal" in the SDK.
  const effort = plan.level === 'minimal' ? 'low' : plan.level;
  return { anthropic: { thinking, effort } };
}

// The SDK's schema does not know Sonnet 5.5's "off" (`between_tools`): send `disabled` and rewrite the
// body in provider-registry.ts's fetch. Unchanged for any other request.
export function anthropicBodyFixup(body: string, modelId: string): string {
  if (!isBetweenToolsOffClaude(modelId) || !body.includes('"disabled"')) return body;
  try {
    const parsed = JSON.parse(body);
    if (parsed?.thinking?.type !== 'disabled') return body;
    parsed.thinking = { type: 'between_tools' };
    return JSON.stringify(parsed);
  } catch { return body; }
}

// OpenAI and the ChatGPT plan: `reasoning:{effort, summary:"auto"}`; "off" is effort "none".
function openai(facts: ReasoningFacts, plan: Plan): ReasoningProviderOptions {
  const summary = facts.summaries === false ? {} : { reasoningSummary: 'auto' };
  if (plan.kind === 'off') return { openai: { reasoningEffort: 'none' } };
  if (plan.kind === 'auto') return { openai: { ...summary } };
  return { openai: { reasoningEffort: plan.level, ...summary } };
}

// Google: Gemini 3.x takes levels (minimal..high), 2.5 a token budget (0 = off where allowed).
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

// OpenRouter: `reasoning:{effort}`; "off" = effort "none" where listed.
// Claude: effort travels as top-level `verbosity` (`reasoning.effort` is ignored for adaptive Claude)
// plus `reasoning:{enabled:true}`, without which some models return empty thinking text. That switch is
// measured safe on tool-continuation turns. The key is `verbosity`, the wire name: this provider
// spreads providerOptions into the body verbatim.
const CLAUDE_THINKING_TEXT = { reasoning: { enabled: true } } as const;
function openrouter(facts: ReasoningFacts, plan: Plan, modelId: string): ReasoningProviderOptions {
  if (modelId.replace(/^~/, '').startsWith('anthropic/')) {
    // A Claude that is off by default must not be switched on by a new chat; its "off" sends nothing.
    if (facts.defaultsOff && (plan.kind === 'auto' || plan.kind === 'off')) return {};
    if (plan.kind === 'auto') return { openrouter: { ...CLAUDE_THINKING_TEXT } };
    if (plan.kind === 'off') return { openrouter: { reasoning: { effort: 'none' } } };
    // Claude before 4.6 has no effort setting; OpenRouter turns reasoning.effort into a budget.
    if (!claudeIsAdaptive(modelId)) return { openrouter: { reasoning: { effort: plan.level === 'minimal' ? 'low' : plan.level } } };
    return { openrouter: { verbosity: plan.level === 'minimal' ? 'low' : plan.level, ...CLAUDE_THINKING_TEXT } };
  }
  if (plan.kind === 'auto') return {};
  if (plan.kind === 'off') return { openrouter: { reasoning: { effort: 'none' } } };
  return { openrouter: { reasoning: { effort: plan.level } } };
}

// DeepSeek, Kimi, other custom endpoints: `reasoning_effort`. DeepSeek and Moonshot also want
// `thinking:{type}`, and Moonshot 400s with both, so "off" is the toggle alone.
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

// Local llama.cpp: `thinking_budget_tokens` caps reasoning; "off" is `enable_thinking:false`.
const LOCAL_BUDGET_MESSAGE = 'Thinking budget reached. I will answer now.';
function local(facts: ReasoningFacts, plan: Plan, max: number | undefined, optionsKey: string | undefined): ReasoningProviderOptions {
  if (!optionsKey) return {};
  // Even a new chat and Max send a limit: with none a local model can think to the cap and answer nothing.
  if (plan.kind === 'auto' || (plan.kind === 'level' && plan.level === 'max')) {
    const budget = max ? thinkingBudgetFor(max) : 0;
    if (budget > 0) return { [optionsKey]: { thinking_budget_tokens: budget, reasoning_budget_message: LOCAL_BUDGET_MESSAGE } };
    // No room for a budget: switch thinking off, since sending nothing means no limit.
    return max ? { [optionsKey]: { chat_template_kwargs: { enable_thinking: false } } } : {};
  }
  if (plan.kind === 'off') return { [optionsKey]: { chat_template_kwargs: { enable_thinking: false } } };
  const budget = budgetFor(plan.level, facts, max);
  return budget ? { [optionsKey]: { thinking_budget_tokens: budget, reasoning_budget_message: LOCAL_BUDGET_MESSAGE } } : {};
}

// The part of `model.provider` before the first dot; undefined otherwise.
export function optionsKeyOf(model: unknown): string | undefined {
  const p = (model as { provider?: unknown } | null)?.provider;
  return typeof p === 'string' && p.includes('.') ? p.split('.')[0].trim() || undefined : undefined;
}

// Same provider key merges key by key; the caller's value wins.
export function mergeProviderOptions(base: ReasoningProviderOptions | undefined, extra: ReasoningProviderOptions): ReasoningProviderOptions {
  const out: ReasoningProviderOptions = { ...(base ?? {}) };
  for (const [k, v] of Object.entries(extra)) out[k] = { ...v, ...(out[k] ?? {}) };
  return out;
}
