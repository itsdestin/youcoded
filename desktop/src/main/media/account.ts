import type { ProviderConfig } from '../../shared/provider-types';

/**
 * Which account pays for a media call (design §2).
 * WHY a pure function: the rule must be deterministic and testable without a registry —
 * the maker on the card picks the SERVICE; this picks the ROW inside that service.
 * `rowsOfService` are the registry's rows of the service's type, in file order.
 * The row the chat itself runs on wins (the user is already paying through it); otherwise the
 * first enabled row. A Claude Code chat has no row, so it passes null and the first enabled wins.
 * null = no usable account (the caller shows the no-provider notice).
 */
export function choosePayingRow(
  chatRowId: string | null | undefined,
  rowsOfService: readonly ProviderConfig[],
): ProviderConfig | null {
  const enabled = rowsOfService.filter((r) => r.enabled);
  return enabled.find((r) => r.id === chatRowId) ?? enabled[0] ?? null;
}
