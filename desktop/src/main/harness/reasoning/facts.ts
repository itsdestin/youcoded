// Model thinking facts from the three catalogs, plus provider rules the catalogs lack.
import type { ReasoningFacts, ReasoningLevel } from '../../../shared/reasoning-types';
import { isReasoningLevel } from '../../../shared/reasoning-types';
import { clampLevel, normalizeLevels } from './effort';

function isObj(x: unknown): x is Record<string, any> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

// Claude families whose thinking cannot be disabled (HTTP 400). When in doubt add a family: a missing
// entry 400s the turn, a spurious one only leaves thinking on.
const MANDATORY_THINKING = ['claude-fable', 'claude-mythos', 'claude-opus-5-5', 'claude-opus-5.5'];
// Their "off" is `between_tools`; `disabled` answers 400.
const BETWEEN_TOOLS_OFF = ['claude-sonnet-5-5', 'claude-sonnet-5.5'];

// Default effort "medium" (others "high").
const CLAUDE_MEDIUM_DEFAULT = ['claude-opus-5-5', 'claude-opus-5.5', 'claude-haiku-5-5', 'claude-haiku-5.5'];

const has = (id: string, list: readonly string[]) => { const m = id.toLowerCase(); return list.some((v) => m.includes(v)); };
const isMandatoryThinkingClaude = (modelId: string) => has(modelId, MANDATORY_THINKING);
export const isBetweenToolsOffClaude = (modelId: string) => has(modelId, BETWEEN_TOOLS_OFF);

// Which generation, by version not the catalog's options: models.dev lists an effort for Opus 4.5 but
// Anthropic 400s adaptive thinking below 4.6. 4.6-4.8 are adaptive yet do not think unless asked;
// only 5+, Fable and Mythos do by default.
// [major, minor] from any spelling; a date suffix is not a minor version.
export function claudeVersion(modelId: string): [number, number] | undefined {
  const id = modelId.toLowerCase();
  if (/claude-(?:fable|mythos)/.test(id)) return [5, 0];
  const m = /claude-(?:(?:opus|sonnet|haiku)-)?(\d+)(?:[-.](\d{1,2})(?!\d))?/.exec(id);
  if (!m) return undefined;
  return [Number(m[1]), m[2] === undefined ? 0 : Number(m[2])];
}
// 4.6 and later; unknown ids true.
export function claudeIsAdaptive(modelId: string): boolean {
  const v = claudeVersion(modelId);
  return !v || v[0] > 4 || (v[0] === 4 && v[1] >= 6);
}
// 5 and later; unknown ids true.
export function claudeThinksByDefault(modelId: string): boolean {
  const v = claudeVersion(modelId);
  return !v || v[0] >= 5;
}

// OpenRouter `reasoning: { mandatory, default_enabled?, supported_efforts?, default_effort? }`.
// "none" is the off switch, not a level; off is offered only when listed and not mandatory.
export function factsFromOpenRouter(raw: unknown, _modelId: string): ReasoningFacts | undefined {
  if (!isObj(raw)) return undefined;
  const efforts = Array.isArray(raw.supported_efforts) ? raw.supported_efforts : undefined;
  const levels = normalizeLevels(efforts ?? []);
  const hasNone = !!efforts?.includes('none');
  const mandatory = raw.mandatory === true;
  // No efforts but `default_enabled` present: a plain switch.
  const switchOnly = !efforts && typeof raw.default_enabled === 'boolean';
  const facts: ReasoningFacts = {
    levels,
    canTurnOff: !mandatory && (hasNone || switchOnly),
    control: levels.length > 0 ? 'effort' : 'toggle',
  };
  if (mandatory) facts.mandatory = true;
  // Off by default (default_enabled:false, or Claude before 5): a new chat sends nothing rather than
  // switching paid thinking on. `~anthropic/...` aliases are read as the Claude they name.
  const id = _modelId.replace(/^~/, '');
  // ":thinking" variants always think.
  const claude = id.startsWith('anthropic/') && !/:thinking/.test(id);
  if (!mandatory && (raw.default_enabled === false || (claude && !claudeThinksByDefault(id)))) {
    facts.defaultsOff = true;
    // Claude's "off" is sending nothing, so always possible; others need "none" listed.
    if (claude) facts.canTurnOff = true;
    // Older Claude rows list no levels but take a budget.
    if (claude && levels.length === 0) { facts.levels = ['low', 'medium', 'high']; facts.control = 'effort'; }
  } else if (isReasoningLevel(raw.default_effort)) facts.defaultLevel = raw.default_effort;
  return facts;
}

// ---- models.dev (`reasoning`, `reasoning_options`) -------------------------------------------
type ProviderKind = 'anthropic' | 'openai' | 'google' | 'openai-compatible';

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
    // Budget-only models: levels map to budgets (wire.ts).
    levels = ['low', 'medium', 'high'];
    facts.levels = levels;
    facts.control = 'budget';
    facts.budget = { ...(typeof budget.min === 'number' ? { min: budget.min } : {}), ...(typeof budget.max === 'number' ? { max: budget.max } : {}) };
  }
  if (kind === 'anthropic' && !claudeIsAdaptive(modelId)) {
    // Claude before 4.6 takes only a budget.
    levels = ['low', 'medium', 'high'];
    facts.levels = levels;
    facts.control = 'budget';
    facts.budget = { min: typeof budget?.min === 'number' ? budget.min : 1024, ...(typeof budget?.max === 'number' ? { max: budget.max } : {}) };
  }
  if (kind === 'anthropic') {
    // Adaptive Claude thinks by default, so "off" must be sent; budget-only Claude is off unless asked.
    if (isMandatoryThinkingClaude(modelId)) facts.mandatory = true;
    facts.canTurnOff = !isMandatoryThinkingClaude(modelId);
    // models.dev lacks the default level; Anthropic documents it. Budget-only Claude defaults Off.
    if (facts.control === 'budget') facts.defaultsOff = true;
    // Adaptive but off by default (4.6-4.8).
    else if (!claudeThinksByDefault(modelId)) facts.defaultsOff = true;
    else if (facts.control === 'effort') facts.defaultLevel = clampLevel(has(modelId, CLAUDE_MEDIUM_DEFAULT) ? 'medium' : 'high', levels);
  } else if (kind === 'google') {
    // Budget 0 turns Gemini 2.5 Flash off; 3.x and 2.5 Pro cannot.
    facts.canTurnOff = toggle || facts.budget?.min === 0;
  } else {
    facts.canTurnOff = hasNone || toggle;
  }
  return facts;
}

// Empty list = does not reason. Levels outside our ladder are dropped, never guessed onto a rung.
export function factsFromChatGpt(row: unknown): ReasoningFacts | undefined {
  if (!isObj(row) || !Array.isArray(row.supported_reasoning_levels) || row.supported_reasoning_levels.length === 0) return undefined;
  const names = row.supported_reasoning_levels.map((l: unknown) => (isObj(l) ? l.effort : l));
  const facts: ReasoningFacts = { levels: normalizeLevels(names), canTurnOff: names.includes('none'), control: 'effort' };
  if (isReasoningLevel(row.default_reasoning_level)) facts.defaultLevel = row.default_reasoning_level;
  if (row.supports_reasoning_summary_parameter === false) facts.summaries = false;
  return facts;
}

// llama-server does not say whether a model thinks, so match the family name.
const LOCAL_THINKING_FAMILY = /qwen3|qwq|deepseek-r1|gpt-oss|magistral|glm-4\.[5-9]|smollm3|phi-4-reasoning|nemotron/i;
export function factsForLocalModel(modelId: string): ReasoningFacts | undefined {
  if (!LOCAL_THINKING_FAMILY.test(modelId)) return undefined;
  // "max" (the default) = no limit but the emergency one; Minimal to High start replies sooner.
  return { levels: ['minimal', 'low', 'medium', 'high', 'max'] as ReasoningLevel[], canTurnOff: true, control: 'budget', defaultLevel: 'max' };
}
