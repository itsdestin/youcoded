// desktop/src/main/conversations/portable-model.ts
// A native session's current binding in the store's portable shape: providerId is a device-local
// ULID, so persist the provider's type and label. Separate from ipc-handlers.ts to be testable.
import type { ModelBinding, ProviderStatus } from '../../shared/provider-types';
import type { PortableModelRef } from './store-core';

export function bindingToPortableModel(
  binding: ModelBinding | null,
  providers: ProviderStatus[],
): PortableModelRef | null {
  if (!binding) return null; // not native, or unknown to the host
  const row = providers.find((p) => p.id === binding.providerId);
  if (!row) return null; // provider removed: never guess a label
  return { modelId: binding.modelId, providerType: row.type, providerLabel: row.label };
}
