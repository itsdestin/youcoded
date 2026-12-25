// Reconnecting WebSocket for presence-socket.ts and sync-hub-socket.ts: capped backoff, 30s ping, and a
// "supersede guard" so a replaced socket never drives state. Differences are injected as hooks.
import WebSocket from 'ws';

// The surface tests fake.
export interface ReconnectingWebSocketLike {
  on(event: string, listener: (...args: any[]) => void): unknown;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  /** Drop without the closing handshake, which a dead link never answers. */
  terminate?(): void;
  readyState: number;
}
export type ReconnectingWebSocketCtor = new (
  url: string,
  opts: { headers: Record<string, string>; handshakeTimeout?: number },
) => ReconnectingWebSocketLike;

const PING_INTERVAL_MS = 30_000;
// Our server answers every ping. This many in a row with nothing back at all means the link is gone.
const UNANSWERED_LIMIT = 2;
const BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000]; // capped exponential

export interface ReconnectingWsHooks {
  Ctor?: ReconnectingWebSocketCtor; // defaults to the real node `ws`; tests inject a fake
  getUrl: () => string;
  getToken: () => string | null;
  // With no token: 'wait' (a renderer re-invokes on sign-in) or 'poll' at the max backoff.
  noToken: 'wait' | 'poll';
  // ws close-frame reason sent on an INTENTIONAL teardown (setDesired(false)).
  closeReason: string;
  onMessage: (data: unknown) => void;             // per-socket frame parsing
  onConnected: () => void;                         // handshake completed
  // `intentional`: a caller-driven teardown.
  onDisconnected: (info: { code?: number; reason?: string; intentional?: boolean }) => void;
  onError?: (err: Error) => void;                  // presence surfaces; sync omits (engine still closes → retry)
  onReplay?: () => void;                           // setDesired(true) on an already-open socket (presence re-hydration)
  onTeardown?: () => void;                         // runs on every down/teardown/destroy (failAllPending / drop snapshot)
}

export interface ReconnectingWs {
  setDesired(want: boolean): void;
  send(data: string): boolean;   // true only when written on an OPEN socket
  isOpen(): boolean;             // socket exists AND finished its handshake
  /** Wanted on, no socket and no retry scheduled: a wedge. Safe to poll. */
  isStalled(): boolean;
  destroy(): void;
}

export function createReconnectingWs(hooks: ReconnectingWsHooks): ReconnectingWs {
  const Ctor: ReconnectingWebSocketCtor = hooks.Ctor ?? (WebSocket as unknown as ReconnectingWebSocketCtor);
  let desired = false;
  let ws: ReconnectingWebSocketLike | null = null;
  let attempts = 0;
  let pingTimer: NodeJS.Timeout | null = null;
  let retryTimer: NodeJS.Timeout | null = null;

  function clearTimers() {
    if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
  }

  // isStalled() needs `retryTimer` cleared once it fires.
  function fireRetry() {
    retryTimer = null;
    connect();
  }

  function connect() {
    if (!desired || ws) return;
    const token = hooks.getToken();
    if (!token) {
      // Clear then reschedule, so there is never a second poll timer.
      if (hooks.noToken === 'poll') {
        if (retryTimer) clearTimeout(retryTimer);
        retryTimer = setTimeout(fireRetry, BACKOFF_MS[BACKOFF_MS.length - 1]);
      }
      return;
    }
    const sock = new Ctor(hooks.getUrl(), { headers: { Authorization: `Bearer ${token}` }, handshakeTimeout: PING_INTERVAL_MS });
    ws = sock;
    // WHY counted in pings, not clock time: a sleep or a stalled process must not read as a dead link.
    let unanswered = 0;
    sock.on('open', () => {
      if (ws !== sock) return; // superseded before handshake completed — don't start a ping timer on a dead socket
      attempts = 0;
      hooks.onConnected();
      // Also keeps intermediaries from idling us out. WHY the count: after a Wi-Fi change the socket can stay "open"
      // for many minutes with nothing arriving.
      pingTimer = setInterval(() => {
        try {
          if (unanswered >= UNANSWERED_LIMIT) { if (sock.terminate) sock.terminate(); else sock.close(); return; }
          unanswered += 1;
          sock.send(JSON.stringify({ type: 'ping' }));
        } catch { /* mid-close */ }
      }, PING_INTERVAL_MS);
    });
    // Guard frames too: a replaced socket's late frame would be read as the new one's.
    sock.on('message', (data) => { if (ws !== sock) return; unanswered = 0; hooks.onMessage(data); });
    sock.on('close', (code, reason) => {
      if (ws !== sock) return; // superseded socket — its lifecycle no longer drives state
      handleDown({ code, reason: reason === undefined ? undefined : String(reason) });
    });
    sock.on('error', (err: Error) => {
      hooks.onError?.(err);
      try { sock.close(); } catch { /* already closing */ } // 'close' fires next and schedules the retry
    });
  }

  function handleDown(info: { code?: number; reason?: string }) {
    clearTimers();
    hooks.onTeardown?.(); // socket died — resolve any in-flight work before the reconnect (sync); drop stale snapshot (presence)
    ws = null;
    hooks.onDisconnected(info);
    if (desired) {
      // A rejected-token loop ends when the consumer drops `desired` on sign-out.
      const delay = BACKOFF_MS[Math.min(attempts, BACKOFF_MS.length - 1)];
      attempts += 1;
      retryTimer = setTimeout(fireRetry, delay);
    }
  }

  return {
    setDesired(want) {
      // want-on with no socket (token just appeared, retry pending) must fall through to connect().
      if (want === desired && (!want || ws !== null)) {
        // Lets presence re-hydrate a reloaded renderer; while connecting, `open` will do it.
        if (want && ws !== null && ws.readyState === WebSocket.OPEN) hooks.onReplay?.();
        return;
      }
      desired = want;
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
      if (want) { connect(); return; }
      hooks.onTeardown?.(); // intentional teardown — clear in-flight work before closing
      const s = ws;
      ws = null;
      clearTimers();
      if (s) {
        try { s.close(1000, hooks.closeReason); } catch { /* already closed */ }
        // Emit now: the guard ignores the later close event, which is what prevents a reconnect.
        hooks.onDisconnected({ code: 1000, intentional: true });
      }
    },
    send(data) {
      if (ws === null || ws.readyState !== WebSocket.OPEN) return false;
      try { ws.send(data); return true; } catch { return false; }
    },
    isOpen() { return ws !== null && ws.readyState === WebSocket.OPEN; },
    isStalled() { return desired && ws === null && retryTimer === null; },
    destroy() {
      desired = false;
      clearTimers();
      hooks.onTeardown?.();
      try { ws?.close(); } catch { /* noop */ }
      ws = null;
    },
  };
}
