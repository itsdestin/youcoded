// The "Pasted text" card, opened: the words, and the way back into the message box.
import { useEffect, useState } from 'react';
import { Button } from '../ui';
import { Dialog } from '../ui/Dialog';
import { memoWhileClosed } from '../memo-while-closed';
import { PASTED_TEXT_LABEL } from '../../../shared/pasted-text';
import { readPastedText } from '../../state/pasted-text-store';

/** Drawing megabytes of text stalls the page; the rest is still sent and still put back. */
const SHOWN_CHARS = 100_000;

interface Props {
  open: boolean;
  path: string | null;
  onClose: () => void;
  onPutBack: (path: string, text: string) => void;
}

function PastedTextDialogImpl({ open, path, onClose, onPutBack }: Props) {
  const [read, setRead] = useState<{ path: string; value: { text: string; partial: boolean } | null } | null>(null);
  useEffect(() => {
    if (!path) return;
    let stale = false;
    readPastedText(path).then(
      (value) => { if (!stale) setRead({ path, value }); },
      () => { if (!stale) setRead({ path, value: null }); },
    );
    return () => { stale = true; };
  }, [path]);

  const value = read && read.path === path ? read.value : undefined;
  const cut = !!value && (value.partial || value.text.length > SHOWN_CHARS);
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={PASTED_TEXT_LABEL}
      screen="chat/pasted-open"
      footer={(
        <div className="flex justify-end gap-2">
          <Button variant="secondary" size="sm" onClick={onClose}>Close</Button>
          <Button variant="primary" size="sm" disabled={!value || value.partial} onClick={() => { if (path && value) onPutBack(path, value.text); }}>
            Put back in message box
          </Button>
        </div>
      )}
    >
      {value === undefined ? <p className="text-sm text-fg-muted">Opening…</p>
        : value === null ? <p className="text-sm text-fg-muted">This pasted text is no longer on the computer.</p>
        : (
          <>
            <pre className="whitespace-pre-wrap break-words font-mono text-xs text-fg-2 select-text">{value.text.slice(0, SHOWN_CHARS)}</pre>
            {cut && <p className="mt-2 text-xs text-fg-muted">Only the start is shown here.</p>}
          </>
        )}
    </Dialog>
  );
}

// Always mounted beside the box, so a closed card costs a tab switch nothing.
export const PastedTextDialog = memoWhileClosed(PastedTextDialogImpl);
