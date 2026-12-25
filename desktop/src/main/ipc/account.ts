// account.ts — the YouCoded account (sign-in, profile, export), one body for both doors.
//
// A phone may only read signed-in and user; the rest (`remoteAllowed:false`) open a browser or save
// dialog here or change who this computer is signed in as. Token, client and store come from
// registerMarketplaceApiHandlers via bindAccountDeps; until then the answer is "signed out".
import fs from 'fs';
import path from 'path';
import { app, dialog } from 'electron';
import { safeOpenExternal, openPathSafely } from '../safe-open';
import { IPC } from '../../shared/backend-contract';
import type { ApiResult } from '../../shared/account-types';
import type { MarketplaceAuthStore } from '../marketplace-auth-store';
import { MarketplaceApiError, type createMarketplaceApiClient } from '../../renderer/state/marketplace-api-client';
import { wrap, localFailureMessage, makeClearSessionOn401, clearSessionAfter401 } from '../handler-utils';
import { notifySignedOut } from '../social-handlers';
import { clearArcadeCache } from '../arcade-handlers';
import { reconcileInstalls, type InstalledSkillSource } from '../install-reconcile';
import { defineChannel, type MainChannelDef } from './channel-def';
import { returnToApp, hostOs } from '../headless/host-bridge';
import { startSigninListener, type SigninListener } from '../signin-loopback';
import { backendDeviceNoun } from '../device-noun';

type Client = ReturnType<typeof createMarketplaceApiClient>;
interface AccountDeps {
  store: MarketplaceAuthStore;
  client: Client;
  installedSkillSource: InstalledSkillSource | null;
  clearSessionOn401: <T>(r: ApiResult<T>) => ApiResult<T>;
}
let deps: AccountDeps | null = null;

/** Called once by registerMarketplaceApiHandlers with the objects it builds. */
export function bindAccountDeps(next: { store: MarketplaceAuthStore; client: Client; installedSkillSource: InstalledSkillSource | null }): void {
  deps = { ...next, clearSessionOn401: makeClearSessionOn401(next.store, 'marketplace') };
}

/** The signed-in API client, token store and skill source, for the marketplace write channels
 *  (main/ipc/marketplace.ts) that call the same Worker with the same token. */
export function getAccountDeps(): Pick<AccountDeps, 'store' | 'client' | 'installedSkillSource'> { return need(); }

function need(): AccountDeps {
  if (!deps) throw new Error('The account is not ready yet.');
  return deps;
}

// Worker may return avatar_url: null; the store type wants a string. display_name/handle are optional.
function toStoredUser(me: { id: string; login: string; avatar_url: string | null; display_name?: string; handle?: string | null }) {
  return { id: me.id, login: me.login, avatar_url: me.avatar_url ?? '', display_name: me.display_name, handle: me.handle ?? null };
}

// Sign-in listeners by device code. Only one sign-in at a time: starting another closes the old one.
const signinListeners = new Map<string, SigninListener>();
function closeAllSigninListeners(): void {
  for (const l of signinListeners.values()) l.close();
  signinListeners.clear();
}

export const accountChannels: MainChannelDef[] = [
  // Device-code sign-in: main opens the browser (the renderer cannot call shell.openExternal).
  defineChannel({
    name: IPC.ACCOUNT_START, kind: 'handle', remoteAllowed: false,
    handler: () => wrap(async () => {
      const { client } = need();
      closeAllSigninListeners();
      // returnToApp brings YouCoded back from the phone's browser; a no-op unless Android started this backend.
      const listener = await startSigninListener(undefined, returnToApp);
      let out;
      try {
        out = await client.authStart(listener.port);
      } catch (e) { listener.close(); throw e; }
      signinListeners.set(out.device_code, listener);
      // openExternal can fail on some Linux sandboxes (Flatpak). Non-fatal: the renderer shows the URL.
      await safeOpenExternal(out.auth_url).catch((err) =>
        console.warn('[marketplace] openExternal failed; user must open URL manually:', err));
      return out;
    }),
  }),
  defineChannel({
    name: IPC.ACCOUNT_POLL, kind: 'handle', remoteAllowed: false,
    handler: ({ deviceCode }) => wrap(async () => {
      const { client, store, installedSkillSource } = need();
      const listener = signinListeners.get(deviceCode);
      // The Worker hands over the session only to the holder of the secret its redirect sent our listener;
      // each secret received is tried once.
      let res: Awaited<ReturnType<typeof client.authPoll>> = { status: 'pending' };
      if (!listener) {
        res = await client.authPoll(deviceCode); // an older flow with no listener: nothing local to wait for
      } else {
        for (let secret = listener.take(); secret !== null; secret = listener.take()) {
          res = await client.authPoll(deviceCode, secret);
          if (res.status === 'complete') break;
        }
        // Listener shut down with no working secret: the browser never reached this computer, so error
        // rather than stay "pending" forever.
        if (res.status !== 'complete' && listener.isClosed()) {
          signinListeners.delete(deviceCode);

          throw new Error(`YouCoded didn't hear back from your web browser. Finish signing in on this ${backendDeviceNoun()}, then try again.`);
        }
      }
      if (res.status === 'complete') {
        listener?.close(); signinListeners.delete(deviceCode);
        // The Worker returns the profile alongside the token: store both so user() works at once
        // (the games lobby needs user.login as the player tag).
        if (res.user) store.setSession(res.token, toStoredUser(res.user));
        else store.setToken(res.token); // older Worker without `user`
        // Tell the Worker what this machine already has, so the install gate accepts votes on
        // plugins the user demonstrably has. Deliberately NOT awaited: sign-in must not wait.
        void reconcileInstalls(store, installedSkillSource);
      }
      return res;
    }),
  }),
  // No store yet reports signed-out rather than hanging.
  defineChannel({ name: IPC.ACCOUNT_SIGNED_IN, kind: 'handle', handler: () => !!deps?.store.getToken() }),
  defineChannel({
    name: IPC.ACCOUNT_USER, kind: 'handle',
    handler: async () => {
      if (!deps) return null;
      const { store, client } = deps;
      const cached = store.getUser();
      if (cached) return cached;
      // A stored token may have no profile: fetch it once. Any failure returns null, token untouched.
      const token = store.getToken();
      if (!token) return null;
      try {
        const stored = toStoredUser(await client.authMe());
        store.setSession(token, stored);
        return stored;
      } catch (e) {
        // 401 = the token is dead server-side: clear the local session so the UI flips to signed-out.
        if (e instanceof MarketplaceApiError && e.status === 401) clearSessionAfter401(store, 'account:user', e.message); // logs + raises the "signed out" notice
        return null;
      }
    },
  }),
  // Revalidate the cached profile so a change from another device arrives without sign-out.
  defineChannel({
    name: IPC.ACCOUNT_REFRESH, kind: 'handle', remoteAllowed: false,
    handler: async () => {
      const { store, client } = need();
      const token = store.getToken();
      if (!token) return null;
      try {
        const stored = toStoredUser(await client.authMe());
        store.setSession(token, stored);
        return stored;
      } catch (e) {
        // 401 = dead session. Any OTHER failure keeps the token and cached profile: a network
        // blip must not blank a signed-in UI.
        if (e instanceof MarketplaceApiError && e.status === 401) { clearSessionAfter401(store, 'account:refresh', e.message); return null; } // logs + notice
        return store.getUser();
      }
    },
  }),
  // Sign-out revokes server-side too, best-effort: if the Worker is unreachable the local clear still wins.
  defineChannel({
    name: IPC.ACCOUNT_SIGN_OUT, kind: 'handle', remoteAllowed: false,
    handler: async () => {
      const { store, client } = need();
      try { await client.logout(); } catch { /* offline sign-out is fine */ }
      store.signOut();
      notifySignedOut(); // drop the presence socket so we don't linger online
      clearArcadeCache(); // and forget the cached friends leaderboard
    },
  }),
  // Ends every device's sign-in. NOT best-effort: if the server is unreachable stay signed in and say so,
  // since a local clear would look like success.
  defineChannel({
    name: IPC.ACCOUNT_SIGN_OUT_ALL, kind: 'handle', remoteAllowed: false,
    handler: () => {
      const { store, client } = need();
      return wrap(async () => {
        await client.logoutAll();
        store.signOut();
        notifySignedOut();
        clearArcadeCache();
      });
    },
  }),
  defineChannel({
    name: IPC.ACCOUNT_UPDATE_PROFILE, kind: 'handle', remoteAllowed: false,
    handler: ({ displayName }) => {
      const { store, client, clearSessionOn401 } = need();
      return wrap(async () => {
        const out = await client.updateProfile(displayName);
        const user = store.getUser();
        // user-present implies token-present: setSession writes both, signOut clears both
        if (user) store.setSession(store.getToken()!, { ...user, display_name: out.display_name });
        return out;
      }).then(clearSessionOn401);
    },
  }),
  defineChannel({
    name: IPC.ACCOUNT_SET_HANDLE, kind: 'handle', remoteAllowed: false,
    handler: ({ handle }) => {
      const { store, client, clearSessionOn401 } = need();
      return wrap(async () => {
        const out = await client.setHandle(handle);
        const user = store.getUser();
        if (user) store.setSession(store.getToken()!, { ...user, handle: out.handle });
        return out;
      }).then(clearSessionOn401);
    },
  }),
  // Permanent hard-delete (the Worker cascades). Clear the local session too.
  defineChannel({
    name: IPC.ACCOUNT_DELETE, kind: 'handle', remoteAllowed: false,
    handler: () => {
      const { store, client, clearSessionOn401 } = need();
      return wrap(async () => {
        await client.deleteAccount();
        store.signOut();
        notifySignedOut();
        clearArcadeCache();
      }).then(clearSessionOn401);
    },
  }),
  // Export all account data. NOT an ApiResult: the renderer tells { path } / { canceled } / { ok:false } apart.
  defineChannel({
    name: IPC.ACCOUNT_EXPORT, kind: 'handle', desktopOnly: true,
    handler: async () => {
      const { store, client } = need();
      // One try/catch around EVERYTHING: the renderer is promised a union it handles without try/catch
      // (a disk-full write must not reject instead). status:0 = local/non-API failure.
      try {
        const data = await client.exportData();
        return await saveExport(data);
      } catch (e) {
        if (e instanceof MarketplaceApiError) {
          if (e.status === 401) clearSessionAfter401(store, 'account:export', e.message); // dead session: sign out, log, notify
          return { ok: false as const, status: e.status, error: e.message };
        }
        return { ok: false as const, status: 0, error: localFailureMessage(e) };
      }
    },
  }),
];

/** Save the export. The phone has no save dialog (it always answers "cancelled"), so there the file goes to
 *  temp and the phone opens it; empty `path` keeps the page from showing an internal folder. */
export async function saveExport(data: unknown): Promise<{ path: string } | { canceled: true } | { ok: false; status: number; error: string }> {
  const stamp = new Date().toISOString().slice(0, 10);
  const name = `youcoded-account-export-${stamp}.json`;
  const body = JSON.stringify(data, null, 2);
  // iOS only: Android's host has no 'openPath', so it keeps the save-dialog route.
  if (hostOs() === 'ios') {
    const file = path.join(app.getPath('temp'), name);
    await fs.promises.writeFile(file, body, 'utf8');
    const err = await openPathSafely(file);
    return err ? { ok: false as const, status: 0, error: err } : { path: '' };
  }
  const { canceled, filePath } = await dialog.showSaveDialog({
    title: 'Export account data',
    defaultPath: name,
    filters: [{ name: 'JSON', extensions: ['json'] }],
  });
  if (canceled || !filePath) return { canceled: true as const };
  await fs.promises.writeFile(filePath, body, 'utf8');
  return { path: filePath };
}
