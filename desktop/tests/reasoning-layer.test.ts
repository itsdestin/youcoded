// The thinking layer (plan 2026-12-18 §1a-c): model facts from the three catalogs, the effort ladder and
// its clamp, the per-provider wire table, Auto = nothing but summaries, the per-step override, helpers at
// the lowest level, and the refused-level retry. Pure functions plus one session round trip.
import { describe, it, expect, vi } from 'vitest';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import {
  clampLevel, lowestEffort, levelsListedInError, isReasoningLevelRejection, normalizeLevels,
  factsFromOpenRouter, factsFromModelsDev, factsFromChatGpt, factsForLocalModel,
  resolveRequestReasoning, planFor, budgetFor, anthropicBodyFixup, optionsKeyOf, mergeProviderOptions, helperReasoning,
} from '../src/main/harness/reasoning';
import { claudeVersion, claudeIsAdaptive, claudeThinksByDefault } from '../src/main/harness/reasoning/facts';
import { SessionReasoning } from '../src/main/harness/reasoning/session-policy';
import type { ReasoningFacts } from '../src/shared/reasoning-types';

const facts = (f: Partial<ReasoningFacts>): ReasoningFacts => ({ levels: ['low', 'medium', 'high'], canTurnOff: false, control: 'effort', ...f });

describe('the effort ladder', () => {
  it('keeps a supported level and sorts a list onto the ladder', () => {
    expect(clampLevel('medium', ['low', 'medium', 'high'])).toBe('medium');
    expect(normalizeLevels(['high', 'none', 'low', 'ultra', 'low'])).toEqual(['low', 'high']);
  });
  it('clamps an unsupported level DOWN to the nearest weaker one, never up and never to off', () => {
    expect(clampLevel('xhigh', ['low', 'medium', 'high'])).toBe('high');
    expect(clampLevel('max', ['low', 'high'])).toBe('high');
    expect(clampLevel('medium', ['low', 'high'])).toBe('low');
    // nothing weaker is supported: the weakest supported level, the only legal one
    expect(clampLevel('minimal', ['medium', 'high'])).toBe('medium');
    // no list known: passes through for the provider to judge
    expect(clampLevel('xhigh', [])).toBe('xhigh');
  });
  it('the lowest level a model allows is off when it can be switched off, else its weakest level', () => {
    expect(lowestEffort(facts({ canTurnOff: true }))).toBe('off');
    expect(lowestEffort(facts({}))).toBe('low');
    expect(lowestEffort(undefined)).toBeUndefined();
    expect(lowestEffort(facts({ levels: [] }))).toBeUndefined();
  });
  it('reads the accepted levels out of a refusal, in the wordings providers use', () => {
    expect(levelsListedInError('reasoning_effort "medium" is not supported by the chat template, supported levels: low, high, xhigh')).toEqual(['low', 'high', 'xhigh']);
    expect(levelsListedInError('{"supported": ["none","low","medium"]}')).toEqual(['low', 'medium']);
    expect(levelsListedInError("Invalid value: 'xhigh'. Supported values are: 'low', 'medium' and 'high'.")).toEqual(['low', 'medium', 'high']);
    expect(levelsListedInError('something else')).toEqual([]);
  });
  it('a refusal is recognised only when it names the thinking setting', () => {
    expect(isReasoningLevelRejection("Invalid value: 'xhigh' for reasoning_effort. Supported values are: 'low'")).toBe(true);
    expect(isReasoningLevelRejection('Rate limit exceeded')).toBe(false);
    expect(isReasoningLevelRejection('Invalid value for temperature')).toBe(false);
  });
});

describe('model facts from the catalogs', () => {
  it('OpenRouter: levels, default, and off only where the model lists "none"', () => {
    const gpt = factsFromOpenRouter({ mandatory: false, supported_efforts: ['xhigh', 'high', 'medium', 'low', 'none'], default_effort: 'medium' }, 'openai/gpt-5.5')!;
    expect(gpt).toMatchObject({ levels: ['low', 'medium', 'high', 'xhigh'], canTurnOff: true, defaultLevel: 'medium', control: 'effort' });
    const mandatory = factsFromOpenRouter({ mandatory: true, supported_efforts: ['high', 'medium'] }, 'openai/gpt-5.5-pro')!;
    expect(mandatory.canTurnOff).toBe(false);
    expect(mandatory.mandatory).toBe(true);
    // Claude follows the catalog like every model: off only when it lists "none" and is not mandatory
    expect(factsFromOpenRouter({ mandatory: false, supported_efforts: ['high', 'low'] }, 'anthropic/claude-opus-5')!.canTurnOff).toBe(false);
    expect(factsFromOpenRouter({ mandatory: false, supported_efforts: ['high', 'low', 'none'] }, 'anthropic/claude-haiku-5.5')!.canTurnOff).toBe(true);
    expect(factsFromOpenRouter({ mandatory: true, supported_efforts: ['high', 'low'] }, 'anthropic/claude-sonnet-5.5')!.canTurnOff).toBe(false);
    // a plain switch model (no levels listed, but it says it can be on or off)
    expect(factsFromOpenRouter({ mandatory: false, default_enabled: true }, 'poolside/laguna')).toMatchObject({ levels: [], canTurnOff: true, control: 'toggle' });
    expect(factsFromOpenRouter(undefined, 'x/y')).toBeUndefined();
  });
  it('models.dev: effort values, "none" as the off switch, budget-only models, Claude families', () => {
    const gpt = factsFromModelsDev({ reasoning: true, reasoning_options: [{ type: 'effort', values: ['none', 'low', 'high'] }] }, 'openai', 'gpt-5.5')!;
    expect(gpt).toMatchObject({ levels: ['low', 'high'], canTurnOff: true });
    expect(factsFromModelsDev({ reasoning: false }, 'openai', 'gpt-4o')).toBeUndefined();
    const legacy = factsFromModelsDev({ reasoning: true, reasoning_options: [{ type: 'budget_tokens', min: 1024 }] }, 'anthropic', 'claude-haiku-4-5')!;
    expect(legacy).toMatchObject({ control: 'budget', levels: ['low', 'medium', 'high'], canTurnOff: true, budget: { min: 1024 } });
    const opus55 = factsFromModelsDev({ reasoning: true, reasoning_options: [{ type: 'effort', values: ['low', 'high', 'max'] }] }, 'anthropic', 'claude-opus-5-5')!;
    expect(opus55).toMatchObject({ canTurnOff: false, mandatory: true });
    const fable = factsFromModelsDev({ reasoning: true, reasoning_options: [{ type: 'effort', values: ['low'] }] }, 'anthropic', 'claude-fable-5')!;
    expect(fable.canTurnOff).toBe(false);
    const sonnet55 = factsFromModelsDev({ reasoning: true, reasoning_options: [{ type: 'effort', values: ['low', 'high'] }] }, 'anthropic', 'claude-sonnet-5-5')!;
    expect(sonnet55.canTurnOff).toBe(true);
    // Gemini 2.5 Flash: a budget of 0 is off; Gemini 2.5 Pro cannot be switched off
    expect(factsFromModelsDev({ reasoning: true, reasoning_options: [{ type: 'toggle' }, { type: 'budget_tokens', min: 0, max: 24576 }] }, 'google', 'gemini-2.5-flash')!.canTurnOff).toBe(true);
    expect(factsFromModelsDev({ reasoning: true, reasoning_options: [{ type: 'budget_tokens', min: 128, max: 32768 }] }, 'google', 'gemini-2.5-pro')!.canTurnOff).toBe(false);
  });
  it('ChatGPT: the level list is kept (it used to be thrown away), levels off our ladder are dropped', () => {
    const f = factsFromChatGpt({ supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }, { effort: 'ultra' }], default_reasoning_level: 'medium', supports_reasoning_summary_parameter: false })!;
    expect(f).toMatchObject({ levels: ['low', 'high'], canTurnOff: false, defaultLevel: 'medium', summaries: false });
    expect(factsFromChatGpt({ supported_reasoning_levels: [] })).toBeUndefined();
  });
  it('local: only known thinking families', () => {
    expect(factsForLocalModel('Qwen3-8B-Q4')).toMatchObject({ canTurnOff: true, defaultLevel: 'max', levels: ['minimal', 'low', 'medium', 'high', 'max'] });
    expect(factsForLocalModel('llama3.1:8b')).toBeUndefined();
  });
});

describe('what each provider is sent', () => {
  const anthropicFacts = facts({ levels: ['low', 'medium', 'high', 'max'], canTurnOff: true });
  const send = (o: Parameters<typeof resolveRequestReasoning>[0]) => resolveRequestReasoning(o);

  it('Anthropic: adaptive thinking with summaries and the effort', () => {
    expect(send({ facts: anthropicFacts, provider: 'anthropic', modelId: 'claude-opus-4-8', effort: 'high' }))
      .toEqual({ anthropic: { thinking: { type: 'adaptive', display: 'summarized' }, effort: 'high' } });
    // xhigh on a model without it goes down, not up
    expect(send({ facts: anthropicFacts, provider: 'anthropic', modelId: 'claude-opus-4-6', effort: 'xhigh' }).anthropic.effort).toBe('high');
    expect(send({ facts: facts({ levels: ['minimal', 'low'] }), provider: 'anthropic', modelId: 'claude-x', effort: 'minimal' }).anthropic.effort).toBe('low');
  });
  it('Anthropic: off is "disabled" where allowed; Opus 5.5 and Fable cannot be switched off and get their lowest level', () => {
    expect(send({ facts: anthropicFacts, provider: 'anthropic', modelId: 'claude-sonnet-4-6', effort: 'off' })).toEqual({ anthropic: { thinking: { type: 'disabled' } } });
    const mandatory = facts({ levels: ['low', 'medium'], canTurnOff: false, mandatory: true });
    expect(send({ facts: mandatory, provider: 'anthropic', modelId: 'claude-opus-5-5', effort: 'off' }))
      .toEqual({ anthropic: { thinking: { type: 'adaptive', display: 'summarized' }, effort: 'low' } });
  });
  it('Anthropic Sonnet 5.5: the SDK is asked for disabled and the body is rewritten to between_tools', () => {
    const body = JSON.stringify({ model: 'claude-sonnet-5-5', thinking: { type: 'disabled' }, max_tokens: 10 });
    expect(JSON.parse(anthropicBodyFixup(body, 'claude-sonnet-5-5')).thinking).toEqual({ type: 'between_tools' });
    expect(anthropicBodyFixup(body, 'claude-sonnet-4-6')).toBe(body);
    expect(anthropicBodyFixup('not json "disabled"', 'claude-sonnet-5-5')).toBe('not json "disabled"');
  });
  it('Anthropic older models: a token budget only when a level is chosen; Auto and off ask for nothing', () => {
    const legacy = facts({ levels: ['low', 'medium', 'high'], canTurnOff: true, control: 'budget', budget: { min: 1024 }, defaultsOff: true });
    expect(send({ facts: legacy, provider: 'anthropic', modelId: 'claude-haiku-4-5', effort: 'auto' })).toEqual({});
    expect(send({ facts: legacy, provider: 'anthropic', modelId: 'claude-haiku-4-5', effort: 'off' })).toEqual({});
    expect(send({ facts: legacy, provider: 'anthropic', modelId: 'claude-haiku-4-5', effort: 'medium', maxOutputTokens: 64_000 }))
      .toEqual({ anthropic: { thinking: { type: 'enabled', budgetTokens: 8192 } } });
  });
  it('OpenAI and ChatGPT: reasoningEffort plus summary "auto"; off is effort none', () => {
    const f = facts({ levels: ['low', 'medium', 'high', 'xhigh'], canTurnOff: true });
    expect(send({ facts: f, provider: 'openai', modelId: 'gpt-5.5', effort: 'high' })).toEqual({ openai: { reasoningEffort: 'high', reasoningSummary: 'auto' } });
    expect(send({ facts: f, provider: 'chatgpt', modelId: 'gpt-5.5', effort: 'off' })).toEqual({ openai: { reasoningEffort: 'none' } });
    // an endpoint that says it refuses a summary request is not sent one
    expect(send({ facts: facts({ summaries: false, defaultLevel: 'medium' }), provider: 'chatgpt', modelId: 'x', effort: 'auto' })).toEqual({ openai: {} });
  });
  it('Google: includeThoughts with a level (Gemini 3) or a budget (Gemini 2.5); off is budget 0', () => {
    expect(send({ facts: facts({ levels: ['minimal', 'low', 'high'] }), provider: 'google', modelId: 'gemini-3.6-flash', effort: 'xhigh' }))
      .toEqual({ google: { thinkingConfig: { includeThoughts: true, thinkingLevel: 'high' } } });
    const budget = facts({ levels: ['low', 'medium', 'high'], canTurnOff: true, control: 'budget', budget: { min: 0, max: 24576 } });
    expect(send({ facts: budget, provider: 'google', modelId: 'gemini-2.5-flash', effort: 'medium', maxOutputTokens: 65_536 }))
      .toEqual({ google: { thinkingConfig: { includeThoughts: true, thinkingBudget: 8192 } } });
    expect(send({ facts: budget, provider: 'google', modelId: 'gemini-2.5-flash', effort: 'off' })).toEqual({ google: { thinkingConfig: { thinkingBudget: 0 } } });
  });
  it('OpenRouter: reasoning.effort; off is none; Claude asks for its thinking text and takes its level in verbosity', () => {
    const f = facts({ levels: ['low', 'medium', 'high'], canTurnOff: true });
    expect(send({ facts: f, provider: 'openrouter', modelId: 'openai/gpt-5.5', effort: 'medium' })).toEqual({ openrouter: { reasoning: { effort: 'medium' } } });
    expect(send({ facts: f, provider: 'openrouter', modelId: 'openai/gpt-5.5', effort: 'off' })).toEqual({ openrouter: { reasoning: { effort: 'none' } } });
    const claude = facts({ levels: ['low', 'high'], canTurnOff: false, defaultLevel: 'high' });
    expect(send({ facts: claude, provider: 'openrouter', modelId: 'anthropic/claude-opus-4.8', effort: 'high' })).toEqual({ openrouter: { verbosity: 'high', reasoning: { enabled: true } } });
    // Auto still asks for the thinking text, with no level (OpenRouter returns it empty otherwise)
    expect(send({ facts: claude, provider: 'openrouter', modelId: 'anthropic/claude-opus-4.8', effort: 'auto' })).toEqual({ openrouter: { reasoning: { enabled: true } } });
    // "off" on a Claude that cannot turn off falls to the lowest level
    expect(send({ facts: claude, provider: 'openrouter', modelId: 'anthropic/claude-opus-4.8', effort: 'off' })).toEqual({ openrouter: { verbosity: 'low', reasoning: { enabled: true } } });
    // a Claude the catalog lets turn off (Haiku 5.5) is sent effort none, and no switch
    const haiku = facts({ levels: ['low', 'high'], canTurnOff: true });
    expect(send({ facts: haiku, provider: 'openrouter', modelId: 'anthropic/claude-haiku-5.5', effort: 'off' })).toEqual({ openrouter: { reasoning: { effort: 'none' } } });
  });
  it('DeepSeek and custom endpoints: reasoning_effort; DeepSeek/Kimi also get the thinking toggle', () => {
    const f = facts({ levels: ['low', 'high', 'max'], canTurnOff: true });
    expect(send({ facts: f, provider: 'openai-compatible', modelId: 'qwen-x', effort: 'high', optionsKey: 'My Host' })).toEqual({ openaiCompatible: { reasoningEffort: 'high' } });
    expect(send({ facts: f, provider: 'openai-compatible', modelId: 'deepseek-v4-pro', effort: 'max', optionsKey: 'DeepSeek' }))
      .toEqual({ openaiCompatible: { reasoningEffort: 'max' }, DeepSeek: { thinking: { type: 'enabled' } } });
    expect(send({ facts: f, provider: 'openai-compatible', modelId: 'deepseek-v4-pro', effort: 'off', optionsKey: 'DeepSeek' })).toEqual({ DeepSeek: { thinking: { type: 'disabled' } } });
    expect(send({ facts: f, provider: 'openai-compatible', modelId: 'qwen-x', effort: 'off' })).toEqual({ openaiCompatible: { reasoningEffort: 'none' } });
  });
  it('local llama.cpp: a smaller budget per level, only the answer\'s room kept for Max and a new chat, and the template switch for off', () => {
    const f = facts({ levels: ['minimal', 'low', 'medium', 'high'], canTurnOff: true, control: 'budget', defaultLevel: 'max' });
    expect(send({ facts: f, provider: 'local-engine', modelId: 'qwen3-8b', effort: 'high', maxOutputTokens: 8192, optionsKey: 'local' }).local)
      .toMatchObject({ thinking_budget_tokens: 4096, reasoning_budget_message: expect.any(String) });
    expect(send({ facts: f, provider: 'local-engine', modelId: 'qwen3-8b', effort: 'off', optionsKey: 'local' })).toEqual({ local: { chat_template_kwargs: { enable_thinking: false } } });
    expect(send({ facts: f, provider: 'local-engine', modelId: 'qwen3-8b', effort: 'auto', optionsKey: 'local' })).toEqual({});
    // An allowance too small to leave the answer its room switches thinking off rather than leaving it unlimited.
    expect(send({ facts: f, provider: 'local-engine', modelId: 'qwen3-8b', effort: 'auto', maxOutputTokens: 1024, optionsKey: 'local' }))
      .toEqual({ local: { chat_template_kwargs: { enable_thinking: false } } });
    // A new chat (and Max) only keeps the answer's room: a quarter of the cap (Destin, 2026-12-19).
    expect(send({ facts: f, provider: 'local-engine', modelId: 'qwen3-8b', effort: 'auto', maxOutputTokens: 32768, optionsKey: 'local' }).local)
      .toMatchObject({ thinking_budget_tokens: 24576 });
    expect(send({ facts: { ...f, levels: [...f.levels, 'max'] }, provider: 'local-engine', modelId: 'qwen3-8b', effort: 'max', maxOutputTokens: 32768, optionsKey: 'local' }).local)
      .toMatchObject({ thinking_budget_tokens: 24576 });
  });
  it('a token budget never takes more than half the cap and always leaves 1,024 for the answer', () => {
    const f = facts({ control: 'budget' });
    expect(budgetFor('high', f, 20_000)).toBe(10_000);
    expect(budgetFor('high', f, 100_000)).toBe(16_384);
    expect(budgetFor('high', f, 1_500)).toBe(476);
    expect(budgetFor('high', facts({ control: 'budget', budget: { min: 1024 } }), 1_500)).toBeUndefined();
  });

  it('a new chat on a model with a published default sends no level, but still asks for summaries wherever the model thinks', () => {
    const f = facts({ canTurnOff: true, defaultLevel: 'medium' });
    expect(send({ facts: f, provider: 'anthropic', modelId: 'claude-opus-4-8', effort: 'auto' })).toEqual({ anthropic: { thinking: { type: 'adaptive', display: 'summarized' } } });
    expect(send({ facts: f, provider: 'openai', modelId: 'gpt-5.5', effort: 'auto' })).toEqual({ openai: { reasoningSummary: 'auto' } });
    expect(send({ facts: f, provider: 'google', modelId: 'gemini-3', effort: 'auto' })).toEqual({ google: { thinkingConfig: { includeThoughts: true } } });
    // providers that return their reasoning text unasked get nothing
    expect(send({ facts: f, provider: 'openrouter', modelId: 'openai/gpt-5.5', effort: 'auto' })).toEqual({});
    expect(send({ facts: f, provider: 'openai-compatible', modelId: 'x', effort: 'auto' })).toEqual({});
    expect(send({ facts: f, provider: 'local-engine', modelId: 'x', effort: 'auto', optionsKey: 'local' })).toEqual({});
    // and nothing known about the model = nothing asked
    expect(send({ facts: undefined, provider: 'anthropic', modelId: 'claude-x', effort: 'high' })).toEqual({});
  });
  it('a new chat on a model with no published default sends Medium (or its nearest level), so the highlighted level is what is sent', () => {
    expect(planFor(facts({}), 'auto')).toEqual({ kind: 'level', level: 'medium' });
    expect(planFor(facts({ levels: ['low', 'high'] }), 'auto')).toEqual({ kind: 'level', level: 'low' });
    expect(planFor(facts({ defaultLevel: 'high' }), 'auto')).toEqual({ kind: 'auto' });
    expect(planFor(facts({ canTurnOff: true, control: 'budget', defaultsOff: true }), 'auto')).toEqual({ kind: 'auto' });
  });
  it('reads the Claude generation from every spelling', () => {
    expect(claudeVersion('claude-opus-4-5-20251101')).toEqual([4, 5]);
    expect(claudeVersion('claude-opus-4-20250514')).toEqual([4, 0]);
    expect(claudeVersion('anthropic/claude-sonnet-4.6')).toEqual([4, 6]);
    expect(claudeVersion('claude-3-7-sonnet-latest')).toEqual([3, 7]);
    expect(claudeVersion('anthropic/claude-fable-5.2')).toEqual([5, 0]);
    expect(claudeVersion('gpt-5.5')).toBeUndefined();
    expect([claudeIsAdaptive('claude-opus-4-5'), claudeIsAdaptive('claude-opus-4-6'), claudeIsAdaptive('claude-x')]).toEqual([false, true, true]);
    expect([claudeThinksByDefault('claude-opus-4-8'), claudeThinksByDefault('claude-sonnet-5'), claudeThinksByDefault('claude-x')]).toEqual([false, true, true]);
  });
  it('Claude before 4.6 is steered by a budget even where its row lists an effort option (adaptive answers 400 there)', () => {
    const row = { reasoning: true, reasoning_options: [{ type: 'effort', values: ['low', 'medium', 'high'] }, { type: 'budget_tokens', min: 1024 }] };
    const opus45 = factsFromModelsDev(row, 'anthropic', 'claude-opus-4-5-20251101')!;
    expect(opus45).toMatchObject({ control: 'budget', levels: ['low', 'medium', 'high'], canTurnOff: true, defaultsOff: true, budget: { min: 1024 } });
    expect(send({ facts: opus45, provider: 'anthropic', modelId: 'claude-opus-4-5-20251101', effort: 'auto' })).toEqual({});
    expect(send({ facts: opus45, provider: 'anthropic', modelId: 'claude-opus-4-5-20251101', effort: 'high', maxOutputTokens: 64_000 }))
      .toEqual({ anthropic: { thinking: { type: 'enabled', budgetTokens: 16384 } } });
  });
  it('Claude 4.6-4.8 do not think unless asked, so a new chat sends nothing and shows Off; Claude 5 thinks by default', () => {
    const efforts = { reasoning: true, reasoning_options: [{ type: 'effort', values: ['low', 'medium', 'high', 'xhigh', 'max'] }] };
    const opus48 = factsFromModelsDev(efforts, 'anthropic', 'claude-opus-4-8')!;
    expect(opus48).toMatchObject({ control: 'effort', canTurnOff: true, defaultsOff: true });
    expect(opus48.defaultLevel).toBeUndefined();
    expect(send({ facts: opus48, provider: 'anthropic', modelId: 'claude-opus-4-8', effort: 'auto' })).toEqual({});
    expect(send({ facts: opus48, provider: 'anthropic', modelId: 'claude-opus-4-8', effort: 'high' }))
      .toEqual({ anthropic: { thinking: { type: 'adaptive', display: 'summarized' }, effort: 'high' } });
    const sonnet5 = factsFromModelsDev(efforts, 'anthropic', 'claude-sonnet-5')!;
    expect(sonnet5.defaultsOff).toBeUndefined();
    expect(send({ facts: sonnet5, provider: 'anthropic', modelId: 'claude-sonnet-5', effort: 'auto' }))
      .toEqual({ anthropic: { thinking: { type: 'adaptive', display: 'summarized' } } });
  });
  it('OpenRouter: a Claude that is off by default is not switched on by a new chat; older rows get the three levels', () => {
    const opus48 = factsFromOpenRouter({ mandatory: false, default_enabled: false, supported_efforts: ['max', 'xhigh', 'high', 'medium', 'low', 'none'], default_effort: 'high' }, 'anthropic/claude-opus-4.8')!;
    expect(opus48).toMatchObject({ defaultsOff: true, canTurnOff: true });
    expect(send({ facts: opus48, provider: 'openrouter', modelId: 'anthropic/claude-opus-4.8', effort: 'auto' })).toEqual({});
    expect(send({ facts: opus48, provider: 'openrouter', modelId: 'anthropic/claude-opus-4.8', effort: 'off' })).toEqual({});
    expect(send({ facts: opus48, provider: 'openrouter', modelId: 'anthropic/claude-opus-4.8', effort: 'high' })).toEqual({ openrouter: { verbosity: 'high', reasoning: { enabled: true } } });
    // Sonnet 4.6's row is silent about default_enabled; Anthropic's rule (no thinking unless asked) still applies.
    expect(factsFromOpenRouter({ mandatory: false, supported_efforts: ['high', 'low', 'none'], default_effort: 'medium' }, 'anthropic/claude-sonnet-4.6')!.defaultsOff).toBe(true);
    const haiku45 = factsFromOpenRouter({ mandatory: false }, 'anthropic/claude-haiku-4.5')!;
    expect(haiku45).toMatchObject({ levels: ['low', 'medium', 'high'], control: 'effort', canTurnOff: true, defaultsOff: true });
    expect(send({ facts: haiku45, provider: 'openrouter', modelId: 'anthropic/claude-haiku-4.5', effort: 'auto' })).toEqual({});
    expect(send({ facts: haiku45, provider: 'openrouter', modelId: 'anthropic/claude-haiku-4.5', effort: 'medium' })).toEqual({ openrouter: { reasoning: { effort: 'medium' } } });
    // A non-Claude row that is off by default keeps the catalog's own off rule: its off is sent as effort "none".
    expect(factsFromOpenRouter({ mandatory: false, default_enabled: false, supported_efforts: ['high', 'low'] }, 'z/thinker')!).toMatchObject({ defaultsOff: true, canTurnOff: false });
    // A ":thinking" variant thinks on OpenRouter's side whatever is sent, so it is not shown as off by default.
    expect(factsFromOpenRouter({ mandatory: false }, 'anthropic/claude-3.7-sonnet:thinking')!.defaultsOff).toBeUndefined();
    // An alias (~anthropic/...) is read as the Claude it names.
    expect(factsFromOpenRouter({ mandatory: false }, '~anthropic/claude-haiku-4.5')!.defaultsOff).toBe(true);
    // Claude 5 on OpenRouter is unchanged: a new chat asks for the thinking text.
    const opus5 = factsFromOpenRouter({ mandatory: false, default_enabled: true, supported_efforts: ['high', 'low', 'none'], default_effort: 'high' }, 'anthropic/claude-opus-5')!;
    expect(send({ facts: opus5, provider: 'openrouter', modelId: 'anthropic/claude-opus-5', effort: 'auto' })).toEqual({ openrouter: { reasoning: { enabled: true } } });
  });
  it('Claude defaults come from Anthropic\'s documentation; an older budget-only Claude defaults to Off', () => {
    const efforts = { reasoning: true, reasoning_options: [{ type: 'effort', values: ['low', 'medium', 'high', 'xhigh', 'max'] }] };
    expect(factsFromModelsDev(efforts, 'anthropic', 'claude-opus-5-5')!.defaultLevel).toBe('medium');
    expect(factsFromModelsDev(efforts, 'anthropic', 'claude-haiku-5-5')!.defaultLevel).toBe('medium');
    expect(factsFromModelsDev(efforts, 'anthropic', 'claude-sonnet-5-5')!.defaultLevel).toBe('high');
    const old = factsFromModelsDev({ reasoning: true, reasoning_options: [{ type: 'budget_tokens', min: 1024 }] }, 'anthropic', 'claude-haiku-4-5')!;
    expect(old.defaultsOff).toBe(true);
    expect(old.defaultLevel).toBeUndefined();
  });
  it('a model with no level choice and a level asked for is just "on"', () => {
    expect(planFor(facts({ levels: [], control: 'toggle' }), 'high')).toEqual({ kind: 'auto' });
  });
  it('the SDK options key of an openai-compatible model is the part of model.provider before the dot', () => {
    expect(optionsKeyOf({ provider: 'My Host.chat' })).toBe('My Host');
    expect(optionsKeyOf({ provider: 'anthropic.messages' })).toBe('anthropic');
    expect(optionsKeyOf({})).toBeUndefined();
  });
  it('merging keeps what the caller already set', () => {
    expect(mergeProviderOptions({ openai: { promptCacheKey: 'k', reasoningEffort: 'low' } }, { openai: { reasoningEffort: 'high', reasoningSummary: 'auto' } }))
      .toEqual({ openai: { promptCacheKey: 'k', reasoningEffort: 'low', reasoningSummary: 'auto' } });
  });
});

describe('helpers (titles, summaries) run at the lowest level the model allows', () => {
  it('off where the model can be switched off, else its weakest level, else nothing', () => {
    const base = { provider: 'openai' as const, modelId: 'gpt-5.5' };
    expect(helperReasoning({ ...base, facts: facts({ canTurnOff: true }) })).toEqual({ openai: { reasoningEffort: 'none' } });
    expect(helperReasoning({ ...base, facts: facts({}) })).toEqual({ openai: { reasoningEffort: 'low', reasoningSummary: 'auto' } });
    expect(helperReasoning({ ...base, facts: undefined })).toEqual({});
    expect(helperReasoning({ ...base, facts: facts({ levels: [] }) })).toEqual({});
  });
});

describe('SessionReasoning: effort used = stepEffortOverride ?? chatEffort', () => {
  const binding = { providerId: 'anthropic', modelId: 'claude-opus-4-8' };
  const f = facts({ levels: ['low', 'medium', 'high'], canTurnOff: true });
  const make = (chat: () => any, facts: ReasoningFacts | null = f) => new SessionReasoning({ factsFor: async () => facts, chatEffort: chat }, () => 'anthropic', () => binding);
  const model = {} as any;

  it("uses the chat's level, and a one-step override wins over it", async () => {
    const r = make(() => 'high');
    expect((await r.optionsFor({ model })).anthropic.effort).toBe('high');
    expect((await r.optionsFor({ model, stepEffortOverride: 'low' })).anthropic.effort).toBe('low');
  });
  it("an override of 'off' is the provider's off form", async () => {
    const r = make(() => 'high');
    expect(await r.optionsFor({ model, stepEffortOverride: 'off' })).toEqual({ anthropic: { thinking: { type: 'disabled' } } });
  });
  it("an override of 'off' on a model that cannot be switched off is its lowest level", async () => {
    const r = make(() => 'high', facts({ levels: ['medium', 'high'], canTurnOff: false }));
    expect((await r.optionsFor({ model, stepEffortOverride: 'off' })).anthropic.effort).toBe('medium');
  });
  it('a helper ignores the chat level and runs at the lowest', async () => {
    const r = make(() => 'max');
    expect(await r.optionsFor({ model, helper: true })).toEqual({ anthropic: { thinking: { type: 'disabled' } } });
  });
  it('a new chat on a model with a published default: no level, summaries only', async () => {
    const r = make(() => 'auto', facts({ canTurnOff: true, defaultLevel: 'high' }));
    expect(await r.optionsFor({ model })).toEqual({ anthropic: { thinking: { type: 'adaptive', display: 'summarized' } } });
  });
  it('without wiring or facts nothing is sent', async () => {
    expect(await new SessionReasoning(undefined, () => 'anthropic', () => binding).optionsFor({ model })).toEqual({});
    expect(await make(() => 'high', null).optionsFor({ model })).toEqual({});
  });
  it('a refused level is learned once and the retry asks for a level the route accepts', async () => {
    const r = make(() => 'high');
    expect((await r.optionsFor({ model })).anthropic.effort).toBe('high');
    expect(r.noteRejection(new Error('Invalid value for reasoning_effort. Supported values are: low, medium'))).toBe(true);
    expect((await r.optionsFor({ model })).anthropic.effort).toBe('medium');
    // an unrelated failure is not retried
    expect(r.noteRejection(new Error('Overloaded'))).toBe(false);
    // a second refusal (now at medium, no list in the message) steps down once more...
    expect(r.noteRejection(new Error('reasoning_effort not supported'))).toBe(true);
    expect((await r.optionsFor({ model })).anthropic.effort).toBe('low');
    // ...and at the weakest level there is nothing left to try, so the provider's own error ends the turn
    expect(r.noteRejection(new Error('reasoning_effort not supported'))).toBe(false);
  });
});

describe('the session sends the options and shows summaries', () => {
  it('passes the provider options to the model and streams summary text into the thinking event; an empty block adds none', async () => {
    const { HarnessSession } = await import('../src/main/harness/harness-session');
    const { ASSISTANT_PRESET } = await import('../src/shared/harness-manifest');
    const { EMPTY_SKILL_CATALOG } = await import('./helpers/harness-fakes');
    const { resolveProfile } = await import('../src/main/harness/capability-profile');
    const seen: any[] = [];
    const parts: any[] = [
      { type: 'stream-start', warnings: [] },
      { type: 'reasoning-start', id: 'r0' }, { type: 'reasoning-end', id: 'r0' }, // encrypted only: nothing to show
      { type: 'reasoning-start', id: 'r1' }, { type: 'reasoning-delta', id: 'r1', delta: 'Checking the file first.' }, { type: 'reasoning-end', id: 'r1' },
      { type: 'text-start', id: 't' }, { type: 'text-delta', id: 't', delta: 'Done' }, { type: 'text-end', id: 't' },
      { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: { inputTokens: { total: 5 }, outputTokens: { total: 2 } } },
    ];
    const model = new MockLanguageModelV4({
      doStream: async (req: any) => { seen.push(req.providerOptions); return { stream: simulateReadableStream({ chunks: parts }) }; },
    });
    let chat: any = 'auto';
    const session = new HarnessSession({
      sessionId: 's', cwd: '/x', harness: ASSISTANT_PRESET, binding: { providerId: 'anthropic', modelId: 'claude-opus-4-8' }, skillCatalog: EMPTY_SKILL_CATALOG,
      profile: resolveProfile({ providerType: 'anthropic', modelId: 'claude-opus-4-8', contextLength: 200_000 }),
      reasoning: { factsFor: async () => facts({ canTurnOff: true, defaultLevel: 'high' }), chatEffort: () => chat },
    } as any, async () => model as any);
    const thinking: any[] = [];
    session.on('transcript-event', (e: any) => { if (e.type === 'assistant-thinking' && e.data?.text) thinking.push(e.data.text); });
    await session.send('hi');
    expect(seen[0]).toEqual({ anthropic: { thinking: { type: 'adaptive', display: 'summarized' } } }); // Auto: summaries, no level
    expect(thinking).toEqual(['Checking the file first.']);
    chat = 'high';
    // WHY the Keep-going flag: the public per-step field was removed (review F12); a thinking-retry is the one real source of an override.
    // On Anthropic it keeps thinking ON at the lowest level (no mid-turn off/on switch, review F11), even for a model that could turn off.
    (session as any).resumeThinkingOff = true;
    await session.send('again');
    expect(seen[1].anthropic.effort).toBe('low');
    expect(seen[1].anthropic.thinking.type).toBe('adaptive');
    await session.send('third');
    expect(seen[2].anthropic.effort).toBe('high');
  });
  it('a budget-steered Claude gives up the budget\'s share of the reply cap when cap + budget would overflow the window\'s room', async () => {
    const { HarnessSession } = await import('../src/main/harness/harness-session');
    const { ASSISTANT_PRESET } = await import('../src/shared/harness-manifest');
    const { EMPTY_SKILL_CATALOG } = await import('./helpers/harness-fakes');
    const { resolveProfile } = await import('../src/main/harness/capability-profile');
    const compaction = await import('../src/main/harness/compaction');
    const plans: any[] = [];
    const real = compaction.planContextBudget;
    const spy = vi.spyOn(compaction, 'planContextBudget').mockImplementation((i: any) => {
      // A late chat whose room left is MORE than the reply cap but LESS than cap + budget (the case comparing caps missed).
      const p0 = real(i);
      const p = { ...p0, contextLength: i.estimatedInput + p0.margin + p0.replyCap + 1_000 }; plans.push({ ...p, input: i }); return p;
    });
    const seen: any[] = [];
    const parts: any[] = [
      { type: 'stream-start', warnings: [] },
      { type: 'text-start', id: 't' }, { type: 'text-delta', id: 't', delta: 'Done' }, { type: 'text-end', id: 't' },
      { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: { inputTokens: { total: 5 }, outputTokens: { total: 2 } } },
    ];
    const model = new MockLanguageModelV4({ doStream: async (req: any) => { seen.push(req); return { stream: simulateReadableStream({ chunks: parts }) }; } });
    const session = new HarnessSession({
      sessionId: 's', cwd: '/x', harness: ASSISTANT_PRESET, binding: { providerId: 'anthropic', modelId: 'claude-haiku-4-5' }, skillCatalog: EMPTY_SKILL_CATALOG,
      profile: resolveProfile({ providerType: 'anthropic', modelId: 'claude-haiku-4-5', contextLength: 24_000 }),
      reasoning: { factsFor: async () => facts({ canTurnOff: true, control: 'budget', defaultsOff: true, budget: { min: 1024 } }), chatEffort: () => 'high' },
    } as any, async () => model as any);
    await session.send('hi');
    spy.mockRestore();
    const plan = plans.find((p) => p.replyCap > 0)!;
    const room = plan.contextLength - plan.input.estimatedInput - plan.margin;
    const budget = seen[0].providerOptions.anthropic.thinking.budgetTokens;
    expect(budget).toBeGreaterThan(1_000);
    expect(seen[0].maxOutputTokens + budget).toBe(room);
  });
});

describe('the catalog keeps the thinking facts it downloads', () => {
  it('OpenRouter, models.dev and the ChatGPT list all come through ModelCatalog.get and reasoningFactsFor', async () => {
    const fs = await import('fs'); const os = await import('os'); const path = await import('path');
    const { ModelCatalog } = await import('../src/main/providers/model-catalog');
    const { parseModelsManifest } = await import('../src/main/providers/chatgpt-oauth');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-reason-cat-'));
    try {
      const fetchMock = async (url: string) => ({ ok: true, json: async () => url.includes('openrouter')
        ? { data: [{ id: 'openai/gpt-5.5', name: 'GPT-5.5', context_length: 400000, reasoning: { mandatory: false, supported_efforts: ['high', 'low', 'none'], default_effort: 'medium' } }] }
        : { anthropic: { models: { 'claude-opus-4-8': { name: 'Opus', reasoning: true, reasoning_options: [{ type: 'effort', values: ['low', 'high', 'max'] }] } } } } });
      const cat = new ModelCatalog(dir, fetchMock as any);
      const providers: any[] = [
        { id: 'openrouter', type: 'openrouter', label: 'OpenRouter', enabled: true, builtIn: true, hasKey: true, ready: true },
        { id: 'anthropic', type: 'anthropic', label: 'Anthropic', enabled: true, builtIn: true, hasKey: true, ready: true },
        { id: 'local', type: 'local-engine', label: 'Local', enabled: true, builtIn: true, hasKey: false, ready: true },
      ];
      await cat.get(providers);
      expect(await cat.reasoningFactsFor({ providerId: 'openrouter', modelId: 'openai/gpt-5.5' }, providers, { cacheOnly: true }))
        .toMatchObject({ levels: ['low', 'high'], canTurnOff: true, defaultLevel: 'medium' });
      expect(await cat.reasoningFactsFor({ providerId: 'anthropic', modelId: 'claude-opus-4-8' }, providers, { cacheOnly: true }))
        .toMatchObject({ levels: ['low', 'high', 'max'], canTurnOff: true });
      expect(await cat.reasoningFactsFor({ providerId: 'local', modelId: 'qwen3-8b' }, providers, { cacheOnly: true })).toMatchObject({ canTurnOff: true });
      expect(await cat.reasoningFactsFor({ providerId: 'anthropic', modelId: 'nope' }, providers, { cacheOnly: true })).toBeNull();
      const [row] = parseModelsManifest({ models: [{ slug: 'gpt-5.5', visibility: 'list', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'xhigh' }] }] });
      expect(row.reasoning).toMatchObject({ levels: ['low', 'xhigh'] });
      expect(row.supportsReasoning).toBe(true);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
