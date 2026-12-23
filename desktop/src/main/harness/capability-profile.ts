// Capability profiles, resolved in three layers (curated known model, discovered facts, safe
// fallback). The harness never branches on a model-name string; only the registry matcher does.
import { outputCapFor, publishedOutputMax } from '../providers/output-cap';
import { KNOWN_MODELS, matchKnownModel, type KnownModelEntry } from './known-models';
import { HOSTED_MAX_CONCURRENT_SPECIALISTS } from './specialists/limits';
import { UNKNOWN_CLOUD_WINDOW, UNKNOWN_LOCAL_WINDOW } from './compaction';
import { DEFAULT_CONTEXT_SIZE } from '../engine/engine-config';
// Type-only: checks that this file's provider list keeps up with the app's.
import type { ProviderType } from '../../shared/provider-types';

/** @public (harness/known-models.ts, by import()) */
export type ToolPresentation = 'full' | 'simplified';
export type PromptVariant = 'anthropic' | 'gpt' | 'default' | 'local-small';

export interface CapabilityProfile {
  /** The model runs on this computer (the app's engine, or a custom local address). It gets no NotifyUser. */
  runsHere?: boolean;
  maxToolPresentation: ToolPresentation;   // simplified = compact descriptions + serial calls
  promptVariant: PromptVariant;            // which steering overlay to append
  doomLoopThreshold: number;               // identical-call repeats that trip the ask (2 for small)
  supportsParallelToolCalls: boolean;      // may the model emit >1 tool call per step?
  constrainToolArgs: boolean;              // inject the llama.cpp serial/grammar hook (local only)
  supportsTools: boolean;                  // false → run as plain chat (no tools attached)
  /** May the Skill tool be attached? Its description lists every installed skill (~1-2k tokens every
   * turn), too much for a small window; those sessions use /skill-name instead. */
  exposeSkillCatalog: boolean;
  /** Ceiling for content injected mid-session, sized from the real window, not the provider. */
  injectionBudgetTokens: number;
  /** Ceiling for MCP tool schemas. Deliberately without the frontier "assume roomy" shortcut: schemas
   * ride every request, so a hosted model with a small measured window is gated too. */
  mcpToolBudgetTokens: number;
  /** May a user message carry images? Conservative: a wrong `true` fails the turn, a wrong `false`
   * only tells the model it cannot view them. */
  supportsVision: boolean;
  /** Provider can carry an image inside a tool result; others get the wire-adapter split.
   * Provider fact; the registry never overrides it. */
  nativeImageToolResults: boolean;
  /** Admission limits for pictures (see ImageLimits). Provider-type fact. */
  imageLimits: ImageLimits;
  /** Output tokens one reply step may use. Absent = the manifest's limits.maxTokens. */
  outputCap?: number;
  /** The catalog's published maximum reply size, never a guess. A cut-off retry's boost stops here. */
  modelMaxOutput?: number;
  /** May the Task tool be attached? A weak orchestrator serial-collapses back into doing the work
   * itself. Gates the tool only, never NativeSessionHost.createChild. */
  canDelegate: boolean;
  /** How many specialists may run at once. Hosted: a flat constant. Local: the engine's measured
   * parallel-slot count, since the ceiling is hardware-bound. */
  maxConcurrentSpecialists: number;
  /** May the "Reading your prompt" heartbeat show? Provider fact, true only on the user's own
   * hardware, where prefill can take minutes. Hosted providers report no progress, so it would
   * mislead. 'openai-compatible' counts as local (Ollama / LM Studio). */
  announcePrefill: boolean;
  /** Window assumed when nothing knows the real one. Never stored or shown as the model's window. */
  assumedContextWindow: number;
  /** Needed by context-overflow recovery for custom endpoints (random ids). */
  providerType?: ProfileProviderType;
}

/** Per-request picture limits by provider type (patches are 32-px tiles, rounded up per axis).
 * Only OpenAI's 30,000 patches is measured; the rest are conservative placeholders, raised only
 * with a captured provider response. */
/** `maxImagesPerRequest` (absent = no cap): history pictures are resent every request, so past the
 * cap the oldest become a note. */
export interface ImageLimits { maxEdgePx: number; maxPatches: number; maxImagesPerRequest?: number }
/** OpenAI's wire. maxPatches verified; maxEdgePx 8192 is a guess kept loose enough that the patch
 * limit binds first. */
export const IMAGE_LIMITS_OPENAI: ImageLimits = { maxEdgePx: 8192, maxPatches: 30_000 };
/** Everyone else; unverified, below every known published limit. Not 2000 px: Anthropic's stricter
 * cap applies only past 20 pictures, so the session tightens on rejection instead. */
export const IMAGE_LIMITS_DEFAULT: ImageLimits = { maxEdgePx: 4096, maxPatches: 16_384 };
/** Anthropic and OpenRouter: adds Anthropic's 100-pictures cap (the 200k-window figure). */
const IMAGE_LIMITS_ANTHROPIC: ImageLimits = { ...IMAGE_LIMITS_DEFAULT, maxImagesPerRequest: 100 };
function imageLimitsFor(t: ProfileProviderType): ImageLimits {
  if (t === 'openai' || t === 'chatgpt') return IMAGE_LIMITS_OPENAI;
  return t === 'anthropic' || t === 'openrouter' ? IMAGE_LIMITS_ANTHROPIC : IMAGE_LIMITS_DEFAULT;
}

export type ProfileProviderType =
  | 'local-engine' | 'openrouter' | 'openai-compatible'
  | 'anthropic' | 'openai' | 'google'
  // ChatGPT sign-in: GPT-5.x models, treated like 'openai' everywhere below. A provider missing
  // from the lists falls to the small-local-model path silently.
  | 'chatgpt';

// ProviderType (shared) and ProfileProviderType must name the same providers: these type-only
// lines make tsc fail otherwise, forcing a yes/no in every set below.
type AssertNever<T extends never> = T;
void (0 as unknown as [
  AssertNever<Exclude<ProviderType, ProfileProviderType>>,
  AssertNever<Exclude<ProfileProviderType, ProviderType>>,
]);

// Layer 1: discovered facts.
export interface DiscoveredModel {
  providerType: ProfileProviderType; modelId: string; contextLength: number | null;
  /** Vision fact from a catalog that can answer (OpenRouter, llama-server). `undefined` = not
   * discovered; ranks below the registry, above the provider default. */
  supportsVision?: boolean;
  maxOutputTokens?: number | null;
  /** llama-server's parallel-slot count, readable only once the model is loaded (naming it in
   * /props autoloads it; docs/engine-dependencies.md). null or undefined both mean 1. */
  totalSlots?: number | null;
  /** A custom endpoint on this computer: assume a small window like the local engine's. */
  onThisComputer?: boolean;
  /** false = the catalog, or a refusal seen this run (rememberNoTools), says this model cannot take tools. */
  supportsTools?: boolean;
}

// Models whose provider refused tools this run, so later chats and switches do not pay the refusal again.
const refusedToolModels = new Set<string>();
export interface ToolModel { providerId: string; modelId: string }
export function rememberNoTools(m: ToolModel): void { refusedToolModels.add(`${m.providerId}\0${m.modelId}`); }
export function refusedTools(m: ToolModel): boolean { return refusedToolModels.has(`${m.providerId}\0${m.modelId}`); }

const SMALL_LOCAL_CONTEXT = 32_768;

export const CLOUD_DEFAULT: CapabilityProfile = {
  maxToolPresentation: 'full', promptVariant: 'default',
  doomLoopThreshold: 3, supportsParallelToolCalls: true,
  constrainToolArgs: false, supportsTools: true,
  exposeSkillCatalog: true, injectionBudgetTokens: 20_000,
  mcpToolBudgetTokens: 20_000,
  canDelegate: true,
  maxConcurrentSpecialists: HOSTED_MAX_CONCURRENT_SPECIALISTS,
  // Placeholder: resolveProfile always overrides it; false so direct use claims nothing.
  supportsVision: false,
  // Placeholder, like supportsVision.
  nativeImageToolResults: false,
  // Placeholder.
  imageLimits: IMAGE_LIMITS_DEFAULT,
  // Placeholder, also honest for hosted.
  announcePrefill: false,
  assumedContextWindow: UNKNOWN_CLOUD_WINDOW,
};

function cloudVariant(t: ProfileProviderType): PromptVariant {
  if (t === 'anthropic') return 'anthropic';
  if (t === 'openai' || t === 'chatgpt') return 'gpt';
  return 'default';
}

// Hosted providers with large windows we never discover: a null there means "not measured", not
// small. Not openai-compatible (often a local model in disguise). chatgpt is hosted (272k windows).
const FRONTIER_PROVIDERS: ReadonlySet<ProfileProviderType> = new Set(['anthropic', 'openai', 'google', 'openrouter', 'chatgpt']);

/** How much one Read, Bash, Grep or Glob may return, as a share of the usual limits. A window under 100k
 *  tokens gets a share (a 50k-character Read is most of an 8k model's window). Larger windows keep the
 *  usual limits: raising them would raise what a long chat costs (card #69). */
export function toolOutputScale(windowTokens: number | null | undefined): number {
  if (!windowTokens) return 1;
  return Math.max(0.12, Math.min(1, windowTokens / 100_000));
}

// The tool presentation this model will run with; separate so injectionSizing shares the precedence.
function presentationFor(d: DiscoveredModel, registry: KnownModelEntry[]): ToolPresentation {
  if (d.providerType !== 'local-engine') return CLOUD_DEFAULT.maxToolPresentation;
  const known = matchKnownModel(d.modelId, registry);
  return known?.maxToolPresentation ?? localFallback(d.contextLength).maxToolPresentation;
}

// Injection sizing follows the window, not the provider; a local model's unmeasured window is small.
function injectionSizing(d: DiscoveredModel, registry: KnownModelEntry[]): Pick<CapabilityProfile, 'exposeSkillCatalog' | 'injectionBudgetTokens'> {
  if (FRONTIER_PROVIDERS.has(d.providerType)) {
    return { exposeSkillCatalog: true, injectionBudgetTokens: CLOUD_DEFAULT.injectionBudgetTokens };
  }
  // The effective window, not the raw one.
  const window = effectiveContextForModel(d.contextLength, d.modelId, registry);
  // The window says whether a model can AFFORD the skill catalog, not whether it should choose
  // skills itself: a small model with a big -c recites them instead of working.
  const capable = presentationFor(d, registry) === 'full';
  return {
    exposeSkillCatalog: capable && window != null && window >= SMALL_LOCAL_CONTEXT,
    injectionBudgetTokens: window == null ? 2_000
      : window >= 100_000 ? 20_000
      : window >= SMALL_LOCAL_CONTEXT ? 6_000
      : 2_000,
  };
}

// MCP schema budget: shares injectionSizing's window boundaries but no FRONTIER shortcut, since
// schemas cost request bytes on every turn. An UNMEASURED frontier window still counts as roomy.
function mcpBudgetSizing(d: DiscoveredModel, registry: KnownModelEntry[]): number {
  if (FRONTIER_PROVIDERS.has(d.providerType) && d.contextLength == null) {
    return CLOUD_DEFAULT.mcpToolBudgetTokens;
  }
  // Clamp to a matching registry ceiling for every non-frontier provider: 'openai-compatible' is
  // often a local model launched with a huge num_ctx.
  const window = effectiveContextForModel(d.contextLength, d.modelId, registry);
  return window == null ? 750
    : window >= 100_000 ? 20_000
    : window >= SMALL_LOCAL_CONTEXT ? 4_000
    : 750;
}

// Layer 3: conservative fallback for an unknown local model. Behavioral fields only; sizing depends
// on the window and is spread on by resolveProfile, which keeps tsc checking every site.
type BehavioralProfile = Omit<CapabilityProfile, 'exposeSkillCatalog' | 'injectionBudgetTokens' | 'mcpToolBudgetTokens' | 'supportsVision' | 'assumedContextWindow'>;

// Measured ceiling for local parallel slots (docs/engine-dependencies.md). Separate from the hosted
// constant so they can diverge.
const LOCAL_SLOT_CLAMP_CEILING = 4;

// No reading means unknown: 1, never the ceiling.
function localSlotCap(totalSlots: number | null | undefined): number {
  if (totalSlots == null) return 1;
  return Math.max(1, Math.min(LOCAL_SLOT_CLAMP_CEILING, totalSlots));
}

function localFallback(ctx: number | null): BehavioralProfile {
  // Small = up to 32k, or exactly the engine default (the user never raised it, though an explicit
  // 64k is caught too). Not `<= default`, which would demote someone who chose 40k or 48k.
  const small = ctx == null || ctx <= 32_768 || ctx === DEFAULT_CONTEXT_SIZE;
  return {
    maxToolPresentation: small ? 'simplified' : 'full',
    promptVariant: small ? 'local-small' : 'default',
    doomLoopThreshold: small ? 2 : 3,
    supportsParallelToolCalls: false,
    constrainToolArgs: true,
    supportsTools: true,   // assume yes; the registry marks known tool-less models false
    // Always false for local-engine — this is a PROVIDER-TYPE fact (only direct
    // Only direct Anthropic can carry an image in a tool result.
    nativeImageToolResults: false,
    // Placeholder.
    imageLimits: IMAGE_LIMITS_DEFAULT,
    // An unvetted model is not an orchestrator, whatever its window.
    canDelegate: false,
    // Unvetted: 1, even with a live slot reading.
    maxConcurrentSpecialists: 1,
    // Only reached for local-engine; resolveProfile overrides anyway.
    announcePrefill: true,
  };
}

// The loaded window clamped to a known model's trained ceiling, else a big -c silently degrades it.
export function effectiveContextForModel(loadedContext: number | null, modelId: string, registry: KnownModelEntry[] = KNOWN_MODELS): number | null {
  const ceiling = matchKnownModel(modelId, registry)?.maxContextWindow;
  if (loadedContext == null) return ceiling ?? null;
  return ceiling ? Math.min(loadedContext, ceiling) : loadedContext;
}

// Multimodal through their own SDK. openrouter, openai-compatible and local-engine are transports,
// so they resolve from the registry or discovery. 'chatgpt' only serves GPT-5.x, all vision.
const VISION_PROVIDERS = new Set<ProfileProviderType>(['anthropic', 'openai', 'google', 'chatgpt']);

// Collapses "unknown" to false, the safe direction: a wrong `true` fails the turn.
function visionFor(d: DiscoveredModel, registry: KnownModelEntry[]): boolean {
  const known = matchKnownModel(d.modelId, registry);
  // Registry wins: the one place a modelId may be inspected.
  if (known?.supportsVision !== undefined) return known.supportsVision;
  // A discovered per-model fact beats the provider default.
  if (d.supportsVision !== undefined) return d.supportsVision;
  return VISION_PROVIDERS.has(d.providerType);
}

export function resolveProfile(d: DiscoveredModel, registry: KnownModelEntry[] = KNOWN_MODELS): CapabilityProfile {
  // Sizing depends only on the window.
  const sizing = injectionSizing(d, registry);
  // Separate: it skips the FRONTIER shortcut.
  const mcpToolBudgetTokens = mcpBudgetSizing(d, registry);
  const supportsVision = visionFor(d, registry);
  // Spread onto every return so the registry cannot override. ChatGPT uses OpenAI's wire, which has
  // no image-in-tool-result block.
  const nativeImageToolResults = d.providerType === 'anthropic';
  // Only the user's own hardware gets the prompt-reading notice; see the field's doc.
  const announcePrefill = d.providerType === 'local-engine' || d.providerType === 'openai-compatible';
  // A registry entry must never override a picture limit.
  const imageLimits = imageLimitsFor(d.providerType);
  // Spread last so no base or registry entry overrides them.
  const runsHere = d.providerType === 'local-engine' || (d.providerType === 'openai-compatible' && d.onThisComputer === true);
  const assumedContextWindow = runsHere
    ? UNKNOWN_LOCAL_WINDOW : UNKNOWN_CLOUD_WINDOW;
  const providerType = d.providerType;
  // A tool-less model sent tools fails every message, so this beats every layer above.
  const noTools: Partial<CapabilityProfile> = d.supportsTools === false ? { supportsTools: false } : {};
  if (d.providerType !== 'local-engine') {
    // The window is passed because a custom endpoint's cap is limited to half of it.
    const outputCap = outputCapFor(d.providerType, d.maxOutputTokens, d.contextLength ?? assumedContextWindow);
    return { ...CLOUD_DEFAULT, promptVariant: cloudVariant(d.providerType), ...sizing, mcpToolBudgetTokens, supportsVision, nativeImageToolResults, imageLimits, announcePrefill, assumedContextWindow, runsHere, providerType, ...(outputCap !== undefined ? { outputCap } : {}), ...(publishedOutputMax(d.maxOutputTokens) !== undefined ? { modelMaxOutput: publishedOutputMax(d.maxOutputTokens)! } : {}), ...noTools };
  }
  const base = localFallback(d.contextLength);
  const known = matchKnownModel(d.modelId, registry);   // LAYER 2 overlay
  // At most half the window (output-cap.ts).
  const localCap = outputCapFor(d.providerType, d.maxOutputTokens, d.contextLength ?? assumedContextWindow);
  const outputCapPart = { ...(localCap !== undefined ? { outputCap: localCap } : {}), ...(publishedOutputMax(d.maxOutputTokens) !== undefined ? { modelMaxOutput: publishedOutputMax(d.maxOutputTokens)! } : {}) };
  if (!known) return { ...base, ...sizing, mcpToolBudgetTokens, supportsVision, nativeImageToolResults, imageLimits, announcePrefill, assumedContextWindow, runsHere, providerType, ...outputCapPart, ...noTools };
  return {
    maxToolPresentation: known.maxToolPresentation ?? base.maxToolPresentation,
    promptVariant: known.promptVariant ?? base.promptVariant,
    doomLoopThreshold: known.doomLoopThreshold ?? base.doomLoopThreshold,
    supportsParallelToolCalls: known.supportsParallelToolCalls ?? base.supportsParallelToolCalls,
    constrainToolArgs: base.constrainToolArgs,           // always true for local
    supportsTools: known.supportsTools ?? base.supportsTools,
    // Delegation requires FULL presentation. Read base.maxToolPresentation, never base.canDelegate
    // (always false).
    canDelegate: (known.maxToolPresentation ?? base.maxToolPresentation) === 'full',
    // A registry match earns the measured slot count.
    maxConcurrentSpecialists: localSlotCap(d.totalSlots),
    ...sizing,
    mcpToolBudgetTokens,
    supportsVision,
    nativeImageToolResults,
    imageLimits,
    announcePrefill,
    assumedContextWindow,
    runsHere,
    providerType,
    ...outputCapPart,
    ...noTools,
  };
}
