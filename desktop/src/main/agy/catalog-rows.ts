// The Antigravity rows appended to the `provider:catalog` reply (the model picker reads that one channel on desktop, phone and
// Android alike). WHY not in ModelCatalog.get(): that list also feeds the native assistant's model search, and an agy model is
// not something a native chat can run. WHY not a fake provider: agy is not a provider record; its rows carry `providerId:
// 'antigravity'` and nothing in the provider list points at them.
import type { AgyModelCacheData } from './model-cache';
import type { AgyStatus } from './manager';

/** The reply's extra fields on an Antigravity row. `status` is what we OBSERVED (see AgyStatus), `probing` = the one-time model list is still being fetched. */
export interface AgyCatalogRow {
  id: string;
  providerId: 'antigravity';
  label: string;
  agy: { status: AgyStatus['state']; current?: boolean; /** true on the single stand-in row used while no list is known: it means agy's own default model */ placeholder?: boolean; probing?: boolean };
}

/** A stand-in row has this id; a chosen model's row has agy's own modelId. */
export const AGY_PLACEHOLDER_ID = '';

export function agyCatalogRows(data: AgyModelCacheData | null, status: AgyStatus, probing: boolean): AgyCatalogRow[] {
  if (!data) return [{ id: AGY_PLACEHOLDER_ID, providerId: 'antigravity', label: 'Antigravity', agy: { status: status.state, placeholder: true, ...(probing ? { probing: true } : {}) } }];
  return data.models.map((m) => ({
    id: m.modelId, providerId: 'antigravity' as const, label: m.name,
    agy: { status: status.state, ...(m.modelId === data.currentModelId ? { current: true } : {}) },
  }));
}
