// Main owns the account token and presence socket; the renderer sees only relayed events. Reconnect
// mechanics are reconnecting-ws; with no token it waits for usePresence to reconnect after sign-in.
import {
  createReconnectingWs,
  type ReconnectingWebSocketLike,
  type ReconnectingWebSocketCtor,
} from './reconnecting-ws';

// WHY own domain, not workers.dev: see renderer/state/marketplace-api-client.ts.
const PRESENCE_URL = 'wss://api.youcoded.ai/social/presence';

// HIDDEN MODE (incognito): a `?hidden=1` socket is invisible to friends but still receives presence.
// An older server ignores the flag and would announce the user, hence two client guards:
//  1. Before connecting hidden, social-handlers asks CAPABILITIES_URL; no `hidden: true`, no connect.
//  2. On the socket, the very first frame must be {type:'hello', hidden:true}; anything else means
//     the server did not honour it — disconnect at once and report 'hidden-unsupported'.
// While hidden, no status change or challenge is sent either.
const PRESENCE_CAPABILITIES_URL = 'https://api.youcoded.ai/social/presence/capabilities';
const HIDDEN_BLOCKED = new Set(['status', 'challenge', 'challenge-response']);

/** Only 'yes' opens a hidden connection. 'no' = the server cannot (404 or no `{hidden: true}`);
 *  'unknown' = could not check (network, timeout, 5xx/429) and is retried, not treated as 'no'. */
export type HiddenSupport = 'yes' | 'no' | 'unknown';

/** Does the presence server support hidden mode? Never throws. */
export async function probeHiddenPresence(fetchImpl: typeof fetch = fetch, timeoutMs = 5000): Promise<HiddenSupport> {
  try {
    const res = await fetchImpl(PRESENCE_CAPABILITIES_URL, { signal: AbortSignal.timeout(timeoutMs) });
    if (res.status === 404) return 'no';
    if (!res.ok) return 'unknown';
    const body = (await res.json()) as { hidden?: unknown };
    return body?.hidden === true ? 'yes' : 'no';
  } catch {
    return 'unknown';
  }
}

// Exported so tests can substitute a fake socket.
export type PresenceWebSocketLike = ReconnectingWebSocketLike;
export type WebSocketCtor = ReconnectingWebSocketCtor;

export interface PresenceSocket {
  setDesired(want: boolean): void;
  /** Mode for the next connection. Switching closes the socket and opens nothing; the caller calls
   *  setDesired(true) once allowed (for hidden, after the capability check says yes). */
  setHidden(hidden: boolean): void;
  /** True while a hidden socket is open and its server has confirmed hidden mode (the hello). */
  isHiddenConfirmed(): boolean;
  // Sleep gate, separate from setDesired: the renderer's intent must survive sleep/wake.
  setSuspended(asleep: boolean): void;
  // Idle gate: presence means a person is around, so a kept-awake machine must not stay "Online".
  setIdle(idle: boolean): void;
  /** True only when the frame was written to an open socket — false when dropped (not connected, or
   *  a frame a hidden device must never send). */
  send(message: Record<string, unknown>): boolean;
  isConnected(): boolean;
  /** Reconnects only if wedged (wanted, no socket, no retry), e.g. a token appeared while waiting; never
   *  defeats backoff. True when it started one. */
  repairIfStalled(): boolean;
  destroy(): void;
}

/** Is a machine marked asleep really awake with a person at it? (A missed 'resume' must not stick.)
 *  ONLY clicks/keys/taps/scrolls on our windows count: idle clocks can reset across sleep and show a closed
 *  laptop Online. `idleSeconds`/`sinceLastTickMs` exist so a test proves they are ignored. */
export function wakeEvidence(input: {
  now: number;
  suspendedAt: number;
  /** When a deliberate input last reached one of our windows, or null. */
  lastAppInputAt: number | null;
  idleSeconds?: number;
  sinceLastTickMs?: number | null;
  graceMs?: number;
}): 'app-input' | null {
  const grace = input.graceMs ?? SUSPEND_GRACE_MS;
  if (input.lastAppInputAt === null) return null;
  return input.lastAppInputAt - input.suspendedAt >= grace ? 'app-input' : null;
}

/** Input types that need a person: presses, clicks, taps, wheels. */
export const HUMAN_INPUT_TYPES: ReadonlySet<string> = new Set([
  'mouseDown', 'mouseUp', 'mouseWheel', 'contextMenu', 'rawKeyDown', 'keyDown', 'keyUp', 'char',
  'touchStart', 'touchEnd', 'pointerDown', 'pointerUp', 'gestureTap', 'gestureTapDown', 'gestureScrollBegin',
]);

export const SUSPEND_GRACE_MS = 60_000;

export function createPresenceSocket(opts: {
  getToken: () => string | null;
  onEvent: (ev: Record<string, unknown>) => void; // relayed as social:presence-event
  WebSocketCtor?: WebSocketCtor;
}): PresenceSocket {
  // Last full snapshot, replayed to a reloaded renderer, which would otherwise stay "Connecting…".
  let lastPresence: Record<string, unknown> | null = null;
  // Hidden mode, and whether THIS connection's server has confirmed it (see HIDDEN MODE above).
  let hidden = false;
  let helloSeen = false;

  const engine = createReconnectingWs({
    Ctor: opts.WebSocketCtor,
    getUrl: () => (hidden ? `${PRESENCE_URL}?hidden=1` : PRESENCE_URL),
    getToken: opts.getToken,
    noToken: 'wait',
    closeReason: 'incognito or sign-out',
    onMessage: (data) => {
      try {
        const ev = JSON.parse(String(data));
        if (hidden && !helloSeen) {
          // Guard 2: the first frame decides. Confirmed → only now tell the renderer it is
          // connected. Anything else → this server counted us VISIBLE: leave at once, relay
          // nothing from it, and say why.
          if (ev && ev.type === 'hello' && ev.hidden === true) {
            helloSeen = true;
            opts.onEvent({ type: 'connected' });
          } else {
            rendererDesired = false;
            applyDesire();
            opts.onEvent({ type: 'hidden-unsupported' });
          }
          return;
        }
        if (ev && ev.type === 'presence') {
          lastPresence = ev;
        } else if (lastPresence) {
          // Fold deltas into the snapshot (as game-reducer does), or a reload resurrects friends who left.
          const users = Array.isArray(lastPresence.users) ? (lastPresence.users as Array<{ id: string }>) : [];
          if (ev?.type === 'user-joined' && ev.user) {
            lastPresence = { ...lastPresence, users: [...users.filter((u) => u.id !== ev.user.id), ev.user] };
          } else if (ev?.type === 'user-left') {
            lastPresence = { ...lastPresence, users: users.filter((u) => u.id !== ev.id) };
          } else if (ev?.type === 'user-status') {
            lastPresence = { ...lastPresence, users: users.map((u) => (u.id === ev.id ? { ...u, status: ev.status } : u)) };
          }
        }
        opts.onEvent(ev);
      } catch { /* non-JSON frame: ignore */ }
    },
    // A hidden socket is not "connected" until the server confirms it (onMessage above).
    onConnected: () => { helloSeen = false; if (!hidden) opts.onEvent({ type: 'connected' }); },
    onDisconnected: (info) => {
      // reason:'local' marks an INTENTIONAL disconnect — Task 7 uses it to
      // suppress "reconnecting" UI. A dropped/failed socket forwards the ws
      // close code/reason instead.
      if (info.intentional) opts.onEvent({ type: 'disconnected', code: 1000, reason: 'local' });
      else opts.onEvent({ type: 'disconnected', code: info.code, reason: info.reason });
    },
    // The 'error' handler surfaces an error event; the engine then closes the
    // socket so its 'close' schedules the retry.
    onError: (err) => opts.onEvent({ type: 'error', message: err.message }),
    onReplay: () => {
      if (hidden && !helloSeen) return; // not confirmed yet — the hello will announce it
      opts.onEvent({ type: 'connected' });
      if (lastPresence) opts.onEvent(lastPresence);
    },
    // The cached snapshot belongs to the socket that just went down — never
    // replay it stale onto the next connection.
    onTeardown: () => { lastPresence = null; },
  });

  // Desired = renderer's wish AND awake. On suspend close now, while the network is up, so friends see it
  // at once; macOS dark wakes fire no 'resume', so a closed lid cannot blip online.
  let rendererDesired = false;
  let suspended = false;
  let idle = false;
  const applyDesire = () => engine.setDesired(rendererDesired && !suspended && !idle);

  return {
    setDesired(want) { rendererDesired = want; applyDesire(); },
    setHidden(next) {
      if (hidden === next) return;
      // Drop the current socket (mode is in the URL) and do NOT reconnect: that could open `?hidden=1`
      // before the server's capability check. setDesired(true) re-asserts it.
      rendererDesired = false;
      engine.setDesired(false);
      hidden = next;
      helloSeen = false;
    },
    isHiddenConfirmed() { return hidden && helloSeen && engine.isOpen(); },
    setSuspended(asleep) {
      if (suspended === asleep) return;
      suspended = asleep;
      applyDesire();
    },
    // Independent of suspend: a lid bumped open stays idle until real input.
    setIdle(nowIdle) {
      if (idle === nowIdle) return;
      idle = nowIdle;
      applyDesire();
    },
    send(message) {
      // While hidden, send nothing a friend could notice (the server refuses these too).
      if (hidden && HIDDEN_BLOCKED.has(String(message.type))) return false;
      return engine.send(JSON.stringify(message));
    },
    // Only after the handshake, so a send can report failure honestly.
    isConnected() { return engine.isOpen() && (!hidden || helloSeen); },
    repairIfStalled() {
      if (!engine.isStalled()) return false;
      // On a desired-but-socketless engine this is the connect path.
      engine.setDesired(true);
      // Still stalled means no token yet: report no action.
      return !engine.isStalled();
    },
    destroy() { engine.destroy(); },
  };
}
