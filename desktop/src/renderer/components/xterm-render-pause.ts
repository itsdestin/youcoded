import type { Terminal } from '@xterm/xterm';

/**
 * Pause an xterm's DRAWING while hidden; the parser still runs, so the buffer the
 * prompt detector reads stays current. Hidden terminals use `visibility:hidden`,
 * which xterm counts as on screen, so this feeds its own pause switch. The hook
 * is a private member: if renamed this returns null and drawing continues;
 * tests/xterm-render-pause.test.ts fails.
 */
export interface RenderPause {
  /** Hidden → pause drawing. Shown → resume and repaint the whole screen once. */
  setHidden(hidden: boolean): void;
  /** Restore xterm's own observer handling (call before terminal.dispose()). */
  dispose(): void;
}

interface IntersectionLike { isIntersecting?: boolean; intersectionRatio?: number }
interface RenderServiceInternals {
  _isPaused?: boolean;
  _handleIntersectionChange?: (entry: IntersectionLike) => void;
}
type CoreInternals = { _renderService?: RenderServiceInternals; _viewport?: { queueSync?: () => void } };

export function attachRenderPause(terminal: Terminal): RenderPause | null {
  const core = (terminal as unknown as { _core?: CoreInternals })._core;
  const rs = core?._renderService;
  const original = rs?._handleIntersectionChange;
  if (!rs || typeof original !== 'function') return null;
  const hadOwn = Object.prototype.hasOwnProperty.call(rs, '_handleIntersectionChange');

  // Starts from xterm's own current state.
  let onScreen = rs._isPaused !== true;
  let hidden = false;
  // Re-measure the scrollbar after resuming: xterm measures it against the old
  // area while the resize is postponed, leaving a phantom scrollbar.
  const apply = () => {
    original.call(rs, { isIntersecting: onScreen && !hidden });
    if (rs._isPaused !== true) core?._viewport?.queueSync?.();
  };

  // Looked up on the instance at call time, so an own property intercepts it.
  rs._handleIntersectionChange = (entry: IntersectionLike) => {
    onScreen = entry.isIntersecting === undefined ? entry.intersectionRatio !== 0 : entry.isIntersecting;
    apply();
  };

  return {
    setHidden(next: boolean) {
      if (next === hidden) return;
      hidden = next;
      apply();
      // Force one full refresh so the first frame shown is current.
      if (!next) terminal.refresh(0, terminal.rows - 1);
    },
    dispose() {
      if (hadOwn) rs._handleIntersectionChange = original;
      else delete rs._handleIntersectionChange;
    },
  };
}
