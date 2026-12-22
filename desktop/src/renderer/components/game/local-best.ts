// Your best per solo game on THIS computer, signed in or not. Not the leaderboard (the
// Worker's).

const KEY_PREFIX = 'youcoded-game-best-';

/** localStorage can throw; an unreadable best must not take the game down. */
export function readBest(gameId: string): number | undefined {
  try {
    const raw = localStorage.getItem(KEY_PREFIX + gameId);
    if (raw === null) return undefined;
    const n = Number(raw);
    // A corrupt value is "never played", never NaN.
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
  } catch {
    return undefined;
  }
}

/** Returns the best after the run. */
export function recordRun(gameId: string, score: number): number {
  const prev = readBest(gameId) ?? 0;
  const best = Math.max(prev, Math.max(0, Math.floor(score)));
  try {
    localStorage.setItem(KEY_PREFIX + gameId, String(best));
  } catch {
    // Storage full or blocked: not worth interrupting.
  }
  return best;
}

export function readAllBests(gameIds: readonly string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const id of gameIds) {
    const b = readBest(id);
    if (b !== undefined) out[id] = b;
  }
  return out;
}
