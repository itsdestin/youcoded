// Install reconcile: tell the Worker every plugin this machine has. Voting requires an install row, and the
// marketplace UI reports only installs made while signed in (not bundled, earlier or other-device ones).
import path from 'path';
import { listInstalledPluginDirs } from './claude-code-registry';
import type { MarketplaceAuthStore } from './marketplace-auth-store';
import { createMarketplaceApiClient, MARKETPLACE_API_HOST } from '../renderer/state/marketplace-api-client';

/** Just enough of LocalSkillProvider to enumerate what is installed — passing the
 *  provider itself would drag its whole dependency tree into this module. */
export interface InstalledSkillSource {
  getInstalled(): Promise<Array<{ id: string }>>;
}

/** Server cap (MAX_INSTALL_BATCH). Slicing here keeps an unusually large
 *  profile from failing the whole reconcile with a 400. */
const MAX_BATCH = 200;

/** Every plugin id present on disk — the directory name IS the id. Includes
 *  bundled plugins, which is the point. */
export function installedPluginIds(): string[] {
  const ids = listInstalledPluginDirs().map((dir) => path.basename(dir));
  // Both roots are scanned, so an id can appear twice.
  return [...new Set(ids)].filter((id) => id.length > 0 && id.length <= 128);
}

/**
 * Every id votes can be cast on. TWO levels: plugin directories (`superpowers`) AND each scanned skill
 * (`superpowers:brainstorming`), which has its own page and needs its own install row.
 */
export async function installedMarketplaceIds(skills: InstalledSkillSource | null): Promise<string[]> {
  const ids = installedPluginIds();
  try {
    for (const s of await (skills?.getInstalled() ?? Promise.resolve([]))) {
      if (typeof s?.id === 'string' && s.id.length > 0 && s.id.length <= 128) ids.push(s.id);
    }
  } catch {
    // A provider failure must not lose the directory ids we already have.
  }
  return [...new Set(ids)];
}

/**
 * Report the full installed set. Fire-and-forget by contract: a failure here
 * must never block sign-in or surface an error — the only cost of missing it is
 * that voting stays gated until the next attempt.
 */
export async function reconcileInstalls(
  store: MarketplaceAuthStore,
  skills: InstalledSkillSource | null = null,
): Promise<void> {
  try {
    if (!store.getToken()) return;
    const ids = await installedMarketplaceIds(skills);
    if (ids.length === 0) return;
    const client = createMarketplaceApiClient({
      host: MARKETPLACE_API_HOST,
      getToken: () => store.getToken(),
    });
    await client.postInstalls(ids.slice(0, MAX_BATCH));
  } catch (err) {
    // Logged, not surfaced: a toast would be noise on every offline launch.
    console.warn('[install-reconcile] could not report installs (non-fatal):', err);
  }
}
