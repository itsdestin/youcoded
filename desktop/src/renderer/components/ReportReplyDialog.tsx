// Report a reply the assistant gave (Google Play requires it inside the app). Opened from the reply's
// press-and-hold menu; needs no account, so it works for everyone who can chat.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Callout, Dialog, FieldError, Textarea } from './ui';
import { MARKETPLACE_API_HOST } from '../state/marketplace-api-client';
import { REPORT_REASON_MAX } from '../state/marketplace-constants';

/** The server refuses more (AI_REPLY_MAX in the marketplace Worker). */
export const REPORT_REPLY_MAX = 4000;

type Phase = { kind: 'idle' } | { kind: 'sending' } | { kind: 'sent' } | { kind: 'error'; message: string };

export function ReportReplyDialog({ reply, onClose }: { reply: string; onClose: () => void }) {
  const [reason, setReason] = useState('');
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const gone = useRef(false);
  useEffect(() => { gone.current = false; return () => { gone.current = true; if (timer.current) clearTimeout(timer.current); }; }, []);
  const sending = phase.kind === 'sending';
  const text = reply.slice(0, REPORT_REPLY_MAX);

  const send = useCallback(async () => {
    setPhase({ kind: 'sending' });
    let status = 0;
    try {
      // Straight from the page: through the backend, a phone paired with an older computer could not send it.
      const res = await fetch(`${MARKETPLACE_API_HOST}/reports/ai-reply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reply: text, reason: reason.trim() || undefined }),
        signal: AbortSignal.timeout(15_000),
      });
      status = res.status;
    } catch { /* benign: status 0 shows the plain "couldn't send" line below */ }
    if (gone.current) return;
    if (status === 200) {
      setPhase({ kind: 'sent' });
      timer.current = setTimeout(onClose, 2000);
      return;
    }
    setPhase({ kind: 'error', message: status === 429 ? 'Too many reports right now. Try again later.' : "Couldn't send the report. Try again." });
  }, [text, reason, onClose]);

  return (
    <Dialog open onClose={onClose} busy={sending} title="Report this reply" size="prompt" screen="chat/report-reply">
      {phase.kind === 'sent' ? (
        <p role="status" aria-live="polite" className="py-4 text-sm text-fg-muted text-center">Report sent. The YouCoded team reviews every report.</p>
      ) : (
        <div className="flex flex-col gap-3">
          <Callout compact>Only this reply and your note are sent to the YouCoded team, without your name or the rest of the chat.</Callout>
          <div className="rounded-lg bg-inset overflow-hidden">
            <div className="scroll-mask max-h-40 overflow-y-auto px-3 py-2 text-xs text-fg-dim whitespace-pre-wrap break-words" aria-label="The reply being reported" role="region" tabIndex={0}>{text}</div>
          </div>
          <Textarea
            aria-label="What's wrong with it? (optional)"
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
