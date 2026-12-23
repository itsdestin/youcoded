import { OverlayPanel } from '../overlays/Overlay';
import { Button } from './Button';

/**
 * Zoom control for a picture-like artifact. Always visible: hover reveal never appears on
 * touch and leaves hidden controls in the tab order. Holds no zoom state.
 */
export interface ZoomPillProps {
  /** 100 = actual size. */
  percent: number;
  canZoomIn: boolean;
  canZoomOut: boolean;
  /** A disabled control says why. */
  zoomInDisabledReason?: string;
  onZoomIn(): void;
  onZoomOut(): void;
  onReset(): void;
  /** None on touch. */
  loupe?: { on: boolean; onToggle(): void } | null;
  className?: string;
}

export function ZoomPill({
  percent, canZoomIn, canZoomOut, zoomInDisabledReason,
  onZoomIn, onZoomOut, onReset, loupe, className = '',
}: ZoomPillProps) {
  return (
    // data-pinned-control: scripts/shoot/explore-page.mjs does not expect Escape to close it.
    <OverlayPanel layer={1} data-loupe-block data-pinned-control className={`flex items-center px-0.5 py-0.5 ${className}`.trim()}>
      <Button
        size="icon"
        variant="ghost"
        aria-label="Zoom out"
        disabled={!canZoomOut}
        title={canZoomOut ? 'Zoom out' : 'Already fitted to the pane'}
        onClick={onZoomOut}
      >
        −
      </Button>

      <Button
        size="sm"
        variant="ghost"
        onClick={onReset}
        className="min-w-[2.5rem] px-1 justify-center tabular-nums"
        aria-label={`Reset to fit (currently ${percent}%)`}
        title="Reset to fit"
      >
        {percent}%
      </Button>

      <Button
        size="icon"
        variant="ghost"
        aria-label="Zoom in"
        disabled={!canZoomIn}
        title={canZoomIn ? 'Zoom in' : (zoomInDisabledReason ?? 'Already at the largest size')}
        onClick={onZoomIn}
      >
        +
      </Button>

      {loupe && (
        <Button
          size="icon"
          variant="ghost"
          aria-label="Magnify on hover"
          aria-pressed={loupe.on}
          title="Magnify on hover"
          className={loupe.on ? 'bg-inset text-fg' : undefined}
          onClick={loupe.onToggle}
        >
          ⌕
        </Button>
      )}
    </OverlayPanel>
  );
}
