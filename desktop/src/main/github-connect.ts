/**
 * The one in-flight "Connect GitHub" flow over github-auth.ts's steps: start() returns the code to show,
 * then polls and calls emitDone exactly once.
 *
 * The token goes ONLY to the app's store and `gh`: never into a payload, log or return value.
 */

import { returnToApp } from './headless/host-bridge';
import {
  startDeviceFlow as realStartDeviceFlow,
  pollForToken as realPollForToken,
  completeLogin as realCompleteLogin,
  detectGh as realDetectGh,
  type DeviceFlow,
  type GhStatus,
} from './github-auth';
import { getGithubClient, fetchGithubLogin as realFetchGithubLogin } from './github-client';

/** Public payload pushed on `github:connect-done`. Never carries the token. */
export interface ConnectDonePayload {
  ok: boolean;
  login?: string;
  /** Typed reason: 'expired' | 'denied' | 'network' | 'refused' | 'cancelled' | 'login-failed' | 'unknown'
   *  | 'github-error:<code>'. */
  error?: string;
}

/** Public fields returned by `start()` — exactly what the modal needs to render. */
export interface ConnectStartResult {
  userCode: string;
  verificationUri: string;
  expiresAt: number;
}

/**
 * Injectable github-auth dependencies. Default to the real implementations;
 * tests pass fakes so the whole flow runs with no network / no spawn.
 */
export interface GithubConnectDeps {
  startDeviceFlow?: typeof realStartDeviceFlow;
  pollForToken?: typeof realPollForToken;
  completeLogin?: typeof realCompleteLogin;
  detectGh?: typeof realDetectGh;
  /** Persist the token in the app's own store (github-client). */
  storeToken?: (token: string, login?: string) => Promise<void>;
  /** REST GET /user → login, so the success payload works with no gh at all. */
  fetchLogin?: (token: string) => Promise<string | undefined>;
  /** Told once when GitHub approves and the connect succeeds. Defaults to bringing YouCoded back on the phone. */
  onConnected?: () => void;
}

export interface GithubConnect {
  /** Begin a flow: returns the modal's render fields and kicks off polling. */
  start(): Promise<ConnectStartResult>;
  /** Abort the in-flight flow (poll rejects 'cancelled' → emitDone). */
  cancel(): void;
}

export function createGithubConnect(
  emitDone: (p: ConnectDonePayload) => void,
  deps: GithubConnectDeps = {},
): GithubConnect {
  const startDeviceFlow = deps.startDeviceFlow ?? realStartDeviceFlow;
  const pollForToken = deps.pollForToken ?? realPollForToken;
  const completeLogin = deps.completeLogin ?? realCompleteLogin;
  const detectGh = deps.detectGh ?? realDetectGh;
  // Brings YouCoded back from GitHub's page on a phone (no-op elsewhere). Success only: a denial or expiry
  // must not pull the app forward.
  const onConnected = deps.onConnected ?? returnToApp;
  // Resolve the client per call: main.ts may register it after this orchestrator is created.
  const storeToken = deps.storeToken ?? (async (token: string, login?: string) => {
    const client = getGithubClient();
    if (!client) throw new Error('github-client not initialized');
    await client.setToken(token, login);
  });
  const fetchLogin = deps.fetchLogin ?? realFetchGithubLogin;

  // The single in-flight flow's abort handle. Non-null only while a flow runs.
  let controller: AbortController | null = null;
  // Id of the current flow. Per flow, not a shared `settled` flag: with two starts (double-click, or desktop
  // and remote) the aborted old flow must not emit 'cancelled' or block the new one.
  let activeFlowId = 0;

  async function start(): Promise<ConnectStartResult> {
    // Supersede any prior flow: abort it and bump the id so its finish() is a no-op.
    controller?.abort();
    const myId = ++activeFlowId;
    const myController = new AbortController();
    controller = myController;

    // Settles this flow exactly once; a superseded flow is silent.
    const finish = (p: ConnectDonePayload) => {
      if (myId !== activeFlowId) return;
      activeFlowId++;
      if (controller === myController) controller = null;
      emitDone(p);
    };

    // A network failure here rejects start(), so the modal shows it at once.
    let flow: DeviceFlow;
    try {
      flow = await startDeviceFlow();
    } catch (err) {
      if (controller === myController) controller = null;
      throw err;
    }

    const signal = myController.signal;

    // Not awaited: start() returns at once. The token lives only inside this closure.
    void (async () => {
      let token: string;
      try {
        const result = await pollForToken(flow.deviceCode, {
          intervalMs: flow.interval * 1000,
          expiresAt: flow.expiresAt,
          signal,
        });
        token = result.token;
      } catch (err) {
        finish({ ok: false, error: reasonOf(err) });
        return;
      }

      // Login first (REST, works without gh): stored beside the token so status needs no network call.
      let login: string | undefined;
      try {
        login = await fetchLogin(token);
      } catch {
        /* offline blip — leave undefined, detectGh below may still fill it */
      }

      // The app store is primary (sync and publishing read it). The gh login is best-effort, so terminals
      // and Claude Code sessions are signed in too. Only both failing is a failed connect.
      let stored = false;
      try {
        await storeToken(token, login);
        stored = true;
      } catch {
        /* keychain/disk failure — gh below may still save the flow */
      }
      let ghLoggedIn = false;
      try {
        await completeLogin(token);
        ghLoggedIn = true;
      } catch {
        /* gh missing or choked — fine when the app store took the token */
      }
      if (!stored && !ghLoggedIn) {
        finish({ ok: false, error: 'login-failed' });
        return;
      }

      // Fallback login source. A failure here must not downgrade the success.
      if (!login) {
        try {
          const status: GhStatus = await detectGh();
          if (status.login) login = status.login;
        } catch {
          /* leave login undefined */
        }
      }
      // Only when this flow really settles (not superseded or cancelled), so the app is never pulled forward twice.
      const stillCurrent = myId === activeFlowId;
      finish({ ok: true, login });
      if (stillCurrent) { try { onConnected(); } catch { /* a return hook must never break the connect */ } }
    })();

    return {
      userCode: flow.userCode,
      verificationUri: flow.verificationUri,
      expiresAt: flow.expiresAt,
    };
  }

  function cancel(): void {
    // The poll then rejects 'cancelled', which finishes the flow.
    controller?.abort();
  }

  return { start, cancel };
}

// ipc-handlers.ts registers the ONE orchestrator here so a remote browser's start/cancel drives the same
// flow as the desktop's; with two, cancel would miss.

let singleton: GithubConnect | null = null;

/** Register the process-wide orchestrator (called once from ipc-handlers). */
export function setGithubConnect(gc: GithubConnect): void {
  singleton = gc;
}

/** Read the process-wide orchestrator. */
export function getGithubConnect(): GithubConnect | null {
  return singleton;
}

/**
 * Delete the app's stored token, not a gh CLI login (not ours; the client may still borrow it).
 * Syncs at once so the panel shows any 'github-auth' failure without waiting for the poll.
 */
export async function disconnectGithub(): Promise<{ ok: true }> {
  getGithubClient()?.clearToken();
  try {
    // Dynamic import: service.ts imports github-client, and a static import
    // here would put this module in every sync test's import graph for no gain.
    const { isSyncSpacesEnabled, syncSpacesSyncNow } = await import('./sync-spaces/service');
    if (isSyncSpacesEnabled()) void syncSpacesSyncNow();
  } catch { /* sync service not started — nothing to surface */ }
  return { ok: true };
}

/** Map a thrown value to its typed reason string; an unknown one must not name a cause. */
function reasonOf(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (msg === 'expired' || msg === 'denied' || msg === 'cancelled' || msg === 'network' || msg === 'refused'
    || msg.startsWith('github-error:')) {
    return msg;
  }
  return 'unknown';
}
