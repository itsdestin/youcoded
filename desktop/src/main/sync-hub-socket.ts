// SyncHub client, on the shared reconnecting-ws engine. Owned by the sync-spaces service in the MAIN process:
// sync must work with no window open, so with no token it polls. Teardown fails pending lease requests, and
// hello.replay entries become ordinary signal events (a duplicate signal is free).
import {
  createReconnectingWs,
  type ReconnectingWebSocketLike,
  type ReconnectingWebSocketCtor,
} from './reconnecting-ws';

// Own domain, not workers.dev: see marketplace-api-client.ts.
const SYNC_HUB_URL = 'wss://api.youcoded.ai/sync/hub';

// Injectable for tests.
export type SyncHubWebSocketLike = ReconnectingWebSocketLike;
export type WebSocketCtor = ReconnectingWebSocketCtor;

// Current owner of a session lease; expiresAt is epoch ms.
export interface LeaseHolder { deviceId: string; device: string; expiresAt: number }

// Reply to request(). `holder` is null when the op cleared or failed.
export interface LeaseResult { ok: boolean; op: string; sessionId: string; holder: LeaseHolder | null }

// Replayed and live signals are both 'signal'. `at`/`deviceId` feed the per-device recency map; older workers omit
// those and `sync-map`. `lease-event` is an unsolicited push, not a request() reply.
export type SyncHubEvent =
  | { type: 'connected' }
  | { type: 'disconnected' }
  | { type: 'signal'; kind: string; spaceKey: string; at?: number; deviceId?: string }
  | { type: 'sync-map'; map: Record<string, number> }
  | { type: 'lease-event'; kind: 'released' | 'taken' | 'takeover-request'; sessionId: string; device?: string; from?: { deviceId: string; device: string }; transferNonce?: string; senderDeviceId?: string | null };

export interface SyncHubSocketOpts {
  getToken: () => string | null;
  deviceName: string;
  // Durable per-machine id (the device registry key). Absent on a machine without one: it adds no recency entry.
  deviceId?: string;
  onEvent: (e: SyncHubEvent) => void;
  WebSocketCtor?: WebSocketCtor; // injectable for tests
}

export interface SyncHubSocket {
  setDesired(want: boolean): void;
  sendSignal(kind: string, spaceKey: string): boolean;
  // Lease op. Resolves null on timeout, when not connected or on a drop: never blocks the caller.
  request(op: string, sessionId: string, deviceId: string, transferNonce?: string, expectedHolderId?: string): Promise<LeaseResult | null>;
  isConnected(): boolean;
  destroy(): void;
}

export function createSyncHubSocket(opts: SyncHubSocketOpts): SyncHubSocket {
  // device= keeps the room from echoing a signal back to its sender; deviceId= feeds its recency map.
  const url = `${SYNC_HUB_URL}?device=${encodeURIComponent(opts.deviceName)}`
    + (opts.deviceId ? `&deviceId=${encodeURIComponent(opts.deviceId)}` : '');

  // In-flight lease requests by reqId.
  let reqCounter = 0;
  const pending = new Map<string, { resolve: (r: LeaseResult | null) => void; timer: NodeJS.Timeout }>();

  // Called on every teardown so a request never hangs across a reconnect.
  function failAllPending() {
    for (const [, p] of pending) { clearTimeout(p.timer); p.resolve(null); }
    pending.clear();
  }

  const engine = createReconnectingWs({
    Ctor: opts.WebSocketCtor,
    getUrl: () => url,
    getToken: opts.getToken,
    noToken: 'poll',
    closeReason: 'sync disabled or sign-out',
    onConnected: () => opts.onEvent({ type: 'connected' }),
    onDisconnected: () => opts.onEvent({ type: 'disconnected' }),
    onTeardown: failAllPending,
    onMessage: (data) => {
      try {
        const msg = JSON.parse(String(data));
        if (msg && msg.type === 'hello') {
          // Recency map first, so a reconnecting device has every peer's last sync.
          if (msg.lastSyncByDevice && typeof msg.lastSyncByDevice === 'object') {
            opts.onEvent({ type: 'sync-map', map: msg.lastSyncByDevice as Record<string, number> });
          }
          if (Array.isArray(msg.replay)) {
            for (const entry of msg.replay) {
              // A malformed entry must not throw and strand the rest of the batch.
              if (entry && entry.kind && entry.spaceKey) {
                opts.onEvent({ type: 'signal', kind: entry.kind, spaceKey: entry.spaceKey, at: entry.at, deviceId: entry.deviceId });
              }
            }
          }
        } else if (msg && msg.type === 'signal' && msg.kind && msg.spaceKey) {
          // at/deviceId feed the recency map.
          opts.onEvent({ type: 'signal', kind: msg.kind, spaceKey: msg.spaceKey, at: msg.at, deviceId: msg.deviceId });
        } else if (msg && msg.type === 'lease-result' && typeof msg.reqId === 'string' && pending.has(msg.reqId)) {
          // An unknown reqId (stale or duplicate) is dropped.
          const p = pending.get(msg.reqId)!; pending.delete(msg.reqId); clearTimeout(p.timer);
          p.resolve({ ok: !!msg.ok, op: msg.op, sessionId: msg.sessionId, holder: msg.holder ?? null });
        } else if (msg && msg.type === 'lease-event' && msg.kind && msg.sessionId) {
          // Unsolicited server push.
          opts.onEvent({ type: 'lease-event', kind: msg.kind, sessionId: msg.sessionId, device: msg.device, from: msg.from,
            ...(typeof msg.transferNonce === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(msg.transferNonce) &&
              typeof msg.senderDeviceId === 'string' && msg.senderDeviceId.length <= 100
              ? { transferNonce: msg.transferNonce, senderDeviceId: msg.senderDeviceId } : {}),
          });
        }
        // Other frames (pong) are ignored.
      } catch { /* non-JSON frame: ignore */ }
    },
  });

  return {
    setDesired(want) { engine.setDesired(want); },
    // False when not open. No queueing: the 120s poll covers a miss.
    sendSignal(kind, spaceKey) {
      return engine.send(JSON.stringify({ type: 'signal', kind, spaceKey }));
    },
    request(op, sessionId, deviceId, transferNonce, expectedHolderId) {
      // A malformed conditional force must not fall back to an unguarded force.
      if (op === 'force-acquire-if-holder' && (transferNonce !== undefined ||
          typeof expectedHolderId !== 'string' || !/^[A-Za-z0-9._-]{1,100}$/.test(expectedHolderId) ||
          expectedHolderId === '.' || expectedHolderId === '..' || expectedHolderId === deviceId)) return Promise.resolve(null);
      if (expectedHolderId !== undefined && op !== 'force-acquire-if-holder') return Promise.resolve(null);
      // A malformed correlated transfer must not degrade into a legacy takeover.
      if (transferNonce !== undefined && (op !== 'takeover' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(transferNonce))) return Promise.resolve(null);
      if (!engine.isOpen()) return Promise.resolve(null); // never block
      const reqId = `r${++reqCounter}`;
      return new Promise<LeaseResult | null>((resolve) => {
        const timer = setTimeout(() => { pending.delete(reqId); resolve(null); }, 5_000);
        timer.unref?.(); // do not keep the process alive for this
        pending.set(reqId, { resolve, timer });
        if (!engine.send(JSON.stringify({ type: 'lease', op, sessionId, deviceId, reqId,
          ...(transferNonce === undefined ? {} : { transferNonce }),
          ...(expectedHolderId === undefined ? {} : { expectedHolderId }) }))) {
          pending.delete(reqId); clearTimeout(timer); resolve(null);
        }
      });
    },
    isConnected() { return engine.isOpen(); },
    destroy() { engine.destroy(); },
  };
}
