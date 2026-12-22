// Pure mappings from server data to screen data, plus the `window.claude.arcade` type. Scores
// cross the wire as raw NUMBERS; a game's wording comes from game-registry.ts, so adding a game
// is renderer-only.

import type { GameBoard, GameScoreRow } from '../../state/marketplace-api-client';
import type { ArcadeStatus } from './ArcadePicker';
import type { LeaderboardRow } from './Leaderboard';
import { GAMES, type GameDefinition } from './game-registry';

// Mirrors main's ApiResult, which the renderer cannot import.
type ApiResult<T> =
  | { ok: true; value: T }
  | { ok: false; status: number; message: string };

/** `cachedAt` null = fresh. */
export interface BoardResult {
  board: GameBoard;
  cachedAt: number | null;
}

/** Optional at every level; with none the picker still renders. */
export interface ArcadeApi {
  status: () => Promise<ApiResult<Record<string, GameScoreRow>>>;
  leaderboard: (game: string) => Promise<ApiResult<BoardResult>>;
  submitScore?: (game: string, score: number) => Promise<ApiResult<{ best: number; is_best: boolean }>>;
}

export function arcadeApi(): ArcadeApi | undefined {
  return (window.claude as unknown as { arcade?: ArcadeApi }).arcade;
}

export function readFailure(r: { ok: boolean; status?: number; message?: string }): string | null {
  if (r.ok || r.status === 401) return null;
  return r.message || 'the scores service did not answer';
}

/** Rows for games this build lacks are dropped. */
export function serverBests(scores: Record<string, GameScoreRow>): Record<string, number> {
  const known = new Set(GAMES.map((g) => g.id));
  const out: Record<string, number> = {};
  for (const [id, row] of Object.entries(scores ?? {})) {
    if (known.has(id) && typeof row?.best === 'number') out[id] = row.best;
  }
  return out;
}

/**
 * The HIGHER of server and local: either can be ahead, and never show a lower number than
 * before. Assumes higher is better.
 */
export function mergeBests(
  server: Record<string, number>,
  local: Record<string, number>,
): Record<string, number> {
  const out: Record<string, number> = { ...local };
  for (const [id, n] of Object.entries(server ?? {})) {
    const mine = out[id];
    if (mine === undefined || n > mine) out[id] = n;
  }
  return out;
}

/** `friendsOnline` comes from live presence, not the server. */
export function buildStatuses(input: {
  bests: Record<string, number>;
  onlineNames: string[];
  versusUnavailable?: string;
  versusNote?: string;
}): Record<string, ArcadeStatus> {
  const out: Record<string, ArcadeStatus> = {};
  for (const game of GAMES) {
    if (game.kind === 'solo') {
      const best = input.bests[game.id];
      out[game.id] = best === undefined || !game.scoring
        ? {}
        : { bestScore: game.scoring.format(best) };
    } else {
      out[game.id] = input.versusUnavailable
        ? { unavailable: input.versusUnavailable }
        : input.versusNote
          ? { note: input.versusNote, friendsOnline: input.onlineNames }
          : { friendsOnline: input.onlineNames };
    }
  }
  return out;
}

/** The Worker's order and ties are preserved. */
export function toRows(board: GameBoard | null, game: GameDefinition): LeaderboardRow[] {
  if (!board?.entries?.length) return [];
  const format = game.scoring?.format ?? ((n: number) => String(n));
  return board.entries.map((e) => ({
    accountId: e.id,
    name: e.display_name,
    handle: e.handle,
    score: format(e.best_score),
    isYou: e.is_you,
  }));
}

/** States WHEN, never an unverified WHY. */
export function staleNote(cachedAt: number | null, now = Date.now()): string | undefined {
  if (cachedAt === null) return undefined;
  const mins = Math.floor(Math.max(0, now - cachedAt) / 60_000);
  if (mins < 1) return 'Updated just now';
  if (mins === 1) return 'Updated 1 minute ago';
  if (mins < 60) return `Updated ${mins} minutes ago`;
  const hours = Math.floor(mins / 60);
  return hours === 1 ? 'Updated 1 hour ago' : `Updated ${hours} hours ago`;
}
