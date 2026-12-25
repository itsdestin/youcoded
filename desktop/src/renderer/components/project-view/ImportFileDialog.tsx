// ImportFileDialog — Move or Copy for "+ Add file". A batch with name collisions takes ONE
// choice (Replace / Keep both / Skip).
import { useState } from 'react';
import { Button, CARD_LEVEL_1, Dialog, SegmentedTabs } from '../ui';
import { isAndroid, isRemoteMode } from '../../platform';
import { isUploadedFile } from '../../../shared/upload-name';

export type ImportMode = 'move' | 'copy';
export type CollisionMode = 'replace' | 'keep-both' | 'skip';

export interface ImportFileDialogProps {
  /** Absolute source paths picked from the native file dialog. */
  sources: string[];
  /** Absolute destination folder the files will land in (used by the caller
   *  to build the request; this dialog only ever shows destLabel). */
  destDir: string;
  /** Human label for destDir — the folder currently being browsed, or the
   *  project name at the root — so the target is named, never a guess. */
  destLabel: string;
    /** Names among `sources` already in destDir. Shown to the user and forwarded to main, which only
   *  replaces a name listed here: the listing can miss files, and an unseen overwrite is data loss. */
  collisions?: string[];
  onConfirm: (args: { mode: ImportMode; onCollision: CollisionMode }) => void;
  onCancel: () => void;
}

// How many colliding filenames to spell out before the "…and N more" line.
const MAX_NAMED_COLLISIONS = 8;

const COLLISION_LABEL: Record<CollisionMode, string> = {
  replace: 'Replace',
  'keep-both': 'Keep both',
  skip: 'Skip',
};

export function ImportFileDialog({
  sources,
  destLabel,
  collisions = [],
  onConfirm,
  onCancel,
}: ImportFileDialogProps) {
    // 'keep-both' loses nothing.
  // never individually reviewed.
  const [onCollision, setOnCollision] = useState<CollisionMode>('keep-both');

  // A file picked on a phone is already a temp copy, so "Move" would only delete that: offer Copy alone.
  const copyOnly = (isAndroid() && !isRemoteMode()) || sources.some(isUploadedFile);
  const multiple = sources.length > 1;
  const hasCollisions = collisions.length > 0;

  // Copying a large file takes a while: the pressed button says so and nothing can be pressed again.
  // The caller closes this popup when the import is over.
  const [running, setRunning] = useState<ImportMode | null>(null);
  const confirm = (mode: ImportMode) => {
    if (running) return;
    setRunning(mode);
    onConfirm({ mode, onCollision });
  };

  // The shared popup and footer; the collision choice is the shared tab strip.
  const title = `Add ${multiple ? `${sources.length} files` : 'file'}`;
  return (
    <Dialog
      open
      onClose={onCancel}
      title={title}
      busy={running !== null}
      size="prompt"
      noScreen="Opens only after files are picked in the system file picker (Projects → + Add file)."
      footer={(
        <div className="flex flex-col gap-2">
          <Button variant="primary" className="w-full" disabled={running !== null} onClick={() => confirm('copy')}>{running === 'copy' ? 'Copying…' : 'Copy'}</Button>
          {!copyOnly && (
            <Button variant="secondary" className="w-full" disabled={running !== null} onClick={() => confirm('move')}>{running === 'move' ? 'Moving…' : 'Move'}</Button>
          )}
          <Button variant="secondary" className="w-full" disabled={running !== null} onClick={onCancel}>Cancel</Button>
        </div>
      )}
    >
      <div className={`${CARD_LEVEL_1} p-3 flex flex-col gap-3`}>
        <p className="text-sm text-fg">
          {copyOnly ? 'Copy' : 'Copy or move'} {multiple ? 'these files' : 'this file'} into{' '}
          <span className="font-medium font-mono">{destLabel}</span>?
        </p>

        {hasCollisions && (
          <div className="flex flex-col gap-2">
            <p className="text-sm text-fg-2">
              {collisions.length} file{collisions.length === 1 ? '' : 's'} already
              exist{collisions.length === 1 ? 's' : ''} in this folder:
            </p>
            {/* Name them: one choice overwrites the whole batch, so a bare count is not enough.
                Capped so a large batch cannot push the buttons off screen. */}
            <ul className="scroll-mask max-h-24 overflow-y-auto text-xs font-mono text-fg-2 flex flex-col gap-0.5">
              {collisions.slice(0, MAX_NAMED_COLLISIONS).map((name) => (
                <li key={name} className="truncate">{name}</li>
              ))}
              {collisions.length > MAX_NAMED_COLLISIONS && (
                <li className="text-fg-muted font-sans">
                  …and {collisions.length - MAX_NAMED_COLLISIONS} more
                </li>
              )}
            </ul>
            <SegmentedTabs
              aria-label="Files that already exist"
              variant="nested"
              value={onCollision}
              onChange={(id) => setOnCollision(id as CollisionMode)}
              tabs={(['replace', 'keep-both', 'skip'] as const).map((m) => ({ id: m, label: COLLISION_LABEL[m] }))}
            />
          </div>
        )}
      </div>
    </Dialog>
  );
}
