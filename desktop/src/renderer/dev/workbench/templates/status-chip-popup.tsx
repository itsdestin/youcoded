/**
 * @name Popup from a status chip
 * @kind surface template
 * @job A chip under the message box says what is going on; pressing it opens the popup with the rest.
 * @picture template/status-chip-popup
 * @instead A popup that opens from a top bar button
 * @surfaces chat/open-tasks
 * @dont dont/side-panel-and-full-screen
 * @approved yes
 */
import { useState } from 'react';
import BrailleSpinner from '../../../components/BrailleSpinner';
import { CARD_LEVEL_1, Dialog, ProgressBar } from '../../../components/ui';

export interface Download { name: string; doneMb: number; totalMb: number }

export function DownloadsChip({ downloads }: { downloads: Download[] }) {
  const [open, setOpen] = useState(false);
  if (downloads.length === 0) return null;
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} aria-haspopup="dialog" aria-expanded={open}
        className="flex items-center gap-1 px-1.5 py-0.5 rounded-sm border border-edge-dim bg-inset text-3xs text-fg-muted hover:text-fg transition-colors">
        <BrailleSpinner size="xs" />
        {downloads.length} {downloads.length === 1 ? 'download' : 'downloads'}
      </button>
      {open && <DownloadsPopup downloads={downloads} onClose={() => setOpen(false)} />}
    </>
  );
}

function DownloadsPopup({ downloads, onClose }: { downloads: Download[]; onClose: () => void }) {
  return (
    <Dialog open onClose={onClose} title="Downloads" screen="template/status-chip-popup">
      <div className={`${CARD_LEVEL_1} p-3 space-y-3`}>
        {downloads.map((d) => (
          <div key={d.name} className="space-y-1.5">
            <div className="flex items-baseline justify-between gap-3">
              <span className="min-w-0 truncate text-xs font-medium text-fg">{d.name}</span>
              <span className="shrink-0 text-2xs text-fg-muted tabular-nums">{d.doneMb} of {d.totalMb} MB</span>
            </div>
            <ProgressBar percent={(d.doneMb / d.totalMb) * 100} aria-label={`${d.name} download`} />
          </div>
        ))}
      </div>
    </Dialog>
  );
}
