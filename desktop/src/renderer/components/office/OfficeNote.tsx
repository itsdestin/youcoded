// What Save As, export, print or recovery last said about an open document. Good news is a quiet line that fades;
// a failure is a red box that stays until dismissed or the next try.
import { useState } from 'react';
import { Button, Callout, Tooltip } from '../ui';
import { BugReportPopup } from '../development/BugReportPopup';
import { clearNote, type OfficeSaveState } from './office-store';

/** The sentences that name no cause (main/office/office-commands.ts), so they come with Report bug and Diagnose. */
const UNKNOWN_CAUSE = /^Office couldn't (save this file|print this document|get this document ready to print|recover the unsaved changes|finish that)\.$/;

export function OfficeNote({ path, state, className = '' }: { path: string; state: OfficeSaveState; className?: string }) {
  const [reporting, setReporting] = useState<{ error: string; diagnose?: boolean } | null>(null);
  // A failed save has its own strip, with more to say.
  if (state.phase === 'failed') return null;
  const note = state.note;
  return (
    <>
      {note && state.noteFailed && (
        <Callout tone="danger" role="alert" compact className={className} onDismiss={() => clearNote(path)}
          actions={UNKNOWN_CAUSE.test(note) ? (
            <>
              <Button variant="secondary" size="sm" onClick={() => setReporting({ error: note })}>Report bug</Button>
              <Button variant="primary" size="sm" onClick={() => setReporting({ error: note, diagnose: true })}>Diagnose with the assistant</Button>
            </>
          ) : undefined}>
          {note}
        </Callout>
      )}
      {note && !state.noteFailed && (
        <Tooltip text={note}>
          <span className={`text-2xs text-fg-muted truncate ${className}`.trim()} role="status">{note}</span>
        </Tooltip>
      )}
      {reporting && <BugReportPopup open onClose={() => setReporting(null)} context={{ surface: 'Office', ...reporting }} />}
    </>
  );
}
