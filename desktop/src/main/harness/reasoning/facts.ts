// Model facts about thinking, read from the three catalogs the app already downloads, plus the few
// provider rules the catalogs do not carry.
//
// WHY (plan §1a): the catalogs used to be reduced to one "reasons: yes/no" flag that nothing read.
// The level list, the default level and "can it be switched off" were thrown away at download time.
// Ported from pi `thinkingLevelMap` / opencode's variant table (level lists) and Hermes
// `https://github.com/NousResearch/hermes-agent/blob/main/agent/anthropic_adapter.py` (which Claude families cannot be switched off).
import type { ReasoningFacts, ReasoningLevel } from '../../../shared/reasoning-types';
import { isReasoningLevel } from '../../../shared/reasoning-types';
import { clampLevel, normalizeLevels } from './effort';

function isObj(x: unknown): x is Record<string, any> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

// ---- Claude families (Hermes https://github.com/NousResearch/hermes-agent/blob/main/agent/anthropic_adapter.py:100-110) ----------------------------------
// Thinking is mandatory: `thinking:{type:"disabled"}` answers HTTP 400. A missing entry here 400s the
// turn; a spurious one only leaves thinking on, so when in doubt a family belongs in this list.
const MANDATORY_THINKING = ['claude-fable', 'claude-mythos', 'claude-opus-5-5', 'claude-opus-5.5'];
// Their documented "off" is `thinking:{type:"between_tools"}` (short notes between tool calls);
// plain `disabled` answers 400 there with a message pointing at it.
const BETWEEN_TOOLS_OFF = ['claude-sonnet-5-5', 'claude-sonnet-5.5'];

// Claude models whose documented default effort is "medium" (the rest default to "high").
const CLAUDE_MEDIUM_DEFAULT = ['claude-opus-5-5', 'claude-opus-5.5', 'claude-haiku-5-5', 'claude-haiku-5.5'];

const has = (id: string, list: readonly string[]) => { const m = id.toLowerCase(); return list.some((v) => m.includes(v)); };
const isMandatoryThinkingClaude = (modelId: string) => has(modelId, MANDATORY_THINKING);
export const isBetweenToolsOffClaude = (modelId: string) => has(modelId, BETWEEN_TOOLS_OFF);

// ---- Which Claude generation (independent review, 2026-12-21) --------------------------------
// WHY by version and not by the catalog's option list: models.dev lists an effort option for Opus 4.5, so it was treated
// as "adaptive" Claude and sent `thinking:{type:"adaptive"}` — which Anthropic refuses below 4.6 (HTTP 400, every
// request). And "adaptive" does not mean "thinks by default": on Claude 4.6, 4.7 and 4.8 a request with no thinking
// field does not think (Anthropic's model docs; OpenRouter's catalog says the same: default_enabled false on Opus 4.6-4.8).
// Only Claude 5 and later, Fable and Mythos think when nothing is sent.
/** Claude's generation as [major, minor], read from any spelling (claude-opus-4-5-20251101, anthropic/claude-sonnet-4.6,
 *  claude-3-7-sonnet). A date suffix is not a minor version. undefined when the id is not a recognisable Claude. */
export function claudeVersion(modelId: string): [number, number] | undefined {
  const id = modelId.toLowerCase();
  if (/claude-(?:fable|mythos)/.test(id)) return [5, 0];
  const m = /claude-(?:(?:opus|sonnet|haiku)-)?(\d+)(?:[-.](\d{1,2})(?!\d))?/.exec(id);
  if (!m) return undefined;
  return [Number(m[1]), m[2] === undefined ? 0 : Number(m[2])];
}
/** Claude that takes `thinking:{type:"adaptive"}` (4.6 and later). Unknown ids: true (new models are adaptive). */
export function claudeIsAdaptive(modelId: string): boolean {
  const v = claudeVersion(modelId);
  return !v || v[0] > 4 || (v[0] === 4 && v[1] >= 6);
}
/** Claude that thinks when no thinking field is sent (5 and later). Unknown ids: true (keep the catalog's reading). */
export function claudeThinksByDefault(modelId: string): boolean {
  const v = claudeVersion(modelId);
  return !v || v[0] >= 5;
}

// ---- OpenRouter (/models row `reasoning`) ----------------------------------------------------
/** OpenRouter `reasoning: { mandatory, default_enabled?, supported_efforts?, default_effort? }`.
 *  "none" in supported_efforts is the off switch, not a level. Claude follows the same rule as every
 *  other model: off is offered when the row lists "none" and is not mandatory (today Haiku 5.5; Sonnet
 *  and Opus 5.5 are mandatory). WHY no Claude exception any more: Hermes (issue #42991) reported that a
 *  `reasoning` field on Claude 400s on tool-continuation turns, but on 2026-12-19 Haiku 5.5 with
 *  `reasoning:{effort:"none"}` answered 8 of 8 tool-continuation requests (thinking replayed or not,
 *  switching off and back on mid-task) with zero thinking tokens when off. */
export function factsFromOpenRouter(raw: unknown, _modelId: string): ReasoningFacts | undefined {
  if (!isObj(raw)) return undefined;
  const efforts = Array.isArray(raw.supported_efforts) ? raw.supported_efforts : undefined;
  const levels = normalizeLevels(efforts ?? []);
  const hasNone = !!efforts?.includes('none');
  const mandatory = raw.mandatory === true;
  // A model that lists no efforts but says it can be on or off (`default_enabled` present) is a plain switch.
  const switchOnly = !efforts && typeof raw.default_enabled === 'boolean';
  const facts: ReasoningFacts = {
    levels,
    canTurnOff: !mandatory && (hasNone || switchOnly),
    control: levels.length > 0 ? 'effort' : 'toggle',
  };
  if (mandatory) facts.mandatory = true;
  // WHY (independent review, 2026-12-21): a model that does not think unless asked (OpenRouter says so with
  // default_enabled:false; for Claude before 5 Anthropic says so even where the row is silent) is OFF by default.
  // A new chat then sends nothing and the picker shows Off, instead of quietly switching thinking on and paying for it.
  // Strip OpenRouter's alias prefix (~anthropic/...) so an alias is read as the Claude it names.
  const id = _modelId.replace(/^~/, '');
  // A ":thinking" variant thinks on OpenRouter's side whatever is sent, so it is never "off by default" (second review).
  const claude = id.startsWith('anthropic/') && !/:thinking/.test(id);
  if (!mandatory && (raw.default_enabled === false || (claude && !claudeThinksByDefault(id)))) {
    facts.defaultsOff = true;
    // For Claude, off is simply "send nothing" (wire.ts), so it can always be off. Any other model keeps the catalog's
    // own rule ("none" listed), because its off is sent as effort "none" (second review).
    if (claude) facts.canTurnOff = true;
    // Older Claude rows list no levels (Opus 4.5, 4.1, Sonnet 4.5): OpenRouter turns reasoning.effort into a thinking
    // budget for them, so the three classic levels are offered, like the same models with an Anthropic key.
    if (claude && levels.length === 0) { facts.levels = ['low', 'medium', 'high']; facts.control = 'effort'; }
  } else if (isReasoningLevel(raw.default_effort)) facts.defaultLevel = raw.default_effort;
  return facts;
}

// ---- models.dev (`reasoning`, `reasoning_options`) -------------------------------------------
type ProviderKind = 'anthropic' | 'openai' | 'google' | 'openai-compatible';

/** models.dev row → facts. Absent when the row does not say the model reasons. */
export function factsFromModelsDev(row: unknown, kind: ProviderKind, modelId: string): ReasoningFacts | undefined {
  if (!isObj(row) || row.reasoning !== true) return undefined;
  const options = Array.isArray(row.reasoning_options) ? row.reasoning_options.filter(isObj) : [];
  const effort = options.find((o) => o.type === 'effort');
  const budget = options.find((o) => o.type === 'budget_tokens');
  const toggle = options.some((o) => o.type === 'toggle');
  const listed: unknown[] = Array.isArray(effort?.values) ? effort.values : [];
  const hasNone = listed.includes('none');
  let levels = normalizeLevels(listed);
  const facts: ReasoningFacts = { levels, canTurnOff: false, control: levels.length > 0 ? 'effort' : 'toggle' };
  if (levels.length === 0 && budget) {
    // A model steered only by a token budget (older Claude, Gemini 2.5): the three classic levels map to budgets (wire.ts).
    levels = ['low', 'medium', 'high'];
    facts.levels = levels;
    facts.control = 'budget';
    facts.budget = { ...(typeof budget.min === 'number' ? { min: budget.min } : {}), ...(typeof budget.max === 'number' ? { max: budget.max } : {}) };
  }
  if (kind === 'anthropic' && !claudeIsAdaptive(modelId)) {
    // Claude before 4.6 is steered ONLY by a token budget, whatever else its row lists (see claudeVersion above).
    levels = ['low', 'medium', 'high'];
    facts.levels = levels;
    facts.control = 'budget';
    facts.budget = { min: typeof budget?.min === 'number' ? budget.min : 1024, ...(typeof budget?.max === 'number' ? { max: budget.max } : {}) };
  }
  if (kind === 'anthropic') {
    // Adaptive Claude thinks by default, so "off" only works if it is sent, and the families above refuse it.
    // A budget-only (older) Claude is off unless a budget is sent, so "off" is simply not asking.
    if (isMandatoryThinkingClaude(modelId)) facts.mandatory = true;
    facts.canTurnOff = !isMandatoryThinkingClaude(modelId);
    // models.dev does not carry the default level; Anthropic documents it (effort "medium" on
    // Opus 5.5 and Haiku 5.5, "high" on every other effort model). Knowing it lets the picker
    // highlight the level the model really uses while the request sends nothing.
    // A budget-only (older) Claude does not think unless a budget is sent, so its default is Off.
    if (facts.control === 'budget') facts.defaultsOff = true;
    // Adaptive but not thinking by default (Claude 4.6-4.8): a new chat sends nothing, which means no thinking.
    else if (!claudeThinksByDefault(modelId)) facts.defaultsOff = true;
    else if (facts.control === 'effort') facts.defaultLevel = clampLevel(has(modelId, CLAUDE_MEDIUM_DEFAULT) ? 'medium' : 'high', levels);
  } else if (kind === 'google') {
    // Gemini 2.5 Flash: a budget of 0 turns thinking off (models.dev lists it as a toggle or min 0). Gemini 3.x and 2.5 Pro cannot.
    facts.canTurnOff = toggle || facts.budget?.min === 0;
  } else {
    facts.canTurnOff = hasNone || toggle;
  }
  return facts;
}

// ---- ChatGPT (/codex/models `supported_reasoning_levels`) ------------------------------------
/** `[{effort:'low'}, …]` → facts. An empty or missing list is a model that does not reason.
 *  Levels outside our ladder (the plan's "ultra") are dropped, never guessed onto a rung. */
export function factsFromChatGpt(row: unknown): ReasoningFacts | undefined {
  if (!isObj(row) || !Array.isArray(row.supported_reasoning_levels) || row.supported_reasoning_levels.length === 0) return undefined;
  const names = row.supported_reasoning_levels.map((l: unknown) => (isObj(l) ? l.effort : l));
  const facts: ReasoningFacts = { levels: normalizeLevels(names), canTurnOff: names.includes('none'), control: 'effort' };
  if (isReasoningLevel(row.default_reasoning_level)) facts.defaultLevel = row.default_reasoning_level;
  if (row.supports_reasoning_summary_parameter === false) facts.summaries = false;
  return facts;
}

// ---- Local models ----------------------------------------------------------------------------
// WHY a name list: llama-server's model list does not say whether a model thinks, so the only
// honest source is the family name. A model that is not here keeps today's behaviour (nothing sent).
const LOCAL_THINKING_FAMILY = /qwen3|qwq|deepseek-r1|gpt-oss|magistral|glm-4\.[5-9]|smollm3|phi-4-reasoning|nemotron/i;
export function factsForLocalModel(modelId: string): ReasoningFacts | undefined {
  if (!LOCAL_THINKING_FAMILY.test(modelId)) return undefined;
  // "max" = no limit except the emergency one (thinkingBudgetFor: the answer always keeps a quarter of the
  // reply allowance). It is the default, as no competitor limits local thinking by default (Destin, 2026-12-19);
  // Minimal to High are real, smaller limits a user can pick to make replies start sooner.
  return { levels: ['minimal', 'low', 'medium', 'high', 'max'] as ReasoningLevel[], canTurnOff: true, control: 'budget', defaultLevel: 'max' };
}
