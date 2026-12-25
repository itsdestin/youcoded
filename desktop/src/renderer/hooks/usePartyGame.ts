// Connect 4's rules for the shared room client (useVersusRoom).

import { useVersusRoom, type VersusRules } from './useVersusRoom';
import { createBoard, dropPiece, checkWin, checkDraw } from '../game/connect-four';
import type { Seat } from '../state/game-types';

/** The room's creator plays red and sits in seat 0. */
interface ConnectFourGame { board: number[][]; turnSeat: Seat }

const playOf = (board: number[][], lastMove: { col: number; row: number } | null, winLine: [number, number][] | null = null) =>
  ({ board, lastMove, winLine });

const connectFourRules: VersusRules<ConnectFourGame> = {
  party: 'connectfour',
  start: () => ({ board: createBoard(), turnSeat: 0 }),
  turnSeat: (game) => game.turnSeat,
  openingPlay: (game) => playOf(game.board, null),
  readMessage: (data) => data.column,
  apply(game, move) {
    const column = move as number;
    const mover = game.turnSeat;
    const result = dropPiece(game.board, column, mover === 0 ? 1 : 2);
    if (!result) return null;
    const winLine = checkWin(result.board, { col: column, row: result.row });
    const isDraw = !winLine && checkDraw(result.board);
    const outcome = winLine ? { winnerSeat: mover } : isDraw ? { draw: true as const } : undefined;
    return {
      next: { board: result.board, turnSeat: mover === 0 ? 1 : 0 },
      play: playOf(result.board, { col: column, row: result.row }, winLine as [number, number][] | null),
      ...(outcome ? { outcome } : {}),
      wire: { column },
    };
  },
};

export function usePartyGame(
  lobbyStatusUpdate: (status: 'idle' | 'in-game') => void,
  lobbyChallenge: (target: string, gameType: string, code: string) => void,
) {
  return useVersusRoom(connectFourRules, lobbyStatusUpdate, lobbyChallenge);
}
