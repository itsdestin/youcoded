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
      {/* The shared notice box with buttons inside: status colour in words and underlined-text buttons are both
          against the guide. The outlined choices come first, keeping your version (the save) filled last. */}
      <div className="px-3 py-2 shrink-0">
        <Callout tone="warning" actions={<>
          <Button size="sm" variant="secondary" onClick={() => setShowDiff((v) => !v)}>{showDiff ? 'Hide diff' : 'View diff'}</Button>
          <Button size="sm" variant="secondary" onClick={onUseDisk}>Use disk version</Button>
          <Button size="sm" onClick={onKeepMine}>Keep mine</Button>
        </>}>
          This file changed on disk while you were editing.
        </Callout>
      </div>
      {/* Direction disk → draft: what "Keep mine" would change on disk. */}
      {showDiff && (
        // WHY the bottom line on an outer box: the diff's scroll fade is a mask and would fade the line with it.
        <div className="border-b border-edge shrink-0 max-h-[40%] flex flex-col">
          <div className="scroll-mask overflow-auto min-h-0 p-2">
            <SectionLabel className="mb-1">What keeping yours changes (disk → your draft)</SectionLabel>
            {/* fill: this box already scrolls; without it the diff stacks a second scrollbar inside. */}
            <UnifiedDiff oldStr={disk} newStr={draft} fill />
          </div>
        </div>
      )}
    </>
  );
}
