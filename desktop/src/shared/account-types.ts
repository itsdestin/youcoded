// Request/response shapes of the YouCoded account channels (account:*), shared by the channel table and the window.claude type.
// The renderer imports here are type-only, so nothing crosses the process boundary.
import type { AuthStartResponse, AuthPollResponse } from '../renderer/state/marketplace-api-client';
import type { MarketplaceUser } from '../main/marketplace-auth-store';

export type { AuthStartResponse, AuthPollResponse, MarketplaceUser };

/** A call that can fail with a status the caller words for the person (kept plain so it survives structuredClone). */
export type ApiResult<T> =
  | { ok: true; value: T }
  | { ok: false; status: number; message: string };

/** Export all account data: { path } on save, { canceled: true } on cancel, { ok:false } on error. Not an ApiResult. */
export type AccountExportResult = { path: string } | { canceled: true } | { ok: false; status: number; error: string };
