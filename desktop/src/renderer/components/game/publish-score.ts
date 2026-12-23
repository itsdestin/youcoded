// Sends a solo score to the friends board. One that does not get there (signed out, offline, the
// service down) is remembered per game, the highest only, and sent again on a later signed-in visit.
// Only these are ever resent: resending every local best would inflate run counts and could post
// another account's old score.

import type { ArcadeApi } from './arcade-api';
import { GAMES } from './game-registry';

const UNSENT_PREFIX = 'youcoded-game-unsent-';

/** `account` null = played signed out, so it belongs to whoever signs in next. */
interface Unsent { score: number; account: string | null }

function readUnsent(game: string): Unsent | null {
  try {
    const u = JSON.parse(localStorage.getItem(UNSENT_PREFIX + game) ?? 'null');
    return u && Number.isFinite(u.score) && u.score > 0 ? u : null;
  } catch {
    // benign: an unreadable record is a score that stays local only
    return null;
  }
}

function writeUnsent(game: string, unsent: Unsent | null): void {
  try {
    if (unsent) localStorage.setItem(UNSENT_PREFIX + game, JSON.stringify(unsent));
    else localStorage.removeItem(UNSENT_PREFIX + game);
  } catch {
    // benign: storage full or blocked, the best is still shown on this computer
  }
}

/** The server's best for the game after this run, or null when it was not accepted. Never rejects. */
export async function publishScore(
  api: ArcadeApi | undefined, game: string, score: number, account: string | null,
): Promise<number | null> {
  let status: number | undefined;
  try {
    const r = await api?.submitScore?.(game, score);
    if (r?.ok) {
      const held = readUnsent(game);
      if (held && held.score <= score) writeUnsent(game, null);
      return typeof r.value.best === 'number' ? r.value.best : null;
    }
    status = r?.status;
  } catch {
    // benign: kept below and sent later
  }
  const held = readUnsent(game);
  // 400: the server refuses this number, so sending it again can never work: a held copy of it is dropped.
  if (status === 400) {
    if (held?.score === score) writeUnsent(game, null);
    return null;
  }
  const mine = held && (held.account === null || held.account === account) ? held.score : 0;
  if (score > 0 && score >= mine) writeUnsent(game, { score, account });
  return null;
}

const sending = new Set<string>();

/** Sends what was held for this account. True when something got through, so the boards need re-reading. */
export async function sendUnsent(api: ArcadeApi, account: string): Promise<boolean> {
  let sent = false;
  for (const game of GAMES) {
    const held = readUnsent(game.id);
    if (!held || (held.account !== null && held.account !== account) || sending.has(game.id)) continue;
    sending.add(game.id);
    try {
      if ((await publishScore(api, game.id, held.score, account)) !== null) sent = true;
    } finally {
      sending.delete(game.id);
    }
  }
  return sent;
}
