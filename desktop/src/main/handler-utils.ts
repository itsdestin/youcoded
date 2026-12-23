// Shared by the token-bound handler modules so they cannot drift on the error contract the
// renderer relies on.

import type { MarketplaceAuthStore } from "./marketplace-auth-store";
import { MarketplaceApiError } from "../renderer/state/marketplace-api-client";
import type { ApiResult } from "./marketplace-api-handlers";
import { log } from "./logger";

/** What a failure that is not the server's answer says. No network and a timeout would otherwise read "fetch
 *  failed". No "Try again" here: the sign-in screen adds its own. */
export function localFailureMessage(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  return (e.name === 'TypeError' && e.message === 'fetch failed') || e.name === 'TimeoutError'
    ? "Couldn't reach YouCoded's server. Check your internet connection."
    : e.message;
}

// A plain object, because structuredClone drops custom Error fields such as `status` across the
// contextBridge.
export async function wrap<T>(run: () => Promise<T>): Promise<ApiResult<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (e) {
    if (e instanceof MarketplaceApiError) return { ok: false, status: e.status, message: e.message };
    return { ok: false, status: 0, message: localFailureMessage(e) }; // status:0 = non-API error (network, parse, etc.)
  }
}

const MAX_LOGGED_SERVER_MESSAGE = 200;

// social-handlers registers this and relays it as a presence event, so the person sees a notice.
type SessionLostListener = (info: { surface: string }) => void;
let sessionLostListener: SessionLostListener | null = null;
/** One listener; a later registration replaces the earlier one (hot reload). Pass null to clear. */
export function setSessionLostListener(fn: SessionLostListener | null): void { sessionLostListener = fn; }

/** The one place a server 401 signs the account out: keeping the token strands the person "signed
 *  in" with every call failing. Never silent. Logs and notifies once per burst (only the first
 *  finds a token). A sign-out the person chose does not come through here. */
export function clearSessionAfter401(store: MarketplaceAuthStore, surface: string, serverMessage: string): void {
  // No token also covers a sign-in file that could not be read just then; writing over it would sign the person out.
  if (store.getToken() === null) return;
  store.signOut();
  log('WARN', 'Auth', 'account session cleared — a call came back 401', {
    surface,
    // Capped: a non-JSON body (a captive portal's HTML page) arrives whole and would flood the log.
    serverMessage: serverMessage.slice(0, MAX_LOGGED_SERVER_MESSAGE),
  });
  try { sessionLostListener?.({ surface }); } catch { /* a notice that fails to send must never undo the sign-out */ }
}

export function makeClearSessionOn401(store: MarketplaceAuthStore, surface: string) {
  return <T>(result: ApiResult<T>): ApiResult<T> => {
    if (!result.ok && result.status === 401) clearSessionAfter401(store, surface, result.message);
    return result;
  };
}
