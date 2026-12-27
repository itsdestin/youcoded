/**
 * @name Progress, slider and hints
 * @kind component
 * @job How far along something is, a strength you drag, a word about an icon, and a message that goes away by itself.
 * @picture component/progress-and-hints
 * @instead A spinner for something with a known size, the browser’s slider or hover box, or a notice for something that worked
 * @surfaces settings/sound, chat/update
 * @dont dont/notice
 * @question Does it look right? Destin has not been shown this one yet.
 */
import { useState } from 'react';
import { Button, CARD_LEVEL_1, ProgressBar, Slider, Toast, Tooltip } from '../../../components/ui';
import { TrashIcon } from '../../../components/project-view/icons';

export function DownloadCard({ onDelete }: { onDelete: () => void }) {
  const [volume, setVolume] = useState(60);
  return (
    <div className={`${CARD_LEVEL_1} p-3 space-y-3`}>
      <div className="flex items-center gap-2">
        <span className="flex-1 min-w-0 truncate text-sm font-medium text-fg">Amber</span>
        <Tooltip text="Delete download">
          <Button size="icon" variant="ghost" aria-label="Delete download" onClick={onDelete}><TrashIcon size={14} /></Button>
        </Tooltip>
      </div>
      <ProgressBar percent={58} showLabel aria-label="Amber download" />
      <div>
        <div className="text-xs font-medium text-fg mb-1.5">Volume</div>
        <div className="flex items-center gap-3">
          <Slider value={volume} min={0} max={100} onChange={setVolume} aria-label="Volume" aria-valuetext={`${volume}%`} />
          <span className="w-9 text-right text-xs text-fg-muted tabular-nums">{volume}%</span>
        </div>
      </div>
    </div>
  );
}

export function SavedToast({ onDismiss }: { onDismiss: () => void }) {
  return <Toast message="Your photo was saved to Files." onDismiss={onDismiss} />;
}
