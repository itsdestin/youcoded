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
  /** Claude Code chats only: this device's Fast mode and effort level (what its own picker shows), so a watching device never shows ITS OWN setting for the chat. */
  modes?: HostModes;
}
export interface HostModes { fast?: boolean; effort?: string }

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
      return alias && models.claudeAliases.includes(alias) ? { ok: true, alias } : { ok: false };
    },
    antigravity: () => ({ ok: true }),   // agy starts on its own saved model
  })();
}
