// The Antigravity rows appended to the `provider:catalog` reply (the model picker reads that one channel on desktop, phone and
// Android alike). WHY not in ModelCatalog.get(): that list also feeds the native assistant's model search, and an agy model is
// not something a native chat can run. WHY not a fake provider: agy is not a provider record; its rows carry `providerId:
// 'antigravity'` and nothing in the provider list points at them.
import type { AgyModelCacheData } from './model-cache';
import type { AgyStatus } from './manager';
import type { AgyLevel } from '../../shared/agy-model-types';

/** The reply's extra fields on an Antigravity row. `status` is what we OBSERVED (see AgyStatus), `probing` = the one-time model list is still being fetched. */
export interface AgyCatalogRow {
  id: string;
  providerId: 'antigravity';
  label: string;
  /** `levels` = this family's thinking levels in agy's words (empty for the Orchestrators); `defaultLevel` = agy's own default level on its default family. */
  agy: { status: AgyStatus['state']; current?: boolean; /** true on the single stand-in row used while no list is known: it means agy's own default model */ placeholder?: boolean; probing?: boolean; levels?: AgyLevel[]; defaultLevel?: string };
}

/** A stand-in row has this id; a family's row has agy's own family id (one row per FAMILY, never per level). */
const AGY_PLACEHOLDER_ID = '';

export function agyCatalogRows(data: AgyModelCacheData | null, status: AgyStatus, probing: boolean): AgyCatalogRow[] {
  if (!data) return [{ id: AGY_PLACEHOLDER_ID, providerId: 'antigravity', label: 'Antigravity', agy: { status: status.state, placeholder: true, ...(probing ? { probing: true } : {}) } }];
  return data.families.map((f) => ({
    id: f.id, providerId: 'antigravity' as const, label: f.name,
    agy: {
      status: status.state, levels: f.levels,
      ...(f.id === data.current.family ? { current: true, ...(data.current.level ? { defaultLevel: data.current.level } : {}) } : {}),
    },
  }));
}
