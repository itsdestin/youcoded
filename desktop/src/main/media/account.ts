import type { ProviderConfig } from '../../shared/provider-types';

/** Which account pays: the row the chat runs on, else the first enabled one of the service. A Claude Code chat passes null.
 *  null = no usable account. */
export function choosePayingRow(
  chatRowId: string | null | undefined,
  rowsOfService: readonly ProviderConfig[],
): ProviderConfig | null {
  const enabled = rowsOfService.filter((r) => r.enabled);
  return enabled.find((r) => r.id === chatRowId) ?? enabled[0] ?? null;
}
