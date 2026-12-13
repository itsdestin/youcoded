// ReportItemButton.tsx — the flag on a marketplace item's page: report the item, or hide everything its maker lists.
//
// WHY (deck iphone-app-store Q-5 "with-report", Destin 2026-12-12): Apple asks every app that shows other people's
// content for a way to report that content and to block the person behind it. Reviews already had a flag
// (ReportReviewButton.tsx, whose dialog this one follows); the items themselves had none. Reporting needs an account
// (the Worker's POST /reports/item, like review reports); hiding a maker does not (hidden-makers.ts, this device only).
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Dialog, FieldError, SettingRow, Textarea } from '../ui';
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
  const { signedIn, startSignIn, signInPending, signInError } = useAccount();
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
  const what = kind === 'theme' ? 'theme' : 'skill';
  // WHY two choices first (Destin picked "Two choices" on the report-designs deck, 2026-12-13, after calling the
  // single form "super clunky"): Report and Hide are two plain rows like Settings; Report opens its own short page.
  // With no maker to hide there is only one choice, so the dialog opens on the report page itself.
  const [page, setPage] = useState<'choose' | 'report'>(offerHide ? 'choose' : 'report');
  const done = phase.kind === 'sent' || phase.kind === 'hidden';

  return (
    // WHY the shared Dialog, not a Scrim + OverlayPanel drawn in place: this flag sits inside the item page's own
    // frosted panel, and on the iPhone a panel drawn inside it got that panel's frost laid OVER its text (build 15
    // capture: the whole dialog blurred). Dialog draws at the top of the page, like every other popup.
    <Dialog
      open
      onClose={close}
      busy={sending}
      title={page === 'report' && !done ? `Report ${name}` : name}
      onBack={page === 'report' && offerHide && !done && !sending ? () => setPage('choose') : undefined}
      size="prompt"
      noScreen="Opened from an item's flag mid-flow; ReportItemButton.test.tsx covers its states"
    >
      {done ? (
        <p role="status" aria-live="polite" className="py-4 text-sm text-fg-muted text-center">
          {phase.kind === 'sent'
            ? 'Report sent. The YouCoded team reviews every report.'
            : `Hidden. ${author}'s items no longer show in the marketplace on this device.`}
        </p>
      ) : page === 'choose' ? (
        <div className="flex flex-col gap-2">
          <SettingRow variant="nav" icon={<FlagIcon size={18} />} title={`Report this ${what}`}
            description="It's harmful, misleading or breaks the rules" onClick={() => setPage('report')} />
          <SettingRow variant="nav" icon={<EyeOffIcon />} title={`Hide everything from ${author}`}
            description="Stop seeing their items on this device" onClick={hide} />
        </div>
      ) : !signedIn ? (
        // WHY one button instead of a greyed-out form: signed out, the old dialog showed a disabled box and disabled
        // buttons with a note under them, the part Destin marked clunky. Signing in is the only thing to do here.
        <div className="flex flex-col gap-3">
          <p className="text-xs text-fg-dim">Reports go to the YouCoded team, who review every one. Sign in so they can follow up.</p>
          <Button variant="primary" size="lg" className="w-full" onClick={() => void startSignIn()} disabled={signInPending}>
            {signInPending ? 'Waiting for browser…' : 'Sign in to report'}
          </Button>
          {signInError && <FieldError as="p" size="2xs">{signInError}</FieldError>}
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          <p className="text-xs text-fg-dim">Tell the YouCoded team what is wrong. They review every report.</p>
          <Textarea
            aria-label="Reason (optional)"
            size="md"
            className="w-full"
            value={reason}
            onChange={(e) => setReason(e.target.value.slice(0, REPORT_REASON_MAX))}
            rows={3}
            maxLength={REPORT_REASON_MAX}
            placeholder="What's wrong with it? (optional)"
            disabled={sending}
          />
          {phase.kind === 'error' && <FieldError as="p" size="2xs">{phase.message}</FieldError>}
          <Button variant="danger" size="lg" className="w-full" onClick={() => void send()} disabled={sending}>
            {sending ? 'Sending…' : 'Send report'}
          </Button>
        </div>
      )}
    </Dialog>
  );
}

function EyeOffIcon() {
  return (
    <svg aria-hidden="true" width={18} height={18} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 3l18 18" />
      <path d="M10.6 5.1A10 10 0 0 1 12 5c5 0 9 5 9 7a10 10 0 0 1-2.4 3.4M6.1 6.1C4 7.5 3 10.6 3 12c0 2 4 7 9 7a9 9 0 0 0 4.3-1.1" />
    </svg>
  );
}
