// Chess's rules for the shared room client (useVersusRoom).
// THE WIRE IS NOT TRUSTED: every move is re-validated with chess.js and dropped if illegal,
// so a peer cannot corrupt this board.

import { useVersusRoom, type VersusRules } from './useVersusRoom';
import { applyMove, outcomeOf, startingPlay, turnSeatOf, type ChessMove, type ChessPlay } from '../game/chess';

/** A move off the wire, shaped but not validated (`applyMove` decides legality). */
function readWireMove(value: unknown): ChessMove | null {
  if (typeof value !== 'object' || value === null) return null;
  const m = value as Partial<ChessMove>;
  if (typeof m.from !== 'string' || typeof m.to !== 'string') return null;
  const promotion = m.promotion;
  if (promotion !== undefined && !['q', 'r', 'b', 'n'].includes(promotion)) return null;
  return { from: m.from, to: m.to, ...(promotion ? { promotion } : {}) };
}

const chessRules: VersusRules<ChessPlay> = {
  party: 'chess',
  start: startingPlay,
  turnSeat: turnSeatOf, // seat 0 plays white
  openingPlay: (play) => play,
  readMessage: (data) => data.move,
  apply(current, move) {
    const wanted = readWireMove(move);
    if (!wanted) return null;
    const next = applyMove(current.fen, wanted);
    if (!next) return null;
    const outcome = outcomeOf(next.play);
    return { next: next.play, play: next.play, ...(outcome ? { outcome } : {}), wire: { move: wanted } };
  },
};

export function useChessGame(
  lobbyStatusUpdate: (status: 'idle' | 'in-game') => void,
  lobbyChallenge: (target: string, gameType: string, code: string) => void,
) {
  return useVersusRoom(chessRules, lobbyStatusUpdate, lobbyChallenge);
}
