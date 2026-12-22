// Reports how this client's side of a versus match ended. The server writes a head-to-head
// record only when both sides agree. It is permanent and about another person, so a missing
// record beats a wrong one: no retry, no queue.

import { useEffect, useRef } from 'react';
import { matchIdOf, type GameState } from '../state/game-types';

type Outcome = 'win' | 'loss' | 'draw';

export { matchIdOf };

/** The result from this seat; null if unfinished or no seat. */
export function outcomeFor(state: Pick<GameState, 'outcome' | 'seat'>): Outcome | null {
  if (!state.outcome) return null;
  if ('draw' in state.outcome) return 'draw';
  if (state.seat === null) return null;
  return state.outcome.winnerSeat === state.seat ? 'win' : 'loss';
}

/** Sends this client's half exactly once per match. `gameId` is the game the shell has open. */
export function useMatchReport(state: GameState, gameId: string | null): void {
  // A ref: saying it once must not depend on renders.
  const reported = useRef(new Set<string>());

  useEffect(() => {
    if (!gameId || !state.opponentId) return;
    const matchId = matchIdOf(state);
    const outcome = outcomeFor(state);
    if (!matchId || !outcome) return;
    if (reported.current.has(matchId)) return;
    reported.current.add(matchId);

    // Best-effort: nothing on screen waits and the player can do nothing about a failure.
    const social = (window.claude as { social?: { presenceSend?: (m: unknown) => Promise<unknown> } }).social;
    void social?.presenceSend?.({
      type: 'game-result',
      game: gameId,
      match_id: matchId,
      opponent: state.opponentId,
      outcome,
    })?.catch?.(() => { /* reporting a result is best-effort by design */ });
  }, [state, gameId]);
}
