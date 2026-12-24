// wall-types.ts — the request/answer rows of the wall:* channels and the bridge a window calls them through
// (pages sharing task 18, design section 4).
//
// WHY a file of its own: backend-contract.ts is near its size limit, and the wall's rows belong together.
// `ChannelTypes` extends WallChannelTypes so a row is still found by name.

/** What kind of untrusted document is being framed. Each kind has its own row of rules in main (main/wall/wall-policy.ts):
 *  the renderer names the kind, it never supplies a policy. */
export type WallKind = 'page' | 'html-preview';

export type WallOpenAnswer =
  /** `port` is set only by the http transports (a phone's browser, the Android app): `url` is then just the path, and the screen adds the host it reached the app at. */
  | { ok: true; token: string; url: string; port?: number }
  | { ok: false; code: 'WALL_UNAVAILABLE' | 'TOO_BIG' | 'TOO_MANY' | 'NO_CALLER' | 'BAD_REQUEST'; message: string };

/** `window.claude.wall`. Present on every host (the parity test needs the same shape); a host that cannot serve a wall
 *  answers WALL_UNAVAILABLE and says so in capabilities (`wall: false`), so a screen never asks it. */
export interface WallBridge {
  open: (kind: WallKind, document: string) => Promise<WallOpenAnswer>;
  close: (token: string) => Promise<{ ok: true }>;
}

export interface WallChannelTypes {
  'wall:open': { request: { kind: WallKind; document: string }; response: WallOpenAnswer };
  'wall:close': { request: { token: string }; response: { ok: true } };
}
