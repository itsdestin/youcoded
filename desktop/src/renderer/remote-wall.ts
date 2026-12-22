// remote-wall.ts — how a phone's browser, and the Android app on its own backend, reach the walled-off address
// (pages sharing task 20, design 4.2). Its own module so remote-shim.ts stays inside its line budget.
//
// WHAT: the host answers `wall:open` with a path (`/w/<token>`) and the port of its second listener. The frame's address is
// that path on the SAME host name the app page itself came from, at the wall's port. A different port is a different origin,
// which is the whole point (spike S3).
//
// WHEN the wall is usable here: only where this screen can name the host the wall lives on and the page's own policy can
// frame it:
//  - a browser tab served by the computer over plain http (the computer sends the policy as a header naming the wall);
//  - the Android app on its own backend (the bundled page's policy names the phone's loopback, any port).
// NOT the Android app paired to a computer: its page is the bundled copy, whose policy cannot name the computer's wall, and
// its frame would be refused. There the host's `wall: true` is turned off here, so screens keep the in-page frame, never a
// half-working wall.
import type { Capabilities } from '../shared/capabilities';
import type { WallOpenAnswer, WallKind } from '../shared/wall-types';

export interface WallHostEnv {
  /** The Android app on its own backend (not paired to a computer). */
  androidLocal: boolean;
  /** The Android app at all (paired or not). */
  androidApp: boolean;
  protocol: string;
  hostname: string;
}

/** The address the wall listener is reached at, without a port; null where the wall cannot be used from this screen. */
export function wallHostBase(env: WallHostEnv): string | null {
  if (env.androidLocal) return 'http://127.0.0.1';
  if (env.androidApp) return null;
  // An https page cannot frame the computer's plain-http wall (and the computer serves plain http only).
  if (env.protocol !== 'http:' || !env.hostname) return null;
  return `http://${env.hostname}`;
}

/** The host's capabilities with `wall` kept only where this screen can use it. */
export function withWallForThisScreen(caps: Capabilities, env: WallHostEnv): Capabilities {
  return caps.wall && wallHostBase(env) === null ? { ...caps, wall: false } : caps;
}

/** WHY (review 3, finding 9): the handshake's `wall` flag is the answer at the moment of sign-in; the wall listener may bind a moment later.
 *  The host announces `wall:state`, and this updates what screens read (they read `capabilities.wall` on every call, never cached). */
export function applyWallState(bridge: { capabilities?: Capabilities } | undefined, wall: unknown, env: WallHostEnv): void {
  if (!bridge?.capabilities || typeof wall !== 'boolean') return;
  bridge.capabilities = withWallForThisScreen({ ...bridge.capabilities, wall }, env);
}

const UNAVAILABLE: WallOpenAnswer = { ok: false, code: 'WALL_UNAVAILABLE', message: "This page can't be opened safely on this device right now." };

/** `window.claude.wall` for a remote screen: asks the host, then turns its path-and-port answer into a full address. */
export function makeRemoteWallBridge(invoke: (type: string, payload?: unknown) => Promise<any>, env: () => WallHostEnv) {
  return {
    open: async (kind: WallKind, document: string): Promise<WallOpenAnswer> => {
      const base = wallHostBase(env());
      if (!base) return UNAVAILABLE;
      const r = await invoke('wall:open', { kind, document }) as WallOpenAnswer;
      if (!r || r.ok !== true) return r ?? UNAVAILABLE;
      // WHY the checks: the answer came over the socket, but the address it makes is framed, so only the exact shape is accepted.
      if (!Number.isInteger(r.port) || r.port! < 1 || r.port! > 65535 || !/^\/w\/[0-9a-f]{32}$/.test(r.url)) return UNAVAILABLE;
      return { ok: true, token: r.token, url: `${base}:${r.port}${r.url}` };
    },
    close: (token: string) => invoke('wall:close', { token }),
  };
}
