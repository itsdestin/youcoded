// arcade-handlers.ts
// The games arcade's scores; the arcade:* channels are table entries in main/ipc/game.ts. Lives in main
// so the account token never reaches the renderer. Scores cross as raw numbers (game-registry.ts words
// them), so adding a game never touches this file, the IPC surface or the Worker.

import type { MarketplaceAuthStore } from "./marketplace-auth-store";
import { createMarketplaceApiClient, MARKETPLACE_API_HOST } from "../renderer/state/marketplace-api-client";
import type { ApiResult } from "./marketplace-api-handlers";
import type { GameBoard, GameScoreRow, HeadToHead } from "../renderer/state/marketplace-api-client";
// One ApiResult error contract for every signed-in namespace: `.status` must survive the
// contextBridge so 401 stays distinct from "network down".
import { wrap, makeClearSessionOn401 } from "./handler-utils";

/** `cachedAt` is set only for a remembered copy served because the live fetch failed.
 *  The renderer words the staleness. */
export interface BoardResult {
  board: GameBoard;
  cachedAt: number | null;
}

/** Electron IPC and remote access run the same instance, so they share the stale-board cache. */
export interface ArcadeOps {
  status(): Promise<ApiResult<Record<string, GameScoreRow>>>;
  leaderboard(game: string): Promise<ApiResult<BoardResult>>;
  submitScore(game: string, score: number): Promise<ApiResult<{ ok: true; best: number; best_at: number; runs: number; is_best: boolean }>>;
  records(game?: string): Promise<ApiResult<HeadToHead[]>>;
  roomTicket(game: string, room: string): Promise<ApiResult<{ ticket: string; username: string; expires_in: number }>>;
  clearCache(): void;
}

// Module-scope so remote-server.ts and sign-out reach the same instance.
let ops: ArcadeOps | null = null;

/** Exported for tests. */
export function createArcadeOps(store: MarketplaceAuthStore): ArcadeOps {
  // getToken() is read per request, so sign-out takes effect on the next call.
  const client = createMarketplaceApiClient({
    host: MARKETPLACE_API_HOST,
    getToken: () => store.getToken(),
  });
  const clearSessionOn401 = makeClearSessionOn401(store, "arcade");

  // Last good board per game, so an outage shows a labelled stale board, not an empty one
  // (which reads as "my scores are gone"). Memory only: never stale across a restart.
  const boardCache = new Map<string, { board: GameBoard; at: number }>();

  return {
    // Signed out, this is a 401 and the renderer falls back to the bests saved on this computer.
    status: () => wrap(() => client.gameScores()).then(clearSessionOn401),
    async leaderboard(game: string): Promise<ApiResult<BoardResult>> {
      const result = await wrap(() => client.gameBoard(game)).then(clearSessionOn401);
      if (result.ok) {
        boardCache.set(game, { board: result.value, at: Date.now() });
        return { ok: true, value: { board: result.value, cachedAt: null } };
      }
      // 401 means signed out, not an outage: never serve a remembered friends board then.
      if (result.status === 401) {
        boardCache.delete(game);
        return result;
      }
      const cached = boardCache.get(game);
      if (cached) return { ok: true, value: { board: cached.board, cachedAt: cached.at } };
      return result;
    },

    // The run is already saved locally; a failure here must never interrupt the end-of-run screen.
    submitScore: (game: string, score: number) =>
      wrap(() => client.submitGameScore(game, score)).then(clearSessionOn401),

    // Not cached on purpose: a stale head-to-head is a wrong fact about a friend, worse than none.
    // Records outlive an unfriend; the caller shows only current friends.
    records: (game?: string) =>
      wrap(() => client.gameRecords(game)).then(clearSessionOn401),

    // One-time pass for a two-player room: every connection, reconnects included, needs its own.
    roomTicket: (game: string, room: string) =>
      wrap(() => client.gameRoomTicket(game, room)).then(clearSessionOn401),

    clearCache: () => boardCache.clear(),
  };
}

/** Build the arcade's operations and remember them for the table entries (main/ipc/game.ts). */
export function initArcadeOps(store: MarketplaceAuthStore): void {
  ops = createArcadeOps(store);
}

/** `null` before initArcadeOps (minimal boots and tests). */
export function getArcadeOps(): ArcadeOps | null {
  return ops;
}

/** Called on sign-out so the next account is never served the previous one's friends. */
export function clearArcadeCache(): void {
  ops?.clearCache();
}
