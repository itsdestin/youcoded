// Social operations (friends, requests, blocks, presence). In main so the bearer token never crosses the
// contextBridge.

import { app, webContents, powerMonitor, type WebContents } from "electron";
import type { MarketplaceAuthStore } from "./marketplace-auth-store";
import { createMarketplaceApiClient, MARKETPLACE_API_HOST } from "../renderer/state/marketplace-api-client";
import type {
  ApiResult,
} from "./marketplace-api-handlers";
import type {
  SocialUserCard, FriendRow, RequestsPayload, BlockRow,
} from "../renderer/state/marketplace-api-client";
// Shared so account:* and social:* have one ApiResult contract.
import { wrap, makeClearSessionOn401, setSessionLostListener } from "./handler-utils";
import { createPresenceSocket, probeHiddenPresence, wakeEvidence, HUMAN_INPUT_TYPES, type PresenceSocket } from "./presence-socket";
import { log } from "./logger";
import type { WindowRegistry } from "./window-registry";
import type { RemoteServer } from "./remote-server";

// Module scope so sign-out and quit can reach the latest socket.
let presenceSocket: PresenceSocket | null = null;

// Named refs so a hot reload swaps listeners; a stale one could revive a destroyed socket.
let onSuspend: (() => void) | null = null;
let onResume: (() => void) | null = null;
// Cleared by any wake signal.
let suspendedAt: number | null = null;
// Events only a person can cause.
const WAKE_EVENTS = ["unlock-screen", "user-did-become-active"] as const;
// Last deliberate input to any window (see wakeEvidence).
let lastAppInputAt: number | null = null;
const inputWatched = new WeakSet<WebContents>();
let watchingNewWebContents = false;
/** Hears deliberate input to any window, frames included (is anybody at the computer?). */
let appInputListener: ((webContentsId: number) => void) | null = null;
export function setAppInputListener(l: typeof appInputListener): void { appInputListener = l; }
function watchAppInput(wc: WebContents): void {
  if (inputWatched.has(wc)) return;
  inputWatched.add(wc);
  wc.on("input-event", (_e, input) => {
    if (!HUMAN_INPUT_TYPES.has(input.type)) return;
    lastAppInputAt = Date.now();
    appInputListener?.(wc.id);
  });
}
let idlePoller: NodeJS.Timeout | null = null;

// Every connect, disconnect and sign-out bumps this, so a capability check that returns late does nothing.
let presenceIntentGen = 0;
// startSocial builds a socket that starts "off", so the renderer's last wish is kept and re-applied.
let presenceWish: { want: boolean; hidden: boolean } = { want: false, hidden: false };
let hiddenRetry: NodeJS.Timeout | null = null;
/** Seconds between capability re-checks after "couldn't check"; the last one repeats. */
const HIDDEN_RETRY_MS = [5_000, 15_000, 30_000, 60_000];
function cancelPresenceIntent(): void {
  presenceIntentGen++;
  if (hiddenRetry) clearTimeout(hiddenRetry);
  hiddenRetry = null;
}

// Online must mean a person is around: a keep-awake machine would ping for days. Matches the server's staleness
// threshold.
const IDLE_DISCONNECT_MS = 10 * 60 * 1000;
// Bounds the reconnect delay when the user returns.
const IDLE_POLL_MS = 15_000;

export function startSocial(
  store: MarketplaceAuthStore,
  // Optional for tests. Pushes do not reach remote browsers unless broadcast explicitly.
  windowRegistry?: WindowRegistry,
  remoteServer?: RemoteServer,
): void {
  const broadcastPresenceEvent = (ev: Record<string, unknown>) => {
    if (windowRegistry) {
      for (const wid of windowRegistry.getWindowIds()) {
        const wc = webContents.fromId(wid);
        if (wc && !wc.isDestroyed()) wc.send("social:presence-event", ev);
      }
    } else {
      // No registry (minimal boot): fall back to every live webContents.
      for (const wc of webContents.getAllWebContents()) {
        if (!wc.isDestroyed()) wc.send("social:presence-event", ev);
      }
    }
    remoteServer?.broadcast({ type: "social:presence-event", payload: ev });
  };

  // The server rejected the session: sent as a presence event, so no new channel is needed.
  setSessionLostListener(() => broadcastPresenceEvent({ type: "session-lost" }));

  const priorWish = presenceWish; // read before the old socket goes: what the renderer last asked for
  presenceSocket?.destroy(); // hot-reload: tear down the prior socket first
  const presence = createPresenceSocket({
    getToken: () => store.getToken(),
    onEvent: broadcastPresenceEvent,
  });
  presenceSocket = presence;

  // Sleep gate (presence-socket.ts): close at suspend, while the close frame can still get out.
  if (onSuspend) powerMonitor.removeListener("suspend", onSuspend);
  if (onResume) {
    powerMonitor.removeListener("resume", onResume);
    for (const ev of WAKE_EVENTS) powerMonitor.removeListener(ev as any, onResume);
  }
  suspendedAt = null;
  onSuspend = () => {
    suspendedAt = Date.now();
    log("INFO", "Presence", "gate: suspend");
    presence.setSuspended(true);
  };
  // 'resume' can be missed, so other wake events and the poller also clear the latch.
  onResume = () => {
    if (suspendedAt !== null) log("INFO", "Presence", "gate: resume");
    suspendedAt = null;
    presence.setSuspended(false);
  };
  powerMonitor.on("suspend", onSuspend);
  powerMonitor.on("resume", onResume);
  for (const ev of WAKE_EVENTS) powerMonitor.on(ev as any, onResume);

  // Idle gate: local input or remote-client activity keeps presence alive. It follows the renderer's intent, not
  // the socket's state: it takes the socket down when idle and must still notice the return.
  stopIdlePoller(); // hot-reload: never stack a second poller
  for (const wc of webContents.getAllWebContents()) watchAppInput(wc);
  if (!watchingNewWebContents) {
    watchingNewWebContents = true;
    app.on("web-contents-created", (_e, wc) => watchAppInput(wc));
  }
  const pollIdle = () => {
    const now = Date.now();
    const localIdleMs = powerMonitor.getSystemIdleTime() * 1000;
    // Only deliberate input to our windows clears the latch (see wakeEvidence).
    if (suspendedAt !== null) {
      const why = wakeEvidence({ now, suspendedAt, lastAppInputAt });
      if (why) {
        log("INFO", "Presence", "gate: wake-evidence", { why });
        suspendedAt = null;
        presence.setSuspended(false);
      }
    }
    const lastRemote = remoteServer?.getLastClientActivityMs() ?? 0;
    const remoteIdleMs = lastRemote === 0 ? Number.POSITIVE_INFINITY : now - lastRemote;
    presence.setIdle(localIdleMs >= IDLE_DISCONNECT_MS && remoteIdleMs >= IDLE_DISCONNECT_MS);
    // Repairs only a wedged socket, so backoff is not defeated.
    if (presence.repairIfStalled()) log("INFO", "Presence", "gate: stall-repair");
  };
  const startIdlePoller = () => {
    stopIdlePoller();
    // Poll once now: only this clears `idle`, which would mask the connect for 15 s.
    pollIdle();
    idlePoller = setInterval(pollIdle, IDLE_POLL_MS);
  };

  // getToken() is read per request, so sign-out applies at once.
  const client = createMarketplaceApiClient({
    host: MARKETPLACE_API_HOST,
    getToken: () => store.getToken(),
  });

  const clearSessionOn401 = makeClearSessionOn401(store, "social");

  // ApiResult<T> because structuredClone drops an error's .status, which the friends UI needs. The social:*
  // channels (main/ipc/social.ts) reach these through getSocialOps().
  // Hidden-mode check: true only for a still-current 'yes'. 'no' is final; 'unknown' retries with backoff.
  const checkHidden = async (gen: number, attempt: number): Promise<boolean> => {
    const answer = await probeHiddenPresence();
    if (gen !== presenceIntentGen) return false; // superseded by a newer connect, a disconnect or sign-out
    if (answer === "yes") return true;
    presence.setDesired(false);
    if (answer === "no") {
      broadcastPresenceEvent({ type: "hidden-unsupported" });
      return false;
    }
    broadcastPresenceEvent({ type: "hidden-check-failed" });
    const delay = HIDDEN_RETRY_MS[Math.min(attempt, HIDDEN_RETRY_MS.length - 1)];
    hiddenRetry = setTimeout(() => {
      hiddenRetry = null;
      void checkHidden(gen, attempt + 1).then((ok) => {
        if (!ok || gen !== presenceIntentGen) return;
        presence.setDesired(true);
        startIdlePoller();
      });
    }, delay);
    return false;
  };

  socialOps = {
    lookupHandle: (handle) => wrap(() => client.lookupHandle(handle)).then(clearSessionOn401),
    sendRequest: (handle) => wrap(() => client.sendRequest(handle)).then(clearSessionOn401),
    listRequests: () => wrap(() => client.listRequests()).then(clearSessionOn401),
    acceptRequest: (id) => wrap(() => client.acceptRequest(id)).then(clearSessionOn401),
    declineRequest: (id) => wrap(() => client.declineRequest(id)).then(clearSessionOn401),
    cancelRequest: (id) => wrap(() => client.cancelRequest(id)).then(clearSessionOn401),
    listFriends: () => wrap(() => client.listFriends()).then(clearSessionOn401),
    unfriend: (userId) => wrap(() => client.unfriend(userId)).then(clearSessionOn401),
    block: (userId) => wrap(() => client.block(userId)).then(clearSessionOn401),
    unblock: (userId) => wrap(() => client.unblock(userId)).then(clearSessionOn401),
    listBlocks: () => wrap(() => client.listBlocks()).then(clearSessionOn401),

    // ── Presence socket ── (answers arrive as social:presence-event)
    // `hidden` is incognito (presence-socket.ts). ORDER IS THE PRIVACY GUARANTEE: setHidden opens nothing;
    // setDesired(true) runs only after the server says yes. Never fall back to visible.
    presenceConnect: async (opts) => {
      const hidden = opts?.hidden === true;
      presenceWish = { want: true, hidden };
      cancelPresenceIntent();
      const gen = presenceIntentGen;
      presence.setHidden(hidden);
      if (hidden && !presence.isHiddenConfirmed()) {
        const allowed = await checkHidden(gen, 0);
        if (!allowed) return { ok: true };
      }
      presence.setDesired(true);
      startIdlePoller();
      return { ok: true };
    },
    presenceDisconnect: () => {
      presenceWish = { ...presenceWish, want: false };
      cancelPresenceIntent(); // an in-flight check must not connect afterwards
      presence.setDesired(false);
      stopIdlePoller();
      return { ok: true };
    },
    // Honest receipt: a dropped frame reports failure (status 0 = local).
    presenceSend: (message) => {
      if (!presence.isConnected()) return { ok: false, status: 0, message: "not connected" };
      // The socket drops frames a hidden device must never send.
      if (!presence.send(message)) return { ok: false, status: 0, message: "not sent" };
      return { ok: true };
    },
  };
  // Re-apply the wish to the new socket, hidden check included.
  if (priorWish.want) void socialOps.presenceConnect({ hidden: priorWish.hidden });
}

/** The social operations, for the social:* table entries (main/ipc/social.ts); null before main registers them (a minimal boot). */
export interface SocialOps {
  lookupHandle(handle: string): Promise<ApiResult<SocialUserCard>>;
  sendRequest(handle: string): Promise<ApiResult<{ status: "pending" | "friends" }>>;
  listRequests(): Promise<ApiResult<RequestsPayload>>;
  acceptRequest(id: string): Promise<ApiResult<void>>;
  declineRequest(id: string): Promise<ApiResult<void>>;
  cancelRequest(id: string): Promise<ApiResult<void>>;
  listFriends(): Promise<ApiResult<FriendRow[]>>;
  unfriend(userId: string): Promise<ApiResult<void>>;
  block(userId: string): Promise<ApiResult<void>>;
  unblock(userId: string): Promise<ApiResult<void>>;
  listBlocks(): Promise<ApiResult<BlockRow[]>>;
  presenceConnect(opts?: { hidden?: boolean }): Promise<{ ok: true }>;
  presenceDisconnect(): { ok: true };
  presenceSend(message: Record<string, unknown>): { ok: true } | { ok: false; status: number; message: string };
}
let socialOps: SocialOps | null = null;
export function getSocialOps(): SocialOps | null { return socialOps; }

// Sign-out and account deletion drop presence at once.
export function notifySignedOut(): void {
  presenceWish = { ...presenceWish, want: false };
  cancelPresenceIntent();
  presenceSocket?.setDesired(false);
  stopIdlePoller();
}

export function destroySocialHandlers(): void {
  presenceWish = { want: false, hidden: false };
  cancelPresenceIntent();
  presenceSocket?.destroy();
  presenceSocket = null;
  stopIdlePoller();
}

function stopIdlePoller(): void {
  if (idlePoller) clearInterval(idlePoller);
  idlePoller = null;
}
