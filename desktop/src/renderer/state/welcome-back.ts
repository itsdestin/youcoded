// Welcome back: on a cold start, offers the conversations open at last close. The list lives
// in main, per install, never synced.
import type { ModelBinding } from '../../shared/provider-types';
import type { PortableModelRef, ReopenEntry } from '../../shared/types';

const sessionApi = () => window.claude?.session;

/** Each with its Skip-permissions flag. Empty where there is no list (Android). */
export async function fetchReopenList(): Promise<ReopenEntry[]> {
  try {
    const rows: unknown = await sessionApi()?.reopenList?.();
    if (!Array.isArray(rows)) return [];
    // A bare string is the older shape: read as Skip permissions off.
    return rows.flatMap((r): ReopenEntry[] => {
      if (typeof r === 'string') return [{ id: r, skipPermissions: false }];
      if (r && typeof r === 'object' && typeof (r as ReopenEntry).id === 'string') {
        return [{ id: (r as ReopenEntry).id, skipPermissions: (r as ReopenEntry).skipPermissions === true }];
      }
      return [];
    });
  } catch {
    // No screen this launch; everything is still in Resume session.
    return [];
  }
}

/** Don't offer these again next launch. */
export async function forgetReopenList(ids: readonly string[]): Promise<void> {
  try { await sessionApi()?.forgetReopen?.([...ids]); } catch { /* next launch re-offers them; harmless */ }
}

interface ProviderLike { id: string; type: string; label?: string; enabled?: boolean; ready?: boolean }
interface CatalogLike { id: string; providerId: string }

/** A native conversation's last model as a binding on THIS device; null if not set up here
 *  (the row is left for a manual Resume, which asks). */
export function resolveNativeBinding(
  ref: PortableModelRef | undefined,
  providers: readonly ProviderLike[],
  catalog: readonly CatalogLike[],
): ModelBinding | null {
  if (!ref) return null;
  if (ref.providerType === 'openai-compatible') {
    // A typed custom model: reuse only an unambiguous endpoint name, or private history
    // could go to the wrong server.
    const matches = providers.filter(p => p.type === ref.providerType && p.label === ref.providerLabel);
    const p = matches.length === 1 ? matches[0] : undefined;
    return p?.enabled === true && p.ready === true ? { providerId: p.id, modelId: ref.modelId } : null;
  }
  const match = catalog.find((m) => {
    const p = providers.find((row) => row.id === m.providerId);
    return !!p && p.type === ref.providerType && m.id === ref.modelId;
  });
  return match ? { providerId: match.providerId, modelId: match.id } : null;
}
