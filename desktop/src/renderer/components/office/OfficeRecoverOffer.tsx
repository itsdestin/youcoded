// Edits kept from last time for a file that has since changed outside Office. A choice, not an
// automatic replay, which would overwrite that change: Recover reopens with the kept edits (the
// file as it is stays in Versions), Discard drops them.
import { useState, type RefObject } from 'react';
import { Button } from '../ui';
import type { EditorFrameHandle } from './EditorFrame';
import { useRecoverOffer } from './office-store';
import { ConfirmLoss } from './OfficeSaveFailed';

export function OfficeRecoverOffer({ path, frame, className = '', visible = true }: {
  path: string;
  /** false while the Office page is hidden: no confirm may show (or hold Escape). */
  visible?: boolean;
  frame: RefObject<EditorFrameHandle | null> | { current: EditorFrameHandle | null | undefined };
  className?: string;
}) {
  const offered = useRecoverOffer(path);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  if (!offered) return null;
  const answer = (recover: boolean) => {
    setBusy(true);
    void frame.current?.answerRecoverOffer(recover).finally(() => setBusy(false));
  };
  return (
    <div className={`flex items-center gap-2 ${className}`.trim()} role="status">
      <span className="text-2xs text-fg-2 min-w-0">Unsaved changes from last time were kept, but this file has changed since.</span>
      <Button variant="primary" size="sm" disabled={busy} onClick={() => answer(true)}>Recover unsaved changes</Button>
      <Button variant="secondary" size="sm" disabled={busy} onClick={() => setConfirming(true)}>Discard</Button>
      {confirming && visible && (
        <ConfirmLoss
          title="Discard unsaved changes?"
          body="The changes kept from last time will be deleted."
          action="Discard"
          onCancel={() => setConfirming(false)}
          onConfirm={() => { setConfirming(false); answer(false); }}
        />
      )}
    </div>
  );
}
