// The chat's error box when part of it could not be written to disk (YouCoded's engine): without it the chat looks
// saved and is missing messages on reopen. The system's own words sit under Details; no cause is guessed.
import { useState } from 'react';
import { Button } from './ui';
import { ChatNoticeBubble } from './ChatNoticeBubble';
import { BugReportPopup } from './development/BugReportPopup';

export function NotSavedNotice({ error }: { error: string }) {
  const [reporting, setReporting] = useState(false);
  return (
    <>
      <ChatNoticeBubble tone="danger" line="This chat couldn't be saved to this computer." details={error}
        buttons={<Button size="sm" variant="primary" onClick={() => setReporting(true)}>Report bug</Button>} />
      <BugReportPopup open={reporting} onClose={() => setReporting(false)} context={{ surface: 'Chat', error }} />
    </>
  );
}
