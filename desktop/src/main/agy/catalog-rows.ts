// Antigravity rows appended to the `provider:catalog` reply. Not in ModelCatalog.get(): that feeds the native model search, and a
// native chat cannot run an agy model. agy is not a provider record.
import type { AgyModelCacheData } from './model-cache';
import type { AgyStatus } from './manager';
import type { AgyLevel } from '../../shared/agy-model-types';

/** `status` is what we observed; `probing` = the model list is still being fetched. */
export interface AgyCatalogRow {
  id: string;
  providerId: 'antigravity';
  label: string;
  /** `levels` is empty for the Orchestrators. */
  agy: { status: AgyStatus['state']; current?: boolean; /** true on the single stand-in row used while no list is known: it means agy's own default model */ placeholder?: boolean; probing?: boolean; levels?: AgyLevel[]; defaultLevel?: string };
}

/** The stand-in row's id; a real row has agy's family id (one per family, never per level). */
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
