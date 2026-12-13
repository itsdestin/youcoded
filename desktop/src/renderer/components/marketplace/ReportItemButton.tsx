// ReportItemButton.tsx — the flag on a marketplace item's page: report the item, or hide everything its maker lists.
//
// WHY (deck iphone-app-store Q-5 "with-report", Destin 2026-12-12): Apple asks every app that shows other people's
// content for a way to report that content and to block the person behind it. Reviews already had a flag
// (ReportReviewButton.tsx, whose dialog this one follows); the items themselves had none. Reporting needs an account
// (the Worker's POST /reports/item, like review reports); hiding a maker does not (hidden-makers.ts, this device only).
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Dialog, FieldError, Textarea } from '../ui';
import { useAccount } from '../../state/account-context';
import { REPORT_REASON_MAX } from '../../state/marketplace-constants';
import { hideMaker } from '../../state/hidden-makers';

// WHY drawn as pole + waving flag (stroke, like the share and star beside it): the path first copied from
// ReportReviewButton fills to a bare triangle, which read as a "play" button on the iPhone (build 15 capture).
export function FlagIcon({ size = 16 }: { size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
      <path d="M5 21V4" />
      <path d="M5 4h11l-2 4 2 4H5" />
    </svg>
  );
}

type Phase = { kind: 'idle' } | { kind: 'sending' } | { kind: 'sent' } | { kind: 'hidden' } | { kind: 'error'; message: string };

export interface ReportItemButtonProps {
  kind: 'plugin' | 'theme';
  /** The catalog id (plugins) or slug (themes): what the Worker files the report under. */
  itemId: string;
  name: string;
  /** The listed maker; the hide choice is offered only when there is one, and never for YouCoded's own items. */
  author?: string;
  /** Closes the page this flag sits on. Called when a hide takes effect, because that page's item is about to vanish. */
  onHidden?: () => void;
}

export default function ReportItemButton({ kind, itemId, name, author, onHidden }: ReportItemButtonProps) {
  const [open, setOpen] = useState(false);
  const label = `Report ${name}`;
  return (
    <>
      <Button variant="ghost" size="icon" aria-label={label} title={label} onClick={() => setOpen(true)}>
        <FlagIcon />
      </Button>
      {open && <ReportItemDialog kind={kind} itemId={itemId} name={name} author={author} onHidden={onHidden} onClose={() => setOpen(false)} />}
    </>
  );
}

function ReportItemDialog({ kind, itemId, name, author, onHidden, onClose }: ReportItemButtonProps & { onClose(): void }) {
  const { signedIn } = useAccount();
  const [reason, setReason] = useState('');
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });
  const gone = useRef(false);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { gone.current = true; if (closeTimer.current) clearTimeout(closeTimer.current); }, []);

  const sending = phase.kind === 'sending';
  // WHY the hide waits for the dialog to close (fresh review F2): hiding at once removed this item from the
  // marketplace lists while its own page was still open, so the page swapped to "not found" under the dialog and
  // the confirmation was never seen. Now the confirmation shows first; on close the item's page closes too
  // (onHidden), then the maker is hidden, in the same update, so the person lands back on the list.
  const hidePending = useRef(false);
  const finish = useCallback(() => {
    onClose();
    if (hidePending.current && author) { hidePending.current = false; onHidden?.(); hideMaker(author); }
  }, [onClose, onHidden, author]);
  const close = useCallback(() => { if (!sending) finish(); }, [sending, finish]);
  // The confirmation stays a moment so it is read, then the dialog closes by itself.
  const closeSoon = useCallback(() => { closeTimer.current = setTimeout(() => { if (!gone.current) finish(); }, 2000); }, [finish]);

  const send = useCallback(async () => {
    if (sending) return;
    setPhase({ kind: 'sending' });
    let res: { ok: boolean; status?: number } | undefined;
    try {
      res = await window.claude.marketplaceApi.reportItem({ item_kind: kind, item_id: itemId, reason: reason.trim() || undefined });
    } catch { res = undefined; }
    if (gone.current) return;
    if (res?.ok) { setPhase({ kind: 'sent' }); closeSoon(); return; }
    // Never invent a cause: the only failure with a known meaning is the hourly limit.
    setPhase({ kind: 'error', message: res?.status === 429 ? "You've sent a lot of reports this hour. Try again later." : "Couldn't send the report. Try again." });
  }, [sending, kind, itemId, reason, closeSoon]);

  const hide = useCallback(() => {
    if (!author) return;
    hidePending.current = true;
    setPhase({ kind: 'hidden' });
    closeSoon();
  }, [author, closeSoon]);

  const offerHide = !!author && author.trim().toLowerCase() !== 'youcoded';
  const what = kind === 'theme' ? 'theme' : 'item';

  return (
    // WHY the shared Dialog, not a Scrim + OverlayPanel drawn in place: this flag sits inside the item page's own
    // frosted panel, and on the iPhone a panel drawn inside it got that panel's frost laid OVER its text (build 15
    // capture: the whole dialog blurred). Dialog draws at the top of the page, like every other popup.
    <Dialog
      open
      onClose={close}
      busy={sending}
      title={`Report ${name}?`}
      size="prompt"
      noScreen="Opened from an item's flag mid-flow; ReportItemButton.test.tsx covers its states"
    >
        {phase.kind === 'sent' || phase.kind === 'hidden' ? (
          <p role="status" aria-live="polite" className="py-4 text-sm text-fg-muted text-center">
            {phase.kind === 'sent'
              ? 'Report sent. The YouCoded team reviews every report.'
              : `Hidden. ${author}'s items no longer show in the marketplace on this device.`}
          </p>
        ) : (
          <div className="flex flex-col gap-4">
            <p className="text-xs text-fg-dim">
              Tell the YouCoded team if this {what} is harmful, misleading or breaks the rules. The team reviews every report.
            </p>
            <div>
              <label htmlFor="report-item-reason" className="block text-xs font-medium text-fg-muted mb-1">
                Reason <span className="text-fg-muted">(optional)</span>
              </label>
              <Textarea
                id="report-item-reason"
                size="md"
                className="w-full"
                value={reason}
                onChange={(e) => setReason(e.target.value.slice(0, REPORT_REASON_MAX))}
                rows={3}
                maxLength={REPORT_REASON_MAX}
                placeholder="What's wrong with it?"
                disabled={sending || !signedIn}
              />
            </div>
            {!signedIn && <p className="text-xs text-fg-dim -mt-2">Sign in to send a report.</p>}
            {phase.kind === 'error' && <FieldError as="p" size="2xs" className="-mt-1">{phase.message}</FieldError>}
            <div className="flex justify-end gap-2">
              <Button variant="secondary" size="lg" onClick={close} disabled={sending}>Cancel</Button>
              <Button variant="danger-outline" size="lg" onClick={() => void send()} disabled={sending || !signedIn}>
                {sending ? 'Sending…' : 'Report'}
              </Button>
            </div>
            {offerHide && (
              <div className="border-t border-edge-dim pt-4 flex flex-col gap-2">
                <p className="text-xs text-fg-dim">Don't want to see anything else from {author}?</p>
                <Button variant="secondary" size="lg" onClick={hide} disabled={sending}>Hide everything from {author}</Button>
              </div>
            )}
          </div>
        )}
    </Dialog>
  );
}
