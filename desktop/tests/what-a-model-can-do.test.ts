// "What is this model allowed to do?" — how the harness sizes tools, skills, images and delegation for each model
// the person picks: a cloud model, an unknown local model, a known one from the registry.
import { describe, it, expect } from 'vitest';
import { resolveProfile, effectiveContextForModel, CLOUD_DEFAULT, IMAGE_LIMITS_OPENAI, type DiscoveredModel } from '../src/main/harness/capability-profile';
import type { KnownModelEntry } from '../src/main/harness/known-models';
import { HOSTED_MAX_CONCURRENT_SPECIALISTS } from '../src/main/harness/specialists/limits';
import type { ProviderType } from '../src/shared/provider-types';

const local = (modelId: string, contextLength: number | null, extra: Partial<DiscoveredModel> = {}): DiscoveredModel =>
  ({ providerType: 'local-engine', modelId, contextLength, ...extra });
const hosted = (providerType: ProviderType, contextLength: number | null = null, modelId = 'x', extra: Partial<DiscoveredModel> = {}): DiscoveredModel =>
  ({ providerType, modelId, contextLength, ...extra });
const FRONTIER = ['anthropic', 'openai', 'google', 'openrouter', 'chatgpt'] as const;
const entry = (match: string, over: Partial<KnownModelEntry> = {}): KnownModelEntry => ({ match, label: match, supportsTools: true, ...over });
const MOE = [entry('qwen3\\.6.*35b.*moe', { maxToolPresentation: 'full', doomLoopThreshold: 3 })];
const NINE_B = entry('qwen3\\.5.*9b', { maxToolPresentation: 'simplified', doomLoopThreshold: 2 });

describe('tools and prompt: cloud, unknown local, known local', () => {
  it('a cloud provider gets full tools, its own prompt variant, no local constraint; an unmeasured window is "not measured", never small', () => {
    const a = resolveProfile(hosted('anthropic', 200_000, 'x'));
    expect([a.maxToolPresentation, a.promptVariant, a.constrainToolArgs, a.supportsTools]).toEqual(['full', 'anthropic', false, true]);
    expect(resolveProfile(hosted('openai', 128_000)).promptVariant).toBe('gpt');
    expect(resolveProfile(hosted('openrouter', 128_000)).promptVariant).toBe('default');
    for (const t of FRONTIER) {
      const p = resolveProfile(hosted(t));
      expect(p.exposeSkillCatalog, t).toBe(true);
      expect(p.injectionBudgetTokens, t).toBeGreaterThan(10_000);
      expect(p.mcpToolBudgetTokens, t).toBe(CLOUD_DEFAULT.mcpToolBudgetTokens);
      expect(p.canDelegate, t).toBe(true);
    }
    expect(CLOUD_DEFAULT.canDelegate).toBe(true);
  });

  it('an unknown local model is conservative, tiered by its REAL window; null counts as small; 64k default is small, a user-chosen size above 32k is not', () => {
    const small = resolveProfile(local('mystery-3b', 8_192));
    expect([small.maxToolPresentation, small.promptVariant, small.doomLoopThreshold, small.supportsParallelToolCalls, small.constrainToolArgs])
      .toEqual(['simplified', 'local-small', 2, false, true]);
    const large = resolveProfile(local('mystery-120b', 131_072));
    expect([large.maxToolPresentation, large.promptVariant, large.doomLoopThreshold]).toEqual(['full', 'default', 3]);
    expect(resolveProfile(local('x', null)).maxToolPresentation).toBe('simplified');
    // 64k became the engine default, so an unknown model left on it is small; a size the user chose above 32k must not be demoted.
    const variants = [65_536, 32_768, 40_000, 48_000, 80_000].map((w) => resolveProfile(local('mystery', w)).promptVariant);
    expect(variants).toEqual(['local-small', 'local-small', 'default', 'default', 'default']);
    // Unknown local models never delegate, even with room.
    expect([resolveProfile(local('mystery-3b', 8_192)).canDelegate, large.canDelegate]).toEqual([false, false]);
  });

  it('a KNOWN local model overlays registry tuning (MoE is not dense at the same window); tuning decides delegation; supportsTools:false is plain chat', () => {
    const registry = [...MOE, NINE_B];
    const moe = resolveProfile(local('qwen3.6-35b-moe-q4', 32_768), registry);
    const dense = resolveProfile(local('qwen3.5-9b-q4', 32_768), registry);
    expect([moe.maxToolPresentation, dense.maxToolPresentation, moe.constrainToolArgs]).toEqual(['full', 'simplified', true]);
    expect([moe.canDelegate, dense.canDelegate]).toEqual([true, false]);
    expect(resolveProfile(local('no-tools-model', 8_192), [entry('no-tools-model', { supportsTools: false })]).supportsTools).toBe(false);
  });
});

describe('the window a model is judged on', () => {
  const reg = [entry('tiny-model', { maxContextWindow: 8192 })];
  it('a registry ceiling clamps a loaded window, and stands in when the window is unknown', () => {
    expect([32_768, 4096].map((w) => effectiveContextForModel(w, 'tiny-model-q4', reg))).toEqual([8192, 4096]);
    expect(effectiveContextForModel(32_768, 'unknown-model', reg)).toBe(32_768);
    expect([effectiveContextForModel(null, 'tiny-model-q4', reg), effectiveContextForModel(null, 'unknown-model', reg)]).toEqual([8192, null]);
  });

  it('sizing uses the clamped window for EVERY provider: an 8k model loaded at 128k is not roomy, even behind an openai-compatible endpoint', () => {
    expect(resolveProfile(local('tiny-model-q4', 128_000), reg).exposeSkillCatalog).toBe(false);
    // mcpBudgetSizing once clamped only for local-engine: a tiny model got 20,000 tokens of tool schema.
    const p = resolveProfile(hosted('openai-compatible', 131_072, 'tiny-model-q4'), reg);
    expect(p.mcpToolBudgetTokens).toBe(resolveProfile(local('m', 8_192)).mcpToolBudgetTokens);
    expect(p.injectionBudgetTokens).toBeLessThan(10_000);
  });

  it.each([
    ['an unmeasured/null window', null, 750], ['a small window', 8_192, 750],
    ['a mid window (>= 32,768)', 64_000, 4_000], ['a large window (>= 100,000)', 128_000, 20_000],
  ])('MCP tool-schema budget for %s is its tier', (_n, window, tokens) => {
    expect(resolveProfile(local('m', window)).mcpToolBudgetTokens).toBe(tokens);
  });

  it('an openai-compatible endpoint is sized like local (usually Ollama): unmeasured is small, a measured 8k gets the small tier', () => {
    expect(resolveProfile(hosted('openai-compatible', null, 'whatever')).exposeSkillCatalog).toBe(false);
    expect(resolveProfile(hosted('openai-compatible', 8_000, 'm')).mcpToolBudgetTokens).toBe(750);
  });

  it('the assumed window for an unknown model: 250k cloud, 32k local or on this computer; a registry entry never changes it', () => {
    const assumed = (t: ProviderType, onThisComputer?: boolean, id = 'm', r?: KnownModelEntry[]) =>
      resolveProfile(hosted(t, null, id, { onThisComputer }), r).assumedContextWindow;
    for (const t of ['openrouter', 'anthropic', 'openai', 'google', 'chatgpt', 'openai-compatible'] as const) expect(assumed(t, false), t).toBe(250_000);
    expect([assumed('local-engine'), assumed('openai-compatible', true)]).toEqual([32_768, 32_768]);
    const known = [entry('^known', { maxToolPresentation: 'full', maxContextWindow: 8192 })];
    expect([assumed('local-engine', undefined, 'known-1', known), assumed('openrouter', undefined, 'known-1', known)]).toEqual([32_768, 250_000]);
    expect(resolveProfile(hosted('openai-compatible')).providerType).toBe('openai-compatible');
  });
});

describe('skills and prompt injection', () => {
  it('window size decides what it can AFFORD: large gets catalog + generous budget, small neither, mid a catalog but a tighter budget', () => {
    const big = resolveProfile(local('qwen3.6-122b', 128_000));
    expect([big.exposeSkillCatalog, big.injectionBudgetTokens > 10_000]).toEqual([true, true]);
    const small = resolveProfile(local('gemma-3n', 8_192));
    expect([small.exposeSkillCatalog, small.injectionBudgetTokens < 4_000]).toEqual([false, true]);
    // 80k, not 64k: 64k is the engine default, where an unknown model counts as small.
    const mid = resolveProfile(local('some-35b', 80_000));
    expect([mid.exposeSkillCatalog, mid.injectionBudgetTokens < 10_000]).toEqual([true, true]);
    expect(resolveProfile(local('some-35b', 65_536)).exposeSkillCatalog).toBe(false);
    expect(resolveProfile(local('mystery', null)).exposeSkillCatalog).toBe(false);   // never assume room
  });

  // A 2B model with `-c 128000` once got the whole catalog and spent its turn reciting twelve skills.
  it('a big window does not make a small model capable: capability AND room are both required; the budget tracks the window only', () => {
    const q2b = resolveProfile(local('Qwen3.5-2B-Q8_0', 128_000));
    expect([q2b.maxToolPresentation, q2b.exposeSkillCatalog]).toEqual(['simplified', false]);
    expect(q2b.injectionBudgetTokens).toBeGreaterThan(10_000);   // still able to be handed a long skill body by /skill-name
    const withRegistry = (presentation: 'full' | 'simplified', window: number) =>
      resolveProfile(local('m-q8', window), [entry('^m-', { maxToolPresentation: presentation })]).exposeSkillCatalog;
    expect([withRegistry('simplified', 1_000_000), withRegistry('full', 128_000), withRegistry('full', 8_192)]).toEqual([false, true, false]);
  });
});

describe('images, vision, output size, parallel work — provider-type facts and their precedence', () => {
  it('only direct Anthropic can carry an image inside a tool result, and no registry entry changes that', () => {
    expect(resolveProfile(hosted('anthropic', 200_000, 'claude-opus-5')).nativeImageToolResults).toBe(true);
    for (const t of ['openai', 'google', 'openrouter', 'openai-compatible', 'local-engine', 'chatgpt'] as const) {
      expect(resolveProfile(hosted(t, 32_768)).nativeImageToolResults, t).toBe(false);
    }
    expect(resolveProfile(local('qwen3.6-35b-moe-q4', 32_768), MOE).nativeImageToolResults).toBe(false);
  });

  it('vision: registry beats the catalog\'s discovered value beats the provider default, in either direction', () => {
    const vis = (d: DiscoveredModel, r?: KnownModelEntry[]) => resolveProfile(d, r).supportsVision;
    expect(vis(hosted('openrouter', 128_000, 'some/v', { supportsVision: true }))).toBe(true);
    expect(vis(hosted('anthropic', 128_000, 'some/m', { supportsVision: false }))).toBe(false);   // anthropic's default is true, so only a real override passes
    expect([vis(hosted('openrouter', 128_000, 'some/u')), vis(hosted('anthropic', 200_000, 'claude-opus-5'))]).toEqual([false, true]);
    const yes = [entry('special-vision-model', { supportsVision: true })];
    const no = [entry('special-novision-model', { supportsVision: false })];
    expect(vis(hosted('openrouter', 128_000, 'special-vision-model', { supportsVision: false }), yes)).toBe(true);
    expect(vis(hosted('openrouter', 128_000, 'special-novision-model', { supportsVision: true }), no)).toBe(false);
  });

  it('image size limits are a provider-type fact: OpenAI/ChatGPT the big patch budget, Anthropic/OpenRouter add a 100-image cap, all else (local included) the default', () => {
    const DEFAULT = { maxEdgePx: 4096, maxPatches: 16_384 };
    const lim = (d: DiscoveredModel) => resolveProfile(d).imageLimits;
    for (const t of ['openai', 'chatgpt'] as const) expect(lim(hosted(t)), t).toEqual({ maxEdgePx: 8192, maxPatches: 30_000 });
    for (const t of ['anthropic', 'openrouter'] as const) expect(lim(hosted(t)), t).toEqual({ ...DEFAULT, maxImagesPerRequest: 100 });
    for (const d of [hosted('google'), hosted('openai-compatible'), local('mystery-3b', 8_192), local('qwen2.5-7b-instruct', 32_768)]) expect(lim(d)).toEqual(DEFAULT);
    expect(CLOUD_DEFAULT.imageLimits).toEqual(DEFAULT);
  });

  it('the per-step output cap: a user\'s key gets the published maximum (cap 128k, unknown 16k); OpenRouter the model\'s own maximum (32k only when unlisted); sign-in none; local up to 32k, at most half its window', () => {
    const cap = (t: ProviderType, max?: number) => resolveProfile(hosted(t, null, 'm', { maxOutputTokens: max })).outputCap;
    expect([cap('anthropic', 128_000), cap('openai', 100_000), cap('google', 1_000_000), cap('anthropic')]).toEqual([128_000, 100_000, 128_000, 16_000]);
    // No fixed 32k ceiling on OpenRouter: the 402 retry covers running out of credit.
    expect([cap('openrouter', 128_000), cap('openrouter', 8_192), cap('openrouter')]).toEqual([128_000, 8_192, 32_000]);
    const localCap = (window: number) => resolveProfile(local('qwen2.5-7b-instruct', window)).outputCap;
    expect([cap('chatgpt', 128_000), localCap(32_768), localCap(131_072)]).toEqual([undefined, 16_384, 32_000]);
  });

  it('parallel specialists: hosted gets the flat constant; an unknown local model is 1; a known one follows the engine\'s slot count clamped to 1-4, or 1 when unreported', () => {
    expect(HOSTED_MAX_CONCURRENT_SPECIALISTS).toBe(4);   // pinned: comparing the constant with itself would survive a nonsense value
    expect(CLOUD_DEFAULT.maxConcurrentSpecialists).toBe(HOSTED_MAX_CONCURRENT_SPECIALISTS);
    for (const t of FRONTIER) expect(resolveProfile(hosted(t, 128_000)).maxConcurrentSpecialists, t).toBe(4);
    expect(resolveProfile(local('mystery-3b', 8_192, { totalSlots: 4 })).maxConcurrentSpecialists).toBe(1);
    for (const [slots, want] of [[4, 4], [2, 2], [8, 4], [0, 1], [undefined, 1], [null, 1]] as const) {
      expect(resolveProfile(local('qwen3.6-35b-moe-q4', 32_768, { totalSlots: slots }), MOE).maxConcurrentSpecialists, `${slots}`).toBe(want);
    }
  });

  it('the "reading your prompt" notice is for models on the user\'s own hardware: local and openai-compatible, never hosted, no registry override', () => {
    for (const t of FRONTIER) expect(resolveProfile(hosted(t, 128_000)).announcePrefill, t).toBe(false);
    expect(CLOUD_DEFAULT.announcePrefill).toBe(false);
    expect([local('mystery-3b', 8_192), local('qwen3.6-35b-moe-q4', 131_072), hosted('openai-compatible', null, 'llama3.3:70b')]
      .map((d) => resolveProfile(d, MOE).announcePrefill)).toEqual([true, true, true]);
  });
});

describe('Sign in with ChatGPT is a real provider kind, not a small local model by accident', () => {
  it('a plan model with no measured window gets frontier sizing, the GPT prompt and vision', () => {
    const p = resolveProfile(hosted('chatgpt', null, 'gpt-5.6'));
    expect([p.exposeSkillCatalog, p.promptVariant, p.supportsVision, p.canDelegate, p.supportsParallelToolCalls, p.maxToolPresentation])
      .toEqual([true, 'gpt', true, true, true, 'full']);
    expect([p.injectionBudgetTokens, p.mcpToolBudgetTokens]).toEqual([20_000, CLOUD_DEFAULT.mcpToolBudgetTokens]);
  });

  it('is identical to a direct OpenAI key for the same GPT model (apart from the output cap), and matches OpenRouter except where OpenRouter is only a transport', () => {
    for (const modelId of ['gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.5', 'gpt-5.4-mini']) {
      for (const contextLength of [null, 272_000]) {
        // The plan's endpoint refuses any output cap, so it carries none; a direct key gets its policy cap.
        const { outputCap: _keyCap, ...viaKey } = resolveProfile(hosted('openai', contextLength, modelId));
        expect(resolveProfile(hosted('chatgpt', contextLength, modelId)), `${modelId} @ ${contextLength}`).toEqual({ ...viaKey, providerType: 'chatgpt' });
      }
    }
    const viaPlan = resolveProfile(hosted('chatgpt', null, 'gpt-5.6'));
    const viaRouter = resolveProfile(hosted('openrouter', null, 'openai/gpt-5.6', { supportsVision: true }));
    const { outputCap: _orCap, ...rest } = viaRouter;
    // Deliberate differences: the GPT prompt overlay and OpenAI's patch budget (a provider-TYPE fact).
    expect(viaPlan).toEqual({ ...rest, promptVariant: 'gpt', imageLimits: IMAGE_LIMITS_OPENAI, providerType: 'chatgpt' });
    // OpenRouter without the catalog fact has no vision; the plan does, because it is not a transport.
    expect(resolveProfile(hosted('openrouter', null, 'openai/gpt-5.6')).supportsVision).toBe(false);
  });

  it('every provider kind the app knows resolves a profile (the Record fails to COMPILE when a provider is added and the harness forgotten)', () => {
    const every: Record<ProviderType, true> = {
      'local-engine': true, 'openai-compatible': true, openrouter: true, anthropic: true, openai: true, google: true, chatgpt: true,
    };
    for (const t of Object.keys(every) as ProviderType[]) expect(typeof resolveProfile(hosted(t)).injectionBudgetTokens, t).toBe('number');
  });
});
