// host-models.ts — the ONE answer to "which models can THIS device run?". Two readers share it so they can never disagree:
//   * a watching device's model picker (peer-actions.ts `models:available`, answered by the device that runs the chat), and
//   * "Move to <device>" / "run it there" (mesh-move-host.ts `canStart`, answered by the device the chat would go to).
// WHY one function: the owner's rule is that a move is refused `model-missing` exactly when the target's own list lacks the chat's model, and
// the picker on a watching screen offers exactly that list. Two copies would drift, and a move could then start a chat on a model the picker would not offer.
import { CLAUDE_MODEL_ALIASES } from '../shared/claude-models';
import { claudeAliasForModelId } from '../shared/model-ids';
import type { ModelBinding } from '../shared/provider-types';
import { agyCatalogRows } from './agy/catalog-rows';
import type { AgyModelCacheData } from './agy/model-cache';
import type { AgyStatus } from './agy/manager';
import { byKind, type MeshChatKind } from '../shared/mesh-chat-kind';

/** What this device can switch a chat to: the models of its own build (Claude Code chats) or its own providers (assistant chats), and the one the chat is on. */
export interface HostModels {
  provider: 'claude' | 'native' | 'antigravity';
  claudeAliases: string[];
  native: Array<{ providerId: string; modelId: string; label: string }>;
  providerLabels: Record<string, string>;
  /** Each provider's kind, so a watching picker draws the same marks as this device's. */
  providerTypes?: Record<string, string>;
  binding: { providerId: string; modelId: string } | null;
  /** Claude Code chats only, for the move check: names beyond the built-in ones that Claude Code here would accept. */
  claudeOwn?: ClaudeOwnNames;
  /** Claude Code chats only: this device's Fast mode and effort level (what its own picker shows), so a watching device never shows ITS OWN setting for the chat. */
  modes?: HostModes;
}
export interface HostModes { fast?: boolean; effort?: string }

/** `any`: requests go somewhere that names its own models (a gateway, Bedrock, Vertex, Foundry), so no name can be called wrong from here. `allowed`: the organisation's or person's allow-list. */
export interface ClaudeOwnNames { any: boolean; names: string[]; allowed: string[] | null }

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const NAMING_VARS = ['ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_FABLE_MODEL', 'ANTHROPIC_CUSTOM_MODEL_OPTION'];

/** What Claude Code's settings files and environment say about model names (code.claude.com/docs/en/model-config). */
export function claudeOwnNames(layers: Array<Record<string, unknown>>, env: Record<string, string | undefined>): ClaudeOwnNames {
  const vars: Record<string, unknown> = { ...env };
  const names: unknown[] = []; let allowed: string[] | null = null;
  for (const s of layers) {
    if (isObject(s.env)) Object.assign(vars, s.env);
    names.push(s.model, ...(isObject(s.modelOverrides) ? Object.entries(s.modelOverrides).flat() : []));
    if (Array.isArray(s.availableModels)) allowed = [...(allowed ?? []), ...s.availableModels.filter((m): m is string => typeof m === 'string')];
  }
  const on = (k: string): boolean => !!vars[k] && vars[k] !== '0' && vars[k] !== 'false';
  const base = typeof vars.ANTHROPIC_BASE_URL === 'string' ? vars.ANTHROPIC_BASE_URL : '';
  const any = ['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'].some(on) || (!!base && !/^https?:\/\/api\.anthropic\.com(\/|:|$)/i.test(base));
  names.push(...NAMING_VARS.map((k) => vars[k]));
  return { any, names: names.filter((n): n is string => typeof n === 'string' && !!n), allowed };
}

/** Would Claude Code here take this name, which is none of the built-in ones? Claude Code starts with any name and fails at the first message, so this is decided from the settings. */
function takesOwnName(own: ClaudeOwnNames, model: string): boolean {
  // (the name came from another device and becomes a command-line argument)
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/[\]@-]{0,200}$/.test(model)) return false;
  if (own.allowed && !own.allowed.some((a) => model === a || model.startsWith(`${a}-`))) return false;
  return model.startsWith('claude-') || own.any || own.names.includes(model);
}

/** The slice of the app's native runtime this needs (the same two reads the model picker makes on its own device). */
export interface ModelSources {
  modelCatalog: { get(providers: never): Promise<unknown> };
  providerRegistry: { list(): Promise<unknown> };
}

export const claudeModels = (): HostModels => ({ provider: 'claude', claudeAliases: [...CLAUDE_MODEL_ALIASES], native: [], providerLabels: {}, binding: null });
export const noModels = (): HostModels => ({ provider: 'claude', claudeAliases: [], native: [], providerLabels: {}, binding: null });

/** Antigravity's model families on this device, from the list it last reported (this never starts agy). */
export async function antigravityModels(rt: { agy: { savedModels(): Promise<{ data: AgyModelCacheData | null; probing: boolean }>; status(): AgyStatus } } | null | undefined): Promise<HostModels> {
  if (!rt) return { ...noModels(), provider: 'antigravity' };
  const { data, probing } = await rt.agy.savedModels().catch(() => ({ data: null, probing: false }));
  return { ...noModels(), provider: 'antigravity', native: agyCatalogRows(data, rt.agy.status(), probing).map((r) => ({ providerId: r.providerId, modelId: r.id, label: r.label ?? r.id })) };
}

/** The assistant's own list on this device: every model of every provider that is set up here. `binding` is filled by the caller (it is a fact of one live session). */
export async function nativeModels(rt: ModelSources | null | undefined, binding: ModelBinding | null = null): Promise<HostModels> {
  if (!rt) return { ...noModels(), provider: 'native' };
  const providers = (await rt.providerRegistry.list()) as Array<{ id?: string; label?: string; type?: string }>;
  const catalog = (await rt.modelCatalog.get(providers as never)) as Array<{ id: string; providerId: string; label?: string }>;
  const providerLabels: Record<string, string> = {};
  const providerTypes: Record<string, string> = {};
  for (const p of providers) if (p?.id) { providerLabels[p.id] = p.label ?? p.id; if (p.type) providerTypes[p.id] = p.type; }
  return {
    provider: 'native', claudeAliases: [], providerLabels, providerTypes,
    native: catalog.map((m) => ({ providerId: m.providerId, modelId: m.id, label: m.label ?? m.id })),
    binding: binding?.providerId && binding.modelId ? { providerId: binding.providerId, modelId: binding.modelId } : null,
  };
}

/**
 * Does `models` (this device's own list) have the chat's last model? Returns the binding to start an assistant chat on, or a named reason it cannot.
 * A Claude chat names a Claude model that this device offers as an alias. An assistant chat is started only on the SAME provider AND model it ran on (`provider`, sent by the device it ran on): the
 * same model id can be served by two providers that bill differently, so a chat is never moved onto a provider the person did not use. No provider known (nothing was running): refused, never guessed.
 */
export function resolveChatModel(models: HostModels, runtime: MeshChatKind, model: string | null, provider: string | null = null): { ok: true; alias?: string; binding?: ModelBinding } | { ok: false } {
  return byKind<() => { ok: true; alias?: string; binding?: ModelBinding } | { ok: false }>(runtime, {
    native: () => {
      if (!model || !provider) return { ok: false };
      const hits = models.native.filter((m) => m.modelId === model && m.providerId === provider);
      return hits.length === 1 ? { ok: true, binding: { providerId: hits[0].providerId, modelId: hits[0].modelId } } : { ok: false };
    },
    'claude-code': () => {
      if (!model) return { ok: true };
      const alias = claudeAliasForModelId(model);
      if (alias && models.claudeAliases.includes(alias)) return { ok: true, alias };
      // a name of this computer's own setup is passed on exactly as it is, never swapped for a built-in one
      return models.claudeOwn && takesOwnName(models.claudeOwn, model) ? { ok: true, alias: model } : { ok: false };
    },
    antigravity: () => ({ ok: true }),   // agy starts on its own saved model
  })();
}
