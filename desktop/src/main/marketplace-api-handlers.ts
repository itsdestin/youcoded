// Builds the marketplace API client and hands it to the channel table.
// Security: the sign-in token stays in the main process, never the renderer.

import type { MarketplaceAuthStore } from "./marketplace-auth-store";
import { createMarketplaceApiClient, MARKETPLACE_API_HOST } from "../renderer/state/marketplace-api-client";
import type { InstalledSkillSource } from "./install-reconcile";
import { bindAccountDeps } from "./ipc/account";

// A plain object because the contextBridge drops custom Error fields, and the renderer needs
// the status (403 = install gate).
export type ApiResult<T> = { ok: true; value: T } | { ok: false; status: number; message: string };

export function registerMarketplaceApiHandlers(
  store: MarketplaceAuthStore,
  // Without it the sign-in reconcile reports plugin directories only, and skill pages stay gated.
  installedSkillSource: InstalledSkillSource | null = null,
): void {
  // getToken() is read per request so sign-out takes effect immediately.
  const client = createMarketplaceApiClient({
    host: MARKETPLACE_API_HOST,
    getToken: () => store.getToken(),
  });

  bindAccountDeps({ store, client, installedSkillSource });
}
