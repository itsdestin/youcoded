// A file whose bytes arrived but whose viewer cannot read them. Always leaves a way out: the
// computer's own app on a desktop, a download on a phone.
import { useContext, useState } from 'react';
import { ChatOriginContext } from '../../utils/chat-shell';
import { getCapabilities } from '../../platform';
import { Button, ErrorState } from '../ui';
import { BugReportPopup, type ReportContext } from '../development/BugReportPopup';
import { openFile } from '../../utils/open-file';
import { canDownload, canShare, downloadFile, shareFile } from './download-file';
import { CenterNote } from './BinaryContent';

export function UnreadableFile({ absolutePath, message, unknownCause }: {
  absolutePath: string;
  message: string;
  /** The reader's own error text, when no cause is known: offers Report bug and Diagnose. */
  unknownCause?: string;
}) {
  const [report, setReport] = useState<ReportContext | null>(null);
  const chat = useContext(ChatOriginContext);
  const waysOut = getCapabilities().openInOs
    ? [{ label: 'Open in default app', onClick: () => openFile(absolutePath, 'open the file', chat) }]
    : [
        ...(canDownload() ? [{ label: 'Download', onClick: () => { void downloadFile(absolutePath); } }] : []),
        ...(canShare() ? [{ label: 'Share', onClick: () => { void shareFile(absolutePath); } }] : []),
      ];

  // A known cause answers the same way every time: no Try again, just the way out.
  if (unknownCause === undefined) {
    return (
      <CenterNote>
        <div className="flex flex-col items-center gap-3">
          <span>{message}</span>
          {waysOut.map((w) => <Button key={w.label} size="sm" onClick={w.onClick}>{w.label}</Button>)}
        </div>
      </CenterNote>
    );
  }
  const context: ReportContext = { surface: 'File preview', error: unknownCause };
  return (
    <div className="p-4">
      <ErrorState
        title={message}
        explainer="Something went wrong while reading this file."
        onReportBug={() => setReport(context)}
        onDiagnose={() => setReport({ ...context, diagnose: true })}
        moreActions={waysOut.length ? waysOut : undefined}
        details={unknownCause}
      />
      <BugReportPopup open={!!report} onClose={() => setReport(null)} context={report ?? undefined} />
    </div>
  );
}
