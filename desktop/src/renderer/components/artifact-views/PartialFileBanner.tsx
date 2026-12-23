import { getCapabilities } from '../../platform';
import { Button } from '../ui';
import { EDIT_MAX_BYTES, FULL_READ_MAX_BYTES } from '../../../shared/artifacts/editable-path-policy';
import { MB } from '../../../shared/format-bytes';

function mb(bytes: number): string {
  return (bytes / MB).toFixed(1); // 1000-based like every other size in the app
}

/**
 * Shown when the pane holds only the first EDIT_MAX_BYTES of a larger file, in the spot the
 * Edit pill would take. It floats outside the scroll container: a partial view must never look
 * complete. The size is information, not a reason for refusing.
 */
export function PartialFileBanner({ sizeBytes, onLoadFull, onOpenExternally, barRef }: {
  /** The drawer stands its floating buttons on the bar's measured height. */
  barRef?: (el: HTMLDivElement | null) => void;
  sizeBytes: number;
  onLoadFull: () => void;
  onOpenExternally: () => void;
}) {
  const canLoadFull = sizeBytes <= FULL_READ_MAX_BYTES;
  // shell.openPath is desktop-only; elsewhere the bar carries no action rather than a dead one.
  const canOpenInOs = getCapabilities().openInOs;
  const action = canLoadFull
    ? { label: 'Load the whole file', onClick: onLoadFull }
    : canOpenInOs
      ? { label: 'Open externally', onClick: onOpenExternally }
      : null;

  return (
    // Wraps: on a phone the button drops under the sentence rather than cutting the size off.
    <div ref={barRef} data-file-bar className="absolute bottom-4 left-4 right-4 z-20 flex flex-wrap items-center gap-x-3 gap-y-1
                    rounded-3xl bg-panel border border-edge shadow-lg
                    pl-4 pr-1.5 py-1.5">
      <span className="flex-auto text-sm text-fg-2">
        <span className="font-semibold text-fg">Large file</span>
        {' — '}Showing {mb(EDIT_MAX_BYTES)}/{mb(sizeBytes)} MB
      </span>
      {action && (
        // rounded-full matches the floating Edit/Save pills this bar stands in for.
        <Button size="md" onClick={action.onClick} className="ml-auto shrink-0 rounded-full">
          {action.label}
        </Button>
      )}
    </div>
  );
}

/** A file that is not UTF-8 (many Excel CSV exports): readable, with no Edit button. Same spot
 *  and shape as the bar above, which explains why the button is missing. */
export function OlderEncodingBanner({ barRef }: { barRef?: (el: HTMLDivElement | null) => void }) {
  return (
    <div ref={barRef} data-file-bar className="absolute bottom-4 left-4 right-4 z-20 rounded-3xl bg-panel border border-edge shadow-lg px-4 py-2
                    text-sm text-fg-2">
      <span className="font-semibold text-fg">View only</span>
      {' — '}saved in an older text format
    </div>
  );
}
