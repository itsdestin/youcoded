// The one-time "also update your other devices" bar. It takes its own room above the message box, so it never lies over a button, and waits
// while any popup or menu is open. Dismissing it loses nothing: the Devices screen says the same while it applies.
import { useState } from 'react';
import { Button, StatusStrip } from '../ui';
import { useEscStackEmpty } from '../../hooks/use-esc-close';
import { useStillToUpdate } from './update-others';

const DISMISSED = 'youcoded.told-to-update-others';
const dismissedBefore = (): boolean => { try { return !!localStorage.getItem(DISMISSED); } catch { return false; /* benign: no storage, so it shows */ } };

export default function UpdateOthersBar() {
  const text = useStillToUpdate();
  const clear = useEscStackEmpty();
  const [dismissed, setDismissed] = useState(dismissedBefore);
  if (!text || !clear || dismissed) return null;
  const dismiss = () => { try { localStorage.setItem(DISMISSED, '1'); } catch { /* benign: it shows again next time */ } setDismissed(true); };
  // The same band, wrapper and button place as the other warnings above the message box (WatchStrip, StuckStrip).
  return (
    <div className="px-2 sm:px-3 pb-1.5" data-update-others>
      <StatusStrip tone="warn" action={<Button variant="secondary" size="sm" className="shrink-0" onClick={dismiss}>Dismiss</Button>}>{text}</StatusStrip>
    </div>
  );
}
