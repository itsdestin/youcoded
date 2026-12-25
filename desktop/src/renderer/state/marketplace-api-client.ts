// Typed fetch wrapper for the YouCoded marketplace Cloudflare Worker backend.
// Lives in renderer/ because the same React bundle runs on both desktop and Android —
// fetch calls go directly to the Worker (CORS allowlist covers both platforms).
// No IPC needed for read endpoints; write endpoints gate on token which callers supply via getToken().

// Our own domain, so Cloudflare's cache and rate limiter apply.
export const MARKETPLACE_API_HOST = "https://api.youcoded.ai";

export class MarketplaceApiError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

export interface AuthStartResponse {
  device_code: string;
  user_code: string;
  auth_url: string;
  expires_in: number;
}

// Signed-in user's profile as returned by GET /auth/me.
interface AuthMeResponse {
  id: string;
  login: string;              // GitHub login (player-tag continuity)
  display_name: string;       // account-native display name
  avatar_url: string | null;
  handle: string | null;      // unique @handle, null until the user claims one
}

// `user` is absent from an older Worker.
export type AuthPollResponse =
  | { status: "pending" }
  | { status: "complete"; token: string; user?: AuthMeResponse };

export interface StatsResponse {
  generated_at: number;
  // thumbs are absent from an older Worker: show nothing, not "0%".
  plugins: Record<string, { installs: number; review_count: number; rating: number; thumbs_up?: number; thumbs_down?: number }>;
  // installs is absent from an older Worker: show no count, not "0".
  themes: Record<string, { likes: number; installs?: number }>;
}

// One comment on a plugin (GET /comments/:plugin_id). No Worker route yet: the workbench answers it.
export interface CommentEntry {
  id: string;
  user_id: string;
  user_login: string;
  user_avatar_url: string;
  text: string;
  /** Unix timestamp in seconds */
  created_at: number;
}

// ── Social graph: snake_case wire shapes from /social/* ──
// handle and avatar_url may be null.
export interface SocialUserCard {
  id: string;
  display_name: string;
  handle: string | null;
  avatar_url: string | null;
}
// GET /social/friends returns a bare array of these (card + presence + friends-since).
export interface FriendRow extends SocialUserCard {
  last_seen_at: number | null;
  created_at: number; // friendship row timestamp (friends-since), NOT account age
}
// ── Games arcade: snake_case wire shapes from /games/* ──
// Scores are raw numbers; game-registry.ts words them, so a new game needs no deploy.
/** My own best in one game. `GET /games/scores` returns these keyed by game id,
 *  containing only games I have actually played. */
export interface GameScoreRow {
  best: number;
  best_at: number;   // unix seconds, when the best was set
  runs: number;
}
/** `rank` comes from the Worker so clients agree on ties. */
interface GameBoardEntry extends SocialUserCard {
  best_score: number;
  best_at: number;
  rank: number;
  is_you: boolean;
}
/** `you` is separate so "you, alone" and "no score yet" differ. */
export interface GameBoard {
  game: string;
  you: GameBoardEntry | null;
  entries: GameBoardEntry[];
}
/** My record against one opponent in one game (`wins` is mine). Records survive an unfriend, so
 *  join to the friends list before showing. */
export interface HeadToHead {
  opponent_id: string;
  game: string;
  wins: number;
  losses: number;
  draws: number;
  last_played_at: number; // unix seconds, the most recent settled match
}

// GET /social/requests returns this object (both directions), NOT a bare array.
export interface RequestsPayload {
  incoming: Array<{ id: string; from: SocialUserCard; created_at: number }>;
  outgoing: Array<{ id: string; to: SocialUserCard; created_at: number }>;
}
// GET /social/blocks returns a bare array of these (owner-only view).
export interface BlockRow extends SocialUserCard {
  created_at: number; // when I blocked them
}

export interface MarketplaceApiClient {
  getStats(): Promise<StatsResponse>;
  /** `loopbackPort`: where this computer listens for the sign-in secret (main/signin-loopback.ts). */
  authStart(loopbackPort?: number): Promise<AuthStartResponse>;
  authPoll(deviceCode: string, loopbackSecret?: string): Promise<AuthPollResponse>;
  /** Resolve the current session token to the signed-in user's profile. */
  authMe(): Promise<AuthMeResponse>;
  /** Update the account display name. Returns the stored value. */
  updateProfile(displayName: string): Promise<{ display_name: string }>;
  /** Claim/change the unique @handle. Returns the normalized handle. Throws MarketplaceApiError (400 invalid / 409 taken). */
  setHandle(handle: string): Promise<{ handle: string }>;
  /** Permanently delete the account (hard delete + cascade on the Worker). */
  deleteAccount(): Promise<void>;
  /** Invalidate the current session token server-side. */
  logout(): Promise<void>;
  /** Invalidate EVERY session of this account server-side (POST /auth/logout-all, 204). Throws MarketplaceApiError (404 = server too old to have it). */
  logoutAll(): Promise<void>;
  postInstall(pluginId: string): Promise<void>;
  toggleThemeLike(themeId: string): Promise<{ liked: boolean }>;
  /** Report a marketplace item itself (skill, plugin or theme). */
  postItemReport(input: { item_kind: 'plugin' | 'theme'; item_id: string; reason?: string }): Promise<void>;
  // ── Thumbs + comments. Both need auth; thumbs also need a prior install. ──
  /** `total` is the full visible count (the list is capped at 50); absent from an older Worker. */
  listComments(pluginId: string, signal?: AbortSignal): Promise<{ comments: CommentEntry[]; total?: number }>;
  postComment(input: { plugin_id: string; text: string }): Promise<{ ok: true; id: string; hidden: boolean }>;
  /** Reconcile: report EVERY plugin the client currently has, in one call.
   *  Idempotent server-side and never moves `installed_at`. */
  postInstalls(pluginIds: string[]): Promise<{ ok: true; recorded: number }>;
  /** `null` clears the user's vote. Returns the plugin's NEW totals so the caller
   *  can move the number on the spot — /stats is served max-age=300 and cannot
   *  answer that question for up to five minutes after the write. */
  setThumb(input: { plugin_id: string; value: 'up' | 'down' | null }): Promise<{ ok: true; vote: 'up' | 'down' | null; thumbs_up: number; thumbs_down: number }>;
  /** The caller's vote and the plugin's current totals. */
  getThumb(pluginId: string): Promise<{ vote: 'up' | 'down' | null; thumbs_up: number; thumbs_down: number }>;

  // ── Social graph. All need auth. The Worker 404s unknown and blocked handles alike (no
  //    enumeration oracle), 429s on caps, 400s a self-request (MarketplaceApiError.status). ──
  /** Exact-match handle lookup → one card. Throws 404 (unknown/blocked), 429 (cap). */
  lookupHandle(handle: string): Promise<SocialUserCard>;
  /** Send a friend request by handle. { status:"friends" } if already friends or the
   *  target had a pending request to me (mutual-accept). Throws 404/400/429. */
  sendRequest(handle: string): Promise<{ status: "pending" | "friends" }>;
  /** Both directions of my pending requests. */
  listRequests(): Promise<RequestsPayload>;
  /** Accept an incoming request (recipient only; 404 otherwise). */
  acceptRequest(id: string): Promise<void>;
  /** Decline an incoming request (silent — sender is never notified). */
  declineRequest(id: string): Promise<void>;
  /** Cancel an outgoing request I sent. */
  cancelRequest(id: string): Promise<void>;
  /** My friends (card + last_seen_at + friends-since). */
  listFriends(): Promise<FriendRow[]>;
  /** Remove a friend by their account id (silent). */
  unfriend(userId: string): Promise<void>;
  /** Block a user by account id (severs friendship + clears requests both ways). */
  block(userId: string): Promise<void>;
  /** Remove a block by account id. */
  unblock(userId: string): Promise<void>;
  /** My block list (owner-only view). */
  listBlocks(): Promise<BlockRow[]>;
  /** Full account data export (GET /auth/export) — one large JSON object. */
  exportData(): Promise<unknown>;

  // ── Games arcade. All need auth: boards are friends-only. ──
  /** Every solo game I have played, keyed by game id. `{}` if I've played none. */
  gameScores(): Promise<Record<string, GameScoreRow>>;
  /** One game's friends leaderboard, ranked, including me. */
  gameBoard(game: string): Promise<GameBoard>;
  /** Publish a finished run. Keeps the best, counts the run either way;
   *  `is_best` is the one fact the end-of-run screen can't work out itself. */
  submitGameScore(game: string, score: number): Promise<{ ok: true; best: number; best_at: number; runs: number; is_best: boolean }>;
  /** Every head-to-head record I hold, one row per (opponent, game). Optionally
   *  narrowed to a single game. Read once and joined to the friends list, so a
   *  friend row can show "7-2 at chess" without a call per friend. */
  gameRecords(game?: string): Promise<HeadToHead[]>;
  /** A one-time pass to join a two-player room: good for one connection for about a minute.
   *  `username` is the name the room will call this player. */
  gameRoomTicket(game: string, room: string): Promise<{ ticket: string; username: string; expires_in: number }>;
}

export function createMarketplaceApiClient(opts: {
  host: string;
  getToken: () => string | null;
}): MarketplaceApiClient {
  const { host, getToken } = opts;

  // signal only where cancellation is needed.
  async function request<T>(path: string, init: RequestInit & { auth?: boolean; signal?: AbortSignal } = {}): Promise<T> {
    const headers: Record<string, string> = { "Content-Type": "application/json", ...(init.headers as Record<string, string>) };
    if (init.auth) {
      const token = getToken();
      if (!token) throw new MarketplaceApiError(401, "not signed in");
      headers.Authorization = `Bearer ${token}`;
    }
    // `auth` is ours, not a fetch option.
    const { auth: _auth, ...fetchInit } = init;
    // A request that never arrived rejects with Node's "fetch failed", which screens print as it is.
    // Said once here, in plain words; a cancel stays a cancel.
    const res = await fetch(`${host}${path}`, { ...fetchInit, headers }).catch((e: unknown) => {
      if (init.signal?.aborted) throw e;
      throw new MarketplaceApiError(0, "Couldn't reach YouCoded's server.");
    });
    // 202 = poll still pending.
    if (res.status === 202) return { status: "pending" } as T;
    if (!res.ok) {
      // The Worker's 400/409 bodies are plain text, not JSON, and statusText is empty over HTTP/2:
      // read the text once and accept either shape.
      const raw = await res.text().catch(() => "");
      let message = "";
      try {
        const parsed = JSON.parse(raw) as { message?: unknown; error?: unknown };
        if (typeof parsed?.message === "string") message = parsed.message;
        // The Worker's JSON 500s use `error`, not `message`.
        else if (typeof parsed?.error === "string") message = parsed.error;
      } catch {
        // Not JSON — plain-text body; the raw text fallback below covers it.
      }
      if (!message) message = raw.trim();
      if (!message) message = `request failed (status ${res.status})`;
      throw new MarketplaceApiError(res.status, message);
    }
    // Success path: tolerate empty bodies (204 No Content endpoints) by returning {}
    return (await res.json().catch(() => ({}))) as T;
  }

  return {
    getStats: () => request<StatsResponse>("/stats", { method: "GET" }),
    authStart: (loopbackPort) =>
      request<AuthStartResponse>("/auth/github/start", {
        method: "POST",
        ...(loopbackPort !== undefined ? { body: JSON.stringify({ loopback_port: loopbackPort }) } : {}),
      }),
    authPoll: (device_code, loopbackSecret) =>
      request<AuthPollResponse>("/auth/github/poll", {
        method: "POST",
        body: JSON.stringify(loopbackSecret ? { device_code, loopback_secret: loopbackSecret } : { device_code }),
      }),
    authMe: () => request<AuthMeResponse>("/auth/me", { method: "GET", auth: true }),
    updateProfile: (display_name) =>
      request<{ display_name: string }>("/auth/profile", {
        method: "PATCH",
        body: JSON.stringify({ display_name }),
        auth: true,
      }),
    setHandle: (handle) =>
      request<{ handle: string }>("/auth/handle", {
        method: "PUT",
        body: JSON.stringify({ handle }),
        auth: true,
      }),
    deleteAccount: async () => {
      await request("/auth/account", { method: "DELETE", auth: true });
    },
    logout: async () => {
      // Bounded to 5s so a dead connection cannot freeze sign-out; the handler swallows the timeout.
      await request("/auth/logout", { method: "POST", auth: true, signal: AbortSignal.timeout(5000) });
    },
    // Longer than logout(): the person waits on this answer, but it must not hang forever.
    logoutAll: async () => {
      await request("/auth/logout-all", { method: "POST", auth: true, signal: AbortSignal.timeout(15000) });
    },
    postInstall: async (plugin_id) => {
      await request("/installs", { method: "POST", body: JSON.stringify({ plugin_id }), auth: true });
    },
    toggleThemeLike: (theme_id) =>
      request<{ liked: boolean }>(`/themes/${encodeURIComponent(theme_id)}/like`, {
        method: "POST",
        auth: true,
      }),
    postItemReport: async (input) => {
      await request("/reports/item", { method: "POST", body: JSON.stringify(input), auth: true });
    },
    listComments: (plugin_id, signal?) =>
      request<{ comments: CommentEntry[]; total?: number }>(`/comments/${encodeURIComponent(plugin_id)}`, { method: "GET", signal }),
    postInstalls: (plugin_ids) =>
      request<{ ok: true; recorded: number }>("/installs", { method: "POST", body: JSON.stringify({ plugin_ids }), auth: true }),
    postComment: (input) =>
      request<{ ok: true; id: string; hidden: boolean }>("/comments", { method: "POST", body: JSON.stringify(input), auth: true }),
    setThumb: (input) =>
      request<{ ok: true; vote: 'up' | 'down' | null; thumbs_up: number; thumbs_down: number }>("/thumbs", { method: "POST", body: JSON.stringify(input), auth: true }),
    getThumb: (plugin_id) =>
      request<{ vote: 'up' | 'down' | null; thumbs_up: number; thumbs_down: number }>(`/thumbs/${encodeURIComponent(plugin_id)}`, { method: "GET", auth: true }),

    // ── Social graph. Path params URL-encoded; action endpoints' { ok: true } is discarded. ──
    lookupHandle: (handle) =>
      request<SocialUserCard>(`/social/users/${encodeURIComponent(handle)}`, { method: "GET", auth: true }),
    sendRequest: (handle) =>
      request<{ status: "pending" | "friends" }>("/social/requests", {
        method: "POST",
        body: JSON.stringify({ handle }),
        auth: true,
      }),
    listRequests: () =>
      request<RequestsPayload>("/social/requests", { method: "GET", auth: true }),
    acceptRequest: async (id) => {
      await request(`/social/requests/${encodeURIComponent(id)}/accept`, { method: "POST", auth: true });
    },
    declineRequest: async (id) => {
      await request(`/social/requests/${encodeURIComponent(id)}/decline`, { method: "POST", auth: true });
    },
    cancelRequest: async (id) => {
      await request(`/social/requests/${encodeURIComponent(id)}`, { method: "DELETE", auth: true });
    },
    listFriends: () =>
      request<FriendRow[]>("/social/friends", { method: "GET", auth: true }),
    unfriend: async (userId) => {
      await request(`/social/friends/${encodeURIComponent(userId)}`, { method: "DELETE", auth: true });
    },
    // The Worker reads body.user_id.
    block: async (userId) => {
      await request("/social/blocks", { method: "POST", body: JSON.stringify({ user_id: userId }), auth: true });
    },
    unblock: async (userId) => {
      await request(`/social/blocks/${encodeURIComponent(userId)}`, { method: "DELETE", auth: true });
    },
    listBlocks: () =>
      request<BlockRow[]>("/social/blocks", { method: "GET", auth: true }),
    exportData: () =>
      request<unknown>("/auth/export", { method: "GET", auth: true }),

    // ── Games arcade. The Worker rejects an unknown game id. ──
    gameScores: () =>
      request<Record<string, GameScoreRow>>("/games/scores", { method: "GET", auth: true }),
    gameBoard: (game) =>
      request<GameBoard>(`/games/scores/${encodeURIComponent(game)}`, { method: "GET", auth: true }),
    submitGameScore: (game, score) =>
      request<{ ok: true; best: number; best_at: number; runs: number; is_best: boolean }>("/games/scores", {
        method: "POST",
        body: JSON.stringify({ game, score }),
        auth: true,
      }),
    // Omit `game` when absent: `?game=` would filter to the empty game.
    gameRecords: (game) =>
      request<HeadToHead[]>(
        game ? `/games/records?game=${encodeURIComponent(game)}` : "/games/records",
        { method: "GET", auth: true },
      ),
    gameRoomTicket: (game, room) =>
      request<{ ticket: string; username: string; expires_in: number }>("/games/ticket", {
        method: "POST",
        body: JSON.stringify({ game, room }),
        auth: true,
      }),
  };
}
