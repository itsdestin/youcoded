import { OverlayPanel } from './overlays/Overlay';
import { Tooltip } from './ui';

/** Zoom percentage with +/- buttons, auto-hiding. L4 so it shows above the popups it can be triggered over. */

interface ZoomOverlayProps {
  zoomPercent: number;
  visible: boolean;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onZoomReset: () => void;
}

export function ZoomOverlay({ zoomPercent, visible, onZoomIn, onZoomOut, onZoomReset }: ZoomOverlayProps) {
  if (!visible) return null;

  return (
    <OverlayPanel
      layer={4}
      className="fixed top-16 right-4 text-sm text-fg"
      style={{ borderRadius: 'var(--radius-lg)' }}
    >
    {/* The wheel guard and padding sit on an inner div: OverlayPanel's props have no onWheel. */}
    <div
      className="flex items-center gap-2 px-3 py-2"
      onWheel={(e) => e.stopPropagation()}
    >
      <Tooltip text="Zoom out (Ctrl+−)">
        <button
          onClick={onZoomOut}
          className="w-7 h-7 flex items-center justify-center rounded hover:bg-well
                     text-fg-dim hover:text-fg transition-colors"
        >
          −
        </button>
      </Tooltip>

      <Tooltip text="Reset zoom (Ctrl+0)">
        <button
          onClick={onZoomReset}
          className="min-w-[3.5rem] text-center font-medium tabular-nums
                     hover:text-accent transition-colors cursor-pointer"
        >
          {zoomPercent}%
        </button>
      </Tooltip>

      <Tooltip text="Zoom in (Ctrl++)">
        <button
          onClick={onZoomIn}
          className="w-7 h-7 flex items-center justify-center rounded hover:bg-well
                     text-fg-dim hover:text-fg transition-colors"
        >
          +
        </button>
      </Tooltip>
    </div>
    </OverlayPanel>
  );
}
