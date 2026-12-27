// A native conversation's last model as a binding on this device.
import type { ModelBinding } from '../../shared/provider-types';
import type { PortableModelRef } from '../../shared/types';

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
