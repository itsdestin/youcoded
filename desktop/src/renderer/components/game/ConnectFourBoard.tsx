import { useState } from 'react';
import { useGameState, useGameDispatch } from '../../state/game-context';
import { GameConnection } from '../../state/game-types';
import type { ConnectFourPlay } from '../../game/connect-four';
import { Button, Pill, StatusStrip } from '../ui';

const COLS = 7;
const ROWS = 6;

interface Props {
  connection: GameConnection;
}

function cellValue(board: number[][], col: number, row: number): number {
  // board[col][row], row 0 = bottom
  if (!board[col]) return 0;
  return board[col][row] ?? 0;
}

function isWinCell(winLine: [number, number][] | null, col: number, row: number): boolean {
  if (!winLine) return false;
  return winLine.some(([c, r]) => c === col && r === row);
}

export default function ConnectFourBoard({ connection }: Props) {
  const state = useGameState();
  const dispatch = useGameDispatch();
  const [hoveredCol, setHoveredCol] = useState<number | null>(null);

  // `state.play` is opaque to the shell; narrowed here.
  const play = (state.play ?? { board: [], lastMove: null, winLine: null }) as ConnectFourPlay;

  const isMyTurn = state.seat !== null && state.turnSeat === state.seat;
  const isPlaying = state.screen === 'playing';
  const canMove = isMyTurn && isPlaying && !state.opponentDisconnected && !state.roomDown;

  // The board stores seat + 1.
  const mine = (state.seat ?? 0) + 1;

  const handleColClick = (col: number) => {
    if (!canMove) return;
    connection.makeMove(col);
  };

  // Where a disc would land; null = full column or no board yet.
  const landingRow = (col: number): number | null => {
    const column = play.board[col];
    if (!column) return null;
    for (let row = 0; row < ROWS; row++) {
      if (!column[row]) return row;
    }
    return null; // column full
  };

  const filledCount = (col: number): number => {
    const column = play.board[col];
    if (!column) return 0;
    let n = 0;
    for (let row = 0; row < ROWS; row++) if (column[row]) n++;
    return n;
  };

  // Ghost disc for the pointer OR keyboard focus.
  const getGhostRow = (col: number): number | null => {
    if (!canMove || hoveredCol !== col) return null;
    return landingRow(col);
  };

  const columnLabel = (col: number): string => {
    const filled = filledCount(col);
    const full = landingRow(col) === null;
    const occupancy = full ? 'full' : `${filled} of ${ROWS} filled`;
    return canMove && !full
      ? `Column ${col + 1}, ${occupancy}, drop here`
      : `Column ${col + 1}, ${occupancy}`;
  };

  // Who moved where, read from the disc at lastMove.
  const lastMoveText = play.lastMove
    ? `${cellValue(play.board, play.lastMove.col, play.lastMove.row) === mine ? 'You' : state.opponent ?? 'Opponent'} dropped in column ${play.lastMove.col + 1}. `
    : '';
  const commentary = !isPlaying
    ? ''
    : `${lastMoveText}${canMove ? 'Your turn.' : `${state.opponent ?? 'Opponent'}'s turn.`}`;

  return (
    <div className="flex flex-col gap-2 p-3">
      {isPlaying && state.roomDown && <StatusStrip tone="busy">Reconnecting…</StatusStrip>}
      {isPlaying && !state.roomDown && state.opponentDisconnected && (
        <StatusStrip
          tone="busy"
          detail="You can wait for them, or leave."
          action={
            <Button
              variant="secondary"
              size="sm"
              onClick={() => { connection.leaveGame(); dispatch({ type: 'RETURN_TO_LOBBY' }); }}
            >
              Leave
            </Button>
          }
        >
          {state.opponent ?? 'Your opponent'} dropped out — waiting for them to reconnect
        </StatusStrip>
      )}

      <div className="flex items-center justify-between text-xs">
        <div className="flex items-center gap-1.5">
          {/* You are the accent, the opponent neutral, as in chat and chess. */}
          <span className="w-3 h-3 rounded-full bg-accent" />
          <span className="text-fg-dim">You</span>
        </div>
        {isPlaying ? <Pill>{canMove ? 'Your turn' : `${state.opponent ?? 'Opponent'}'s turn`}</Pill> : <span />}
        <div className="flex items-center gap-1.5">
          <span className="text-fg-dim">{state.opponent ?? 'Opponent'}</span>
          <span className="w-3 h-3 rounded-full bg-fg-muted" />
        </div>
      </div>

      {/* Fills the pane's width at 7:6. */}
      <div
        className="bg-inset border border-edge rounded-lg p-2 select-none w-full"
        onMouseLeave={() => setHoveredCol(null)}
      >
        <div className="flex gap-1 w-full" style={{ aspectRatio: `${COLS} / ${ROWS}` }}>
          {Array.from({ length: COLS }, (_, col) => {
            const isHovered = hoveredCol === col;
            const ghostRow = getGhostRow(col);

            // Only playable columns take a tab stop; never `disabled`, or they could not be read.
            const playable = canMove && landingRow(col) !== null;

            return (
              <button
                key={col}
                type="button"
                tabIndex={playable ? 0 : -1}
                aria-label={columnLabel(col)}
                // Stable hook for the review rig to play a game out.
                data-col={col}
                // One conditional bg class: two `bg-*` utilities do not blend.
                className={`flex-1 min-w-0 flex flex-col gap-1 rounded-sm p-0 border-0 transition-colors ${
                  playable ? 'cursor-pointer' : 'cursor-default'
                } ${canMove && isHovered ? 'bg-accent/15' : 'bg-transparent'}`}
                onMouseEnter={() => setHoveredCol(col)}
                onFocus={() => setHoveredCol(col)}
                onBlur={() => setHoveredCol(null)}
                onClick={() => handleColClick(col)}
              >
                {/* Rows drawn top-down (ROWS-1 to 0). */}
                {Array.from({ length: ROWS }, (_, visualRow) => {
                  const dataRow = ROWS - 1 - visualRow;
                  const value = cellValue(play.board, col, dataRow);
                  const isWin = isWinCell(play.winLine, col, dataRow);
                  const isGhost = ghostRow === dataRow;

                  // Discs show OWNERSHIP: your seat is the accent. No white ring (invisible on light themes).
                  let cellClass = 'flex-1 min-h-0 aspect-square rounded-full transition-all ';
                  if (isWin) {
                    cellClass += value === mine
                      ? 'bg-accent ring-2 ring-accent/50 animate-pulse'
                      : 'bg-fg-muted ring-2 ring-fg-muted/50 animate-pulse';
                  } else if (value === mine) {
                    cellClass += 'bg-accent';
                  } else if (value !== 0) {
                    cellClass += 'bg-fg-muted';
                  } else if (isGhost) {
                    cellClass += 'bg-accent/35';
                  } else {
                    // `canvas` on an `inset` frame, or holes vanish in dark themes.
                    cellClass += 'bg-canvas';
                  }

                  return <div key={dataRow} className={cellClass} aria-hidden="true" />;
                })}
              </button>
            );
          })}
        </div>
      </div>

      <span className="sr-only" role="status" aria-live="polite">
        {commentary}
      </span>
    </div>
  );
}
