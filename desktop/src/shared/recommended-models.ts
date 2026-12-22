// The model switcher's bottom bands: Claude Code aliases, the ChatGPT plan's families, and curated OpenRouter endpoints.
//
// A static OpenRouter list is safe: the picker intersects it with the LIVE catalog, so dead endpoints drop out.
// The `~` prefix on some ids is real (OpenRouter's auto-updating "latest" aliases): ids must be byte-identical.

/** Recommended OpenRouter endpoints, in display (curation) order. */
export const RECOMMENDED_OPENROUTER_MODELS = [
  '~deepseek/deepseek-pro-latest',
  '~deepseek/deepseek-flash-latest',
  '~z-ai/glm-flash-latest',
  '~openai/gpt-luna-latest',
  '~openai/gpt-terra-latest',
  '~openai/gpt-astra-latest',
  '~openai/gpt-sol-latest',
  '~moonshotai/kimi-latest',
  'moonshotai/kimi-k3',
  '~x-ai/grok-latest',
  '~google/gemini-flash-latest',
  '~google/gemini-pro-latest',
] as const;

const RECOMMENDED_SET: ReadonlySet<string> = new Set(RECOMMENDED_OPENROUTER_MODELS);

/** True when this catalog id is one of the curated OpenRouter recommendations. */
export function isRecommendedOpenRouterModel(modelId: string): boolean {
  return RECOMMENDED_SET.has(modelId);
}

/**
 * The ChatGPT plan's model families, in display order. Matched on the FAMILY word, never a pinned id (the plan
 * re-versions server-side). Only plan-provider rows go through this: the same word in an OpenRouter id is a
 * different endpoint.
 */
const CHATGPT_PLAN_FAMILIES = ['luna', 'terra', 'sol', 'astra'] as const;
export type ChatGptPlanFamily = typeof CHATGPT_PLAN_FAMILIES[number];

/** The plan family a ChatGPT catalog id belongs to, or null when it is none
 *  of the four (base models, mini, codex tooling — searchable, not banded). */
export function chatgptPlanFamily(modelId: string): ChatGptPlanFamily | null {
  const id = modelId.toLowerCase();
  for (const family of CHATGPT_PLAN_FAMILIES) {
    // Match slug tokens: `gpt-console` contains `sol` but is not Sol.
    if (id.split('-').includes(family)) return family;
  }
  return null;
}

/**
 * A connected first-party plan REPLACES only the OpenRouter recommendations it duplicates (per family, and only if
 * the plan actually lists that family); other providers' rows stay.
 */

/** The recommended OpenRouter ids naming the ChatGPT plan's own families
 *  (gpt luna/terra/sol/astra latest). */
export function isGptFamilyRecommendation(modelId: string): boolean {
  return modelId.startsWith('~openai/gpt-')
    && CHATGPT_PLAN_FAMILIES.some((f) => modelId.includes(`-${f}-`));
}

/** The plan family a GPT recommendation covers, or null. */
export function gptFamilyRecommendationFor(modelId: string): ChatGptPlanFamily | null {
  if (!isGptFamilyRecommendation(modelId)) return null;
  const id = modelId.toLowerCase();
  return CHATGPT_PLAN_FAMILIES.find((f) => id.includes(`-${f}-`)) ?? null;
}

/** Recommended ids naming Claude Code's own models. None today; written against the family so a future one is
 *  replaced by a connected Claude Code too. */
export function isClaudeFamilyRecommendation(modelId: string): boolean {
  return modelId.startsWith('~anthropic/claude-');
}

/** Assistant settings → General toggle: absent = shown; `'1'` = recommendations hidden. */
export const RECOMMENDED_MODELS_HIDDEN_KEY = 'youcoded-recommended-models-hidden';
