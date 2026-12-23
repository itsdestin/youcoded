import { useGameState, useGameDispatch } from '../../state/game-context';
import { GameConnection } from '../../state/game-types';
import { OverlayPanel } from '../overlays/Overlay';
import { Button } from '../ui';
import { recordSentence } from './head-to-head';
import { ScreenMark } from '../../shoot-mode';

interface Props {
  connection: GameConnection;
  /** Photo-only (`shoot`): the screen name this card marks itself with. Draws nothing. */
  screen?: string;
}

// A small centred card, so the final board stays visible.
export default function GameOverlay({ connection, screen }: Props) {
  const state = useGameState();
  const dispatch = useGameDispatch();

  // The shell records an outcome, not a winning colour.
  const { outcome, seat } = state;
  const youWon = outcome != null && 'winnerSeat' in outcome && outcome.winnerSeat === seat;
  const draw = outcome != null && 'draw' in outcome;

  let headline = 'Draw!';
  let headlineClass = 'text-fg';

  if (outcome && !draw) {
    if (youWon) {
      headline = 'You Win!';
      headlineClass = 'text-fg';
    } else {
      headline = 'You Lose!';
      headlineClass = 'text-fg-dim';
    }
  }

  return (
    <div className="absolute inset-0 flex items-center justify-center pointer-events-none z-10">
      <OverlayPanel
        layer={2}
        className="flex flex-col items-center gap-4 px-6 py-5 pointer-events-auto"
      >
        {/* WHY: lets `shoot` prove the card is showing; hidden, photo build only. */}
        {screen && <ScreenMark name={screen} />}
        <div className="flex flex-col items-center gap-1">
          <span className={`text-3xl font-black ${headlineClass}`}>{headline}</span>
          {outcome && !draw && (
            <span className="text-xs text-fg-muted">
              {youWon ? 'Congratulations!' : 'Better luck next time'}
            </span>
          )}
          {/* Absent until both players reported the same result; never show a provisional one. */}
          {state.record && (
            <span className="text-xs text-fg-2 pt-1">
              {recordSentence(state.record, state.opponent)}
            </span>
          )}
        </div>

        <div className="flex flex-col gap-2 w-full">
          <Button
            variant="primary"
            size="lg"
            onClick={() => { if (!state.rematchRequested && !state.opponentDisconnected) connection.requestRematch(); }}
            // No rematch once the opponent has left.
            disabled={state.rematchRequested || state.opponentDisconnected}
            className="w-full"
          >
            {/* If the opponent asked first this must be a live "Accept rematch". */}
            {state.rematchRequested ? 'Rematch requested' : state.opponentWantsRematch && !state.opponentDisconnected ? 'Accept rematch' : 'Rematch'}
          </Button>
          <Button
            variant="secondary"
            size="lg"
            onClick={() => { connection.leaveGame(); dispatch({ type: 'RETURN_TO_LOBBY' }); }}
            className="w-full"
          >
            Back to lobby
          </Button>
        </div>
      </OverlayPanel>
    </div>
  );
}
