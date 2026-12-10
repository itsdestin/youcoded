// Pins the model-picker recommendation rules (exact `~` ids, family matching, plan-replacement predicates) so a list edit or matcher tweak can't silently strand a band.
import { describe, it, expect } from 'vitest';
import {
  RECOMMENDED_OPENROUTER_MODELS,
  isRecommendedOpenRouterModel,
  chatgptPlanFamily,
  isGptFamilyRecommendation,
  gptFamilyRecommendationFor,
  isClaudeFamilyRecommendation,
  RECOMMENDED_MODELS_HIDDEN_KEY,
} from '../src/shared/recommended-models';

describe('isRecommendedOpenRouterModel', () => {
  it('matches every listed id exactly, including the literal ~ prefix', () => {
    for (const id of RECOMMENDED_OPENROUTER_MODELS) expect(isRecommendedOpenRouterModel(id)).toBe(true);
  });
  it('is exact equality: stripped ~, case changes and whitespace do not match', () => {
    expect(isRecommendedOpenRouterModel('openai/gpt-luna-latest')).toBe(false);
    expect(isRecommendedOpenRouterModel('~OpenAI/gpt-luna-latest')).toBe(false);
    expect(isRecommendedOpenRouterModel(' ~openai/gpt-luna-latest')).toBe(false);
    expect(isRecommendedOpenRouterModel('')).toBe(false);
  });
  it('has no duplicate ids', () => {
    expect(new Set(RECOMMENDED_OPENROUTER_MODELS).size).toBe(RECOMMENDED_OPENROUTER_MODELS.length);
  });
});

describe('chatgptPlanFamily', () => {
  it('finds the family word in versioned ids, case-insensitively', () => {
    expect(chatgptPlanFamily('gpt-5.6-luna')).toBe('luna');
    expect(chatgptPlanFamily('GPT-5.6-Terra')).toBe('terra');
    expect(chatgptPlanFamily('gpt-6-astra-mini')).toBe('astra');
    expect(chatgptPlanFamily('gpt-5.5-sol')).toBe('sol');
  });
  it('requires a whole slug token (gpt-console is not Sol)', () => {
    expect(chatgptPlanFamily('gpt-console')).toBeNull();
    expect(chatgptPlanFamily('gpt-solar')).toBeNull();
  });
  it('returns null for non-family models', () => {
    expect(chatgptPlanFamily('gpt-5.5')).toBeNull();
    expect(chatgptPlanFamily('gpt-5-codex-mini')).toBeNull();
    expect(chatgptPlanFamily('')).toBeNull();
  });
});

describe('GPT family recommendations', () => {
  it('flags the four recommended ~openai latest aliases and maps each to its family', () => {
    const expected: Record<string, string> = {
      '~openai/gpt-luna-latest': 'luna',
      '~openai/gpt-terra-latest': 'terra',
      '~openai/gpt-astra-latest': 'astra',
      '~openai/gpt-sol-latest': 'sol',
    };
    for (const [id, fam] of Object.entries(expected)) {
      expect(isGptFamilyRecommendation(id)).toBe(true);
      expect(gptFamilyRecommendationFor(id)).toBe(fam);
    }
  });
  it('ignores non-GPT recommendations and plain openai ids', () => {
    expect(isGptFamilyRecommendation('~deepseek/deepseek-pro-latest')).toBe(false);
    expect(isGptFamilyRecommendation('openai/gpt-6-astra')).toBe(false);
    expect(isGptFamilyRecommendation('~openai/gpt-5-latest')).toBe(false);
    expect(gptFamilyRecommendationFor('~x-ai/grok-latest')).toBeNull();
  });
  it('every listed ~openai/gpt id is a family recommendation', () => {
    for (const id of RECOMMENDED_OPENROUTER_MODELS.filter((i) => i.startsWith('~openai/gpt-'))) {
      expect(gptFamilyRecommendationFor(id)).not.toBeNull();
    }
  });
});

describe('isClaudeFamilyRecommendation', () => {
  it('matches ~anthropic/claude- ids only', () => {
    expect(isClaudeFamilyRecommendation('~anthropic/claude-sonnet-latest')).toBe(true);
    expect(isClaudeFamilyRecommendation('anthropic/claude-sonnet')).toBe(false);
    expect(isClaudeFamilyRecommendation('~openai/gpt-sol-latest')).toBe(false);
  });
  it('no claude id is currently recommended', () => {
    expect(RECOMMENDED_OPENROUTER_MODELS.some(isClaudeFamilyRecommendation)).toBe(false);
  });
});

it('hidden-toggle storage key is stable (persisted in users localStorage)', () => {
  expect(RECOMMENDED_MODELS_HIDDEN_KEY).toBe('youcoded-recommended-models-hidden');
});
