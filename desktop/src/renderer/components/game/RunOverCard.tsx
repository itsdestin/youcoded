// The end of a solo run, shared by every solo game. The score is the headline.

import { prefersTouchInput } from '../../utils/touch-input';
import { Button, Pill } from '../ui';

interface Props {
  /** "You hit a pipe", in the game's own words. */
  reason: string;
  /** Already formatted. */
  score: string;
  isBest: boolean;
  /** Shown when this run did not beat it. */
  best?: string;
  onRetry: () => void;
  onExit?: () => void;
  /** E.g. "Space". */
  retryKeyHint?: string;
}

export default function RunOverCard({
  reason, score, isBest, best, onRetry, onExit, retryKeyHint,
}: Props) {
  return (
    // Over the playfield: the lost board stays visible.
    <div className="absolute inset-0 rounded-lg flex flex-col items-center justify-center gap-1 px-4 bg-canvas/85">
      <span className="text-2xs text-fg-muted">{reason}</span>

      <span className="text-2xl font-semibold text-fg tabular-nums leading-tight">{score}</span>

      {isBest ? (
        <Pill tone="info">New best</Pill>
      ) : best ? (
        <span className="text-2xs text-fg-muted">Your best: {best}</span>
      ) : null}

      <div className="flex items-center gap-2 pt-2">
        {onExit && (
          <Button variant="secondary" size="sm" onClick={onExit}>Back to games</Button>
        )}
        <Button variant="primary" size="sm" onClick={onRetry}>Play again</Button>
      </div>

      {/* No keyboard on a phone. */}
      {retryKeyHint && !prefersTouchInput() && (
        <span className="text-3xs text-fg-muted pt-1">or press {retryKeyHint}</span>
      )}
    </div>
  );
}
