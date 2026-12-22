// The single place that decides a theme's PublishState from registry entry, PR signals and
// local hash.

import type { ThemeRegistryEntry, PublishState } from '../../shared/theme-marketplace-types';

export interface PRRef { number: number; url: string }

export interface ResolverInputs {
  registryEntry: ThemeRegistryEntry | null;
  openPR: PRRef | null;
  recentlyMergedPR: PRRef | null;
  localHash: string;
  degradedReason?: string;
}

const MARKETPLACE_BASE = 'https://github.com/itsdestin/wecoded-themes/tree/main/themes';

export function resolvePublishState(inputs: ResolverInputs): PublishState {
  // gh unavailable or unauthenticated: PR state can't be trusted.
  if (inputs.degradedReason) {
    return { kind: 'unknown', reason: inputs.degradedReason };
  }

  // A pending PR wins; recentlyMergedPR covers the window before the registry updates.
  const pendingPR = inputs.openPR ?? inputs.recentlyMergedPR;
  if (pendingPR) {
    return { kind: 'in-review', prNumber: pendingPR.number, prUrl: pendingPR.url };
  }

  if (inputs.registryEntry) {
    const marketplaceUrl = `${MARKETPLACE_BASE}/${inputs.registryEntry.slug}`;
    // An entry with no contentHash counts as matching: missing data is not drift.
    const matches =
      !inputs.registryEntry.contentHash ||
      inputs.registryEntry.contentHash === inputs.localHash;
    return matches
      ? { kind: 'published-current', marketplaceUrl }
      : { kind: 'published-drift', marketplaceUrl };
  }

  return { kind: 'draft' };
}
