import { useEffect, useRef, useState } from 'react';

/**
 * A solo run reports its score once: at game over, or when it is abandoned with a score on it
 * (New game, Back, closing or switching games). Recording a best is max-only, so reporting an
 * unfinished run can only keep a score, never lower one.
 */
export function useRunReport(onEnd: (score: number) => void, currentScore: () => number) {
  const reported = useRef(false);
  const latest = useRef({ onEnd, currentScore });
  latest.current = { onEnd, currentScore };

  const [run] = useState(() => {
    const report = (score: number) => {
      if (reported.current) return;
      reported.current = true;
      latest.current.onEnd(score);
    };
    const abandon = () => {
      const score = latest.current.currentScore();
      if (score > 0) report(score);
    };
    return {
      over: () => report(latest.current.currentScore()),
      abandon,
      /** Call before the board is replaced. */
      next: () => { abandon(); reported.current = false; },
    };
  });

  useEffect(() => run.abandon, [run]);
  return run;
}
