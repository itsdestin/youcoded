// Two user overrides, 'budget' and 'frontier', plus curated provider-matched
// defaults. No price heuristic, and every automatic choice must exist in the live catalog.
import type { CatalogModel, ModelBinding } from '../../../shared/provider-types';
import type { NativeHome } from '../../native-home';
import type { DelegatedModelsView } from '../../../shared/types';

export type DelegatedTier = 'budget' | 'frontier';

// Explicit ids: a heuristic could drift to a new premium model unreviewed.
const AUTOMATIC_DELEGATED_MODELS: Record<string, Record<DelegatedTier, string>> = {
  chatgpt: { budget: 'gpt-5.6-terra', frontier: 'gpt-5.6-sol' },
  openrouter: { budget: 'deepseek/deepseek-v4-flash-0731', frontier: 'moonshotai/kimi-k3' },
};

/** What an unset tier resolves to for a chat on this provider, for the hire card: {} means neither tier has one,
*  so an unset tier will not start. */
export function automaticDelegatedModels(providerId: string | undefined): Partial<Record<DelegatedTier, string>> {
  return { ...(providerId ? AUTOMATIC_DELEGATED_MODELS[providerId] : undefined) };
}

const FILE = 'delegated-models.json';
type DelegatedModelsFile = { v: 1; budget?: ModelBinding; frontier?: ModelBinding };
const EMPTY: DelegatedModelsFile = { v: 1 };

/** The two tiers in ~/.youcoded/delegated-models.json, written under NativeHome's
*  lock. Reads are sync because the Task tool needs them to validate a call. */
export class DelegatedModels {
  constructor(private home: NativeHome) {}

  /** null = unset; the resolver then tries a provider default, never the parent. */
  get(tier: DelegatedTier): ModelBinding | null {
    const data = (this.home.readJson(FILE) as DelegatedModelsFile | null) ?? EMPTY;
    return data[tier] ?? null;
  }

  /** Set or clear (null) one tier, read-modify-write under the file lock. */
  async set(tier: DelegatedTier, binding: ModelBinding | null): Promise<void> {
    await this.home.mutateJson(FILE, (cur) => {
      const data = (cur as DelegatedModelsFile | null) ?? EMPTY;
      if (binding === null) {
        // Omit rather than `delete`: never mutate what mutateJson handed us.
        const { [tier]: _dropped, ...rest } = data;
        return { ...rest, v: 1 };
      }
      return { ...data, v: 1, [tier]: binding };
    });
  }
}

/** For Settings: each set tier with a display label (raw modelId if it left the
*  catalog); unset stays null. */
export function delegatedModelsView(designated: DelegatedModels, catalog: CatalogModel[] | null): DelegatedModelsView {
  const rowFor = (tier: DelegatedTier): DelegatedModelsView['budget'] => {
    const binding = designated.get(tier);
    if (!binding) return null;
    const label = catalog?.find((m) => m.id === binding.modelId && m.providerId === binding.providerId)?.label ?? binding.modelId;
    return { providerId: binding.providerId, modelId: binding.modelId, label };
  };
  return { budget: rowFor('budget'), frontier: rowFor('frontier') };
}

/** What a Task call runs on: the call's `model` arg, else the definition's
*  modelPreference, else Budget. 'parent' is an explicit escape hatch, never the
*  fallback. Any other string is a specific model id, validated later. */
export function resolveRequestedModel(
  argModel: string | undefined,
  specialistPreference: 'parent' | DelegatedTier | undefined,
): 'parent' | DelegatedTier | { modelId: string } {
  // 'parent' is honored from the arg too, not looked up as a model id.
  if (argModel === 'budget' || argModel === 'frontier' || argModel === 'parent') return argModel;
  if (argModel) return { modelId: argModel };
  if (specialistPreference === 'budget' || specialistPreference === 'frontier' || specialistPreference === 'parent') return specialistPreference;
  // Implicit delegation starts at budget: inheriting an expensive parent is an invisible cost.
  return 'budget';
}

/** A requested model id could not be confirmed. Its own class so tools/task.ts can
*  show the message directly. */
export class DelegatedModelRefused extends Error {}

/** Structured refusal consumed by the Task card's recovery UI. */
export class DelegatedModelUnavailable extends Error {
  constructor(readonly tier: DelegatedTier) {
    super(`SPECIALIST_MODEL_UNAVAILABLE:${tier}`);
  }
}

/** Resolves the binding that launches the child. A configured tier overrides;
*  otherwise the curated model for the parent's provider. Anything unconfirmed by
*  the live catalog REFUSES: never substitute the possibly expensive parent. */
export function resolveDelegatedBinding(i: {
  requested: 'parent' | DelegatedTier | { modelId: string };
  parent: ModelBinding;
  designated: DelegatedModels;
  /** For specific-id validation only; null (not loaded) counts as not found. */
  catalog: CatalogModel[] | null;
}): { binding: ModelBinding; fellBack: boolean; automatic?: boolean; reason?: string } {
  const { requested, parent, designated, catalog } = i;

  if (requested === 'parent') {
    return { binding: parent, fellBack: false };
  }

  if (requested === 'budget' || requested === 'frontier') {
    const designatedBinding = designated.get(requested);
    if (designatedBinding) return { binding: designatedBinding, fellBack: false };

    const automaticId = AUTOMATIC_DELEGATED_MODELS[parent.providerId]?.[requested];
    const automatic = automaticId
      ? catalog?.find((model) => model.providerId === parent.providerId && model.id === automaticId)
      : undefined;
    if (automatic) {
      return {
        binding: { providerId: automatic.providerId, modelId: automatic.id },
        fellBack: false,
        automatic: true,
      };
    }

    // Fail closed: falling back to the parent would be an accidental cost.
    throw new DelegatedModelUnavailable(requested);
  }

  // A user-directed id: unconfirmed means refused.
  const matches = catalog?.filter((m) => m.id === requested.modelId) ?? [];
  if (matches.length !== 1) {
    if (matches.length > 1) {
      throw new DelegatedModelRefused(
        `Refused: "${requested.modelId}" is available from multiple providers, so the provider would be ambiguous. Use "budget"/"frontier" or assign the intended provider model to a tier in Settings.`,
      );
    }
    throw new DelegatedModelRefused(
      `Refused: "${requested.modelId}" is not an available model. Use ModelSearch to find the exact id, or use "budget"/"frontier".`,
    );
  }
  const [found] = matches;
  return { binding: { providerId: found.providerId, modelId: found.id }, fellBack: false };
}
