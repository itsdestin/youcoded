// Shown by a text editor when the file changed on disk under an unsaved draft: keep the draft, take the disk
// version, or look at the diff first.
import { useState } from 'react';
import { UnifiedDiff } from '../diff/UnifiedDiff';
import { Button, Callout, SectionLabel } from '../ui';

export function DiskConflictNotice({ disk, draft, onUseDisk, onKeepMine }: {
  disk: string; draft: string; onUseDisk: () => void; onKeepMine: () => void;
}) {
  const [showDiff, setShowDiff] = useState(false);
  return (
    <>
      {/* Outlined choices first; keeping your version (the save) filled last. */}
      <div className="px-3 py-2 shrink-0">
        <Callout tone="warning" actions={<>
          <Button size="sm" variant="secondary" onClick={() => setShowDiff((v) => !v)}>{showDiff ? 'Hide changes' : 'View changes'}</Button>
          <Button size="sm" variant="secondary" onClick={onUseDisk}>Use the saved file</Button>
          <Button size="sm" onClick={onKeepMine}>Keep mine</Button>
        </>}>
          This file changed on disk while you were editing.
        </Callout>
      </div>
      {/* Direction disk → draft: what "Keep mine" would change on disk. */}
      {showDiff && (
        // The bottom line sits on an outer box: the diff's scroll-fade mask would fade it too.
        <div className="border-b border-edge shrink-0 max-h-[40%] flex flex-col">
          <div className="scroll-mask overflow-auto min-h-0 p-2">
            <SectionLabel className="mb-1">What keeping yours changes (saved file → your version)</SectionLabel>
            {/* fill: this box already scrolls; without it the diff stacks a second scrollbar inside. */}
            <UnifiedDiff oldStr={disk} newStr={draft} fill />
          </div>
        </div>
      )}
    </>
  );
}
