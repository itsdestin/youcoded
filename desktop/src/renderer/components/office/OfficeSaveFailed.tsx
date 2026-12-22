// What a failed Office save offers: main's reason, Retry, "Save a copy…" and "Close without
// saving" (confirmed) — so a file that can never save never leaves an editor that cannot close,
// and never loses changes without the person choosing to.
import { useEffect, useState, type RefObject } from 'react';
import { Button, Dialog, ErrorState } from '../ui';
import type { EditorFrameHandle } from './EditorFrame';
import { useCopying } from './office-store';

export function OfficeSaveFailed({ path, message, frame, onCloseWithoutSaving, className = '', visible = true, retry = true }: {
  /** false when a Retry must not be offered (a restore replaced the file under unsaved typing). */
  retry?: boolean;
  /** The file this strip is for (its copy-in-progress state). */
  path: string;
  message: string;
    /** false while the Office page is hidden: no confirm may open (or hold Escape). */
  visible?: boolean;
  frame: RefObject<EditorFrameHandle | null> | { current: EditorFrameHandle | null | undefined };
  /** Runs after the person confirmed: the host closes the tab or leaves the in-place edit. */
  onCloseWithoutSaving: () => void;
  className?: string;
}) {
  // Asked, not assumed: a copy uses the same translation as the save, so after a translation
  // failure, or with no edited copy handed over, it cannot succeed.
  const [canCopy, setCanCopy] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  // All actions disabled while a copy is written, or they would race the copy's save and switch.
  const copying = useCopying(path);
  // The copy's reason outranks `message`, so it goes as soon as the save has something new to say.
  useEffect(() => setCopyError(null), [message]);
  useEffect(() => {
    let live = true;
    void frame.current?.canSaveCopy().then((ok) => { if (live) setCanCopy(ok); });
    return () => { live = false; };
  }, [frame, message]);

  const saveCopy = async () => {
    setCopyError(null);
    const r = await frame.current?.saveCopy();
    // Cancelled: nothing changes. Success: the strip says where it went (office-store copiedTo).
    if (r && !r.ok && 'message' in r) setCopyError(r.message);
  };
  const more = [
    ...(canCopy ? [{ label: 'Save a copy…', onClick: () => void saveCopy() }] : []),
    { label: 'Close without saving', onClick: () => setConfirming(true) },
  ];
  return (
    <>
      {retry
        ? <ErrorState variant="inline" className={className} message={copyError ?? message} moreActions={more} busy={copying} onRetry={() => { setCopyError(null); frame.current?.save(); }} />
                // Not ErrorState: it demands Retry, Diagnose or Report bug, and none fits a known state.
        : (
          <div className={`flex items-center gap-2 ${className}`.trim()} role="status">
            <span className="text-2xs text-fg-2 min-w-0">{copyError ?? message}</span>
            {more.map((a) => <Button key={a.label} variant="secondary" size="sm" onClick={a.onClick} disabled={copying}>{a.label}</Button>)}
          </div>
        )}
      {confirming && visible && (
        <ConfirmLoss
          title="Close without saving?"
          body="Your changes since the last save will be lost."
          action="Close"
          onCancel={() => setConfirming(false)}
          onConfirm={() => { setConfirming(false); frame.current?.discard(); onCloseWithoutSaving(); }}
        />
      )}
    </>
  );
}

/** Asked before Office throws typing away. */
export function ConfirmLoss({ title, body, action, onConfirm, onCancel }: { title: string; body: string; action: string; onConfirm: () => void; onCancel: () => void }) {
  // The app's confirm shell (<Dialog>: scrim, Esc = Cancel through the shared Esc stack).
  return (
    <Dialog
      open
      onClose={onCancel}
      title={title}
      size="prompt"
      layer={3}
      destructive
      noScreen="opens only after a real save failure or crash, which the photo build's fake host never produces"
    >
      <p className="text-sm text-fg-2 pb-4">{body}</p>
      <div className="flex gap-2 justify-end">
        <Button variant="secondary" onClick={onCancel}>Cancel</Button>
        <Button variant="danger" onClick={onConfirm}>{action}</Button>
      </div>
    </Dialog>
  );
}
