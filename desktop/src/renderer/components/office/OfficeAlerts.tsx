// Alerts shown outside the Office page, which may be closed and kept invisible:
//   · a quit (or last window's close) refused for unsaved files: their list (UnsavedBeforeQuit);
//   · a tab closed while the page was hidden could not save, so it came back: a toast says so.
// reach its recovery journal as they are made, so a closing window never has to wait on its saves.)
import { useEffect } from 'react';
import { announce } from '../../utils/announce';
import { clearCloseFailed, setOfficeReviewer, useOfficeAlerts, watchUnsavedPrompt } from './office-store';
import { UnsavedBeforeQuit } from '../UnsavedBeforeQuit';

export function OfficeAlerts({ onReview }: { onReview: (path: string) => void }) {
  const { closeFailed } = useOfficeAlerts();
  // Main's refused-quit prompt reaches every window, whether or not it ever opened Office.
  useEffect(() => { watchUnsavedPrompt(); }, []);
  useEffect(() => { setOfficeReviewer(onReview); }, [onReview]);
  // The notice stays until closed and queues behind others; cleared at once so the store never
  // holds a notice the floating list already owns.
  useEffect(() => {
    if (!closeFailed) return;
    const path = closeFailed;
    clearCloseFailed();
    announce(`Office couldn't save ${path.split(/[\\/]/).pop()}.`, { action: { label: 'Open Office', onClick: () => onReview(path) }, untilClosed: true, tone: 'error' });
  }, [closeFailed, onReview]);
  return (
    <>
      <UnsavedBeforeQuit />
    </>
  );
}
