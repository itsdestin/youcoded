// The flag on a marketplace item's page: report it, or hide everything its maker lists (app
// store rule). Reporting needs an account; hiding is local (hidden-makers.ts).
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Dialog, FieldError, SettingRow, Textarea } from '../ui';
import { useAccount } from '../../state/account-context';
import { REPORT_REASON_MAX } from '../../state/marketplace-constants';
import { hideMaker } from '../../state/hidden-makers';

// Pole and flag: a filled pennant read as "play".
function FlagIcon({ size = 16 }: { size?: number }) {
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
  /** Plugin id or theme slug. */
  itemId: string;
  name: string;
  /** Hide is not offered for YouCoded's own items. */
  author?: string;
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
  const { signedIn, startSignIn, cancelSignIn, signInPending, signInError } = useAccount();
  const [reason, setReason] = useState('');
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });
  const gone = useRef(false);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { gone.current = true; if (closeTimer.current) clearTimeout(closeTimer.current); }, []);

  const sending = phase.kind === 'sending';
  // Hide only after the confirmation closes: hiding at once removed the item under the dialog.
  const hidePending = useRef(false);
  const finish = useCallback(() => {
    onClose();
    if (hidePending.current && author) { hidePending.current = false; onHidden?.(); hideMaker(author); }
  }, [onClose, onHidden, author]);
  const close = useCallback(() => { if (!sending) finish(); }, [sending, finish]);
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
    // Only the hourly limit has a known meaning.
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
  // With no maker to hide, open straight on the report page.
  const [page, setPage] = useState<'choose' | 'report'>(offerHide ? 'choose' : 'report');
  const done = phase.kind === 'sent' || phase.kind === 'hidden';

  return (
    // Dialog draws at the top of the page; drawn inside the item's frosted panel it blurs on iPhone.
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
        <div className="flex flex-col gap-3">
          <p className="text-xs text-fg-dim">Reports go to the YouCoded team, who review every one. Sign in so they can follow up — it needs a free GitHub account.</p>
          <Button variant="primary" size="lg" className="w-full" onClick={() => void startSignIn()} disabled={signInPending}>
            {signInPending ? 'Waiting for browser…' : 'Sign in to report'}
          </Button>
          {signInPending && <Button variant="secondary" className="w-full" onClick={cancelSignIn}>Cancel</Button>}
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
