// What a one-finger swipe in terminal view does. On the alternate screen (Claude Code fullscreen) xterm has no
// history, so with mouse tracking on a swipe becomes wheel reports; otherwise it scrolls xterm.

export type SwipeAction =
  | { kind: 'scroll-history'; lines: number }
  | { kind: 'send'; data: string };

// Caps reports per touchmove so a fling cannot flood the program.
const MAX_WHEEL_PER_MOVE = 10;

/** `lines` > 0 = show newer. SGR wheel 64 = up (older), 65 = down, at mid-screen so it misses the input box. */
export function swipeAction(
  lines: number,
  screen: { alternate: boolean; mouseTracking: boolean; cols: number; rows: number },
): SwipeAction {
  if (!screen.alternate || !screen.mouseTracking) return { kind: 'scroll-history', lines };
  const n = Math.min(Math.abs(lines), MAX_WHEEL_PER_MOVE);
  const button = lines < 0 ? 64 : 65;
  const x = Math.max(1, Math.floor(screen.cols / 2));
  const y = Math.max(1, Math.floor(screen.rows / 3));
  return { kind: 'send', data: `\x1b[<${button};${x};${y}M`.repeat(n) };
}
