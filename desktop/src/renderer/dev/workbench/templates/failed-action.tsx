/**
 * @name Failed action
 * @kind component
 * @job Send, Download or Install failed: the notice takes the place of the buttons and what was written stays.
 * @picture component/failed-action, component/failed-action-download
 * @instead A notice above buttons that are still there, or a popup that says it failed
 * @surfaces settings/development/bug-report#failed, marketplace/detail/install#failed
 * @dont dont/failed-action
 * @approved yes
 */
import { Button, Callout, CARD_LEVEL_1, Dialog, ErrorState, SectionLabel } from '../../../components/ui';

function SendActions({ failed, details, onSend, onEdit }: { failed: boolean; details?: string; onSend: () => void; onEdit: () => void }) {
  if (failed) {
    return (
      <Callout tone="danger" role="alert" details={details} actionsPlacement="below" actions={<>
        <Button size="sm" variant="secondary" onClick={onEdit}>Edit email</Button>
        <Button size="sm" onClick={onSend}>Try again</Button>
      </>}>
        Your email wasn’t sent. Your draft is still here.
      </Callout>
    );
  }
  return (
    <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2">
      <Button variant="secondary" onClick={onEdit}>Edit email</Button>
      <Button onClick={onSend}>Send email</Button>
    </div>
  );
}

export function ReviewEmailPopup({ failed, details, onSend, onEdit, onClose }: { failed: boolean; details?: string; onSend: () => void; onEdit: () => void; onClose: () => void }) {
  return (
    <Dialog open onClose={onClose} title="Review email" size="document" screen="component/failed-action"
      footer={<SendActions failed={failed} details={details} onSend={onSend} onEdit={onEdit} />}>
      <section>
        <SectionLabel className="mb-2">Your email</SectionLabel>
        <div className={`${CARD_LEVEL_1} p-3 space-y-1.5`}>
          <div className="text-sm font-medium text-fg">Notes from Tuesday’s meeting</div>
          <p className="text-xs text-fg-2 leading-relaxed">Hi Maya, here are the three decisions we made and who is doing what. Could you check the dates before Friday?</p>
          <p className="text-2xs text-fg-muted pt-1">To maya@example.com</p>
        </div>
      </section>
    </Dialog>
  );
}

/** The same swap for one button inside a card. */
export function DownloadAction({ failed, details, onDownload }: { failed: boolean; details?: string; onDownload: () => void }) {
  if (failed) return <ErrorState message="Amber couldn’t be downloaded." details={details} onRetry={onDownload} />;
  return <Button className="w-full" onClick={onDownload}>Download (82 MB)</Button>;
}
