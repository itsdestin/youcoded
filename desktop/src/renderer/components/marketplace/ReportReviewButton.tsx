// ReportReviewButton.tsx
// Small flag-icon button on each review row. Clicking opens a confirmation dialog
// with an optional reason textarea, then submits to /reports via the marketplace API.
//
// Props:
//   ratingUserId   — the user_id of the review being reported
//   pluginId       — the plugin the review belongs to
//   reviewerLogin  — display name used in aria-label (falls back to "reviewer")
//
// Behavior:
//   - Signed out:   tooltip on click; no API call (same pattern as LikeButton)
//   - Signed in:    opens confirmation dialog (the shared Dialog, layer 2)
//   - Submit flow:
//       ok:true     → "Report submitted" shown in-place ~2s, then dialog closes
//       ok:false 429 → inline rate-limit message, dialog stays open
//       other error → inline "Couldn't submit report", dialog stays open
//       exception   → same as other errors (non-blocking per plan)
//   - cancelledRef guards any setState after async awaits against unmount races

import React, {
  useState,
  useRef,
  useEffect,
  useCallback,
} from 'react';
import { Button, Dialog, FieldError, Textarea } from '../ui';
// WHY the item flag's icon: this file's own filled path drew a bare triangle that read as "play" on the iPhone.
import { FlagIcon } from './ReportItemButton';
import { useAccount } from '../../state/account-context';
import { REPORT_REASON_MAX } from '../../state/marketplace-constants';
import { Tooltip } from '../ui';

// ── Mini local toast (same pattern as LikeButton) ─────────────────────────────

function useLocalToast() {
  const [message, setMessage] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showToast = useCallback((msg: string) => {
    if (timerRef.current) clearTimeout(timerRef.current);
    setMessage(msg);
    timerRef.current = setTimeout(() => setMessage(null), 3000);
  }, []);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  return { toastMessage: message, showToast };
}

// ── Confirmation dialog ───────────────────────────────────────────────────────

type DialogState =
  | { phase: 'idle' }
  | { phase: 'submitting' }
  | { phase: 'success' }
  | { phase: 'error'; message: string };

interface ReportDialogProps {
  reviewerLogin?: string;
  onClose(): void;
  onSubmit(reason: string): Promise<void>;
}

function ReportDialog({ reviewerLogin, onClose, onSubmit }: ReportDialogProps) {
  const [reason, setReason] = useState('');
  const [dialogState, setDialogState] = useState<DialogState>({ phase: 'idle' });

  // cancelledRef — guard setState after async awaits against unmount races
  const cancelledRef = useRef(false);
  useEffect(() => {
    cancelledRef.current = false;
    return () => { cancelledRef.current = true; };
  }, []);

  // successTimerRef — stores the auto-close timer handle so we can clear it on unmount.
  // Prevents the "Can't perform a React state update on an unmounted component" leak
  // if the user navigates away during the 2s success display window.
  const successTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    return () => {
      if (successTimerRef.current) clearTimeout(successTimerRef.current);
    };
  }, []);

  const handleSubmit = useCallback(async () => {
    if (dialogState.phase === 'submitting') return;
    setDialogState({ phase: 'submitting' });

    try {
      await onSubmit(reason.trim());

      if (cancelledRef.current) return;

      // Success: show confirmation briefly, then close.
      // Store the timer in a ref so cleanup can cancel it on unmount.
      setDialogState({ phase: 'success' });
      successTimerRef.current = setTimeout(() => {
        successTimerRef.current = null;
        if (!cancelledRef.current) onClose();
      }, 2000);
    } catch (err: unknown) {
      if (cancelledRef.current) return;
      // onSubmit re-throws specific error messages for 429 vs generic
      const msg = err instanceof Error ? err.message : "Couldn't submit report";
      setDialogState({ phase: 'error', message: msg });
    }
  }, [dialogState.phase, reason, onSubmit, onClose]);

  const inFlight = dialogState.phase === 'submitting';
  const displayName = reviewerLogin ?? 'reviewer';

  return (
    // WHY the shared Dialog (busy while sending blocks the ✕, Escape and outside clicks, as before): drawn in place
    // inside the item page's frosted panel, the iPhone laid that panel's frost over this dialog's text.
    <Dialog
      open
      onClose={onClose}
      busy={inFlight}
      title="Report this review?"
      size="prompt"
      noScreen="Opened from a review's flag mid-flow; ReportReviewButton tests cover its states"
    >
        {/* Success state */}
        {dialogState.phase === 'success' ? (
          <div className="py-4 flex flex-col items-center gap-2">
            <p role="status" aria-live="polite" className="text-sm text-fg-muted text-center">
              Report submitted. Thank you for helping keep the marketplace clean.
            </p>
          </div>
        ) : (
          <div className="flex flex-col gap-4">
            {/* Body copy */}
            <p className="text-xs text-fg-dim">
              Reports help keep the marketplace clean. Abusive reports may restrict your account.
            </p>

            {/* Optional reason textarea */}
            <div>
              <label
                htmlFor="report-reason"
                className="block text-xs font-medium text-fg-muted mb-1"
              >
                Reason <span className="text-fg-muted">(optional)</span>
              </label>
              {/* Change 42: onto the shared FIELD surface. The hand-rolled
                  disabled:opacity-60 is dropped in favour of the primitive's own
                  disabled treatment (opacity-50 + not-allowed cursor), so the
                  mid-submit dim matches every other disabled field in the app.
                  Report button stays in the footer row below — not an InputGroup. */}
              <Textarea
                id="report-reason"
                size="md"
                className="w-full"
                value={reason}
                onChange={e => setReason(e.target.value.slice(0, REPORT_REASON_MAX))}
                rows={3}
                maxLength={REPORT_REASON_MAX}
                placeholder={`Why are you reporting ${displayName}'s review?`}
                disabled={inFlight}
              />
              {/* Character counter — shows remaining when text is present */}
              {reason.length > 0 && (
                <p className="text-right text-3xs text-fg-muted mt-0.5">
                  {reason.length}/{REPORT_REASON_MAX}
                </p>
              )}
            </div>

            {/* Inline error message — WHY FieldError, not a hand-rolled
                text-destructive-fg line (guide: no red/coloured body text
                for messages). */}
            {dialogState.phase === 'error' && (
              <FieldError as="p" size="2xs" className="-mt-1">
                {dialogState.message}
              </FieldError>
            )}

            {/* Action row */}
            <div className="flex justify-end gap-2">
              {/* WHY outlined (guide: secondary actions are outlined, never
                  bare text): was a hand-rolled text-fg-muted button. */}
              <Button variant="secondary" size="lg" onClick={onClose} disabled={inFlight}>
                Cancel
              </Button>
              {/* danger-outline replaces the hand-rolled var(--destructive) border/text/hover
                  trio — same intent (signal severity from the theme token, no hex), now
                  spelled once in the primitive. */}
              <Button
                variant="danger-outline"
                size="lg"
                onClick={() => void handleSubmit()}
                disabled={inFlight}
                aria-disabled={inFlight}
                className="py-1.5"
              >
                {inFlight ? 'Submitting…' : 'Report review'}
              </Button>
            </div>
          </div>
        )}
    </Dialog>
  );
}

// ── ReportReviewButton ────────────────────────────────────────────────────────

interface ReportReviewButtonProps {
  ratingUserId: string;
  pluginId: string;
  reviewerLogin?: string;
}

export default function ReportReviewButton({
  ratingUserId,
  pluginId,
  reviewerLogin,
}: ReportReviewButtonProps) {
  const { signedIn } = useAccount();
  const [dialogOpen, setDialogOpen] = useState(false);
  const { toastMessage, showToast } = useLocalToast();

  const handleButtonClick = useCallback((e: React.MouseEvent) => {
    // Prevent the click from bubbling up to any parent card click handlers
    e.stopPropagation();

    if (!signedIn) {
      showToast('Sign in to report reviews');
      return;
    }

    setDialogOpen(true);
  }, [signedIn, showToast]);

  // onSubmit is called by ReportDialog — throws specific error messages for dialog to display
  const handleSubmit = useCallback(async (reason: string) => {
    let res: Awaited<ReturnType<typeof window.claude.marketplaceApi.report>>;
    try {
      res = await window.claude.marketplaceApi.report({
        rating_user_id: ratingUserId,
        rating_plugin_id: pluginId,
        reason: reason || undefined,
      });
    } catch (err) {
      // Network/unexpected error — non-blocking per plan; surface as generic message
      console.error('[ReportReviewButton] network error:', err);
      throw new Error("Couldn't submit report");
    }

    if (res.ok) {
      // Success — let ReportDialog handle the confirmation display
      return;
    }

    if (res.status === 429) {
      throw new Error("You've reported too many reviews — try again later");
    } else if (res.status === 401) {
      // Signed-out edge case — shouldn't reach here since we gate on signedIn
      throw new Error("Couldn't submit report");
    } else {
      // Other error — non-blocking, log it
      console.error('[ReportReviewButton] report error:', res);
      throw new Error("Couldn't submit report");
    }
  }, [ratingUserId, pluginId]);

  const ariaLabel = `Report review by ${reviewerLogin ?? 'reviewer'}`;

  return (
    <div className="relative">
      <Tooltip text={signedIn ? 'Report review' : 'Sign in to report reviews'}>
        <button
          onClick={handleButtonClick}
          aria-label={ariaLabel}
          // Subtle flag icon: normally dim, shifts toward destructive color on hover
          // Uses --destructive token so theme drives the warning hue, not a hardcoded hex
          className="p-1 rounded text-fg-faint hover:text-[color:var(--destructive,theme(colors.red.400))] transition-colors"
        >
          <FlagIcon size={12} />
        </button>
      </Tooltip>

      {/* Inline toast — shown briefly when clicking while signed out */}
      {toastMessage && (
        <div
          role="status"
          aria-live="polite"
          className="absolute bottom-full right-0 mb-1 whitespace-nowrap px-2 py-1 rounded-md bg-panel border border-edge text-3xs text-fg shadow-md"
          // zIndex 62 = one above CONTENT_Z[2] (61, L2 content). Ephemeral
          // position:absolute sibling anchored beside the button — not a full
          // overlay surface so we don't use the layer primitives here.
          style={{ zIndex: 62 }}
        >
          {toastMessage}
        </div>
      )}

      {/* Confirmation dialog — rendered via portal-like pattern using fixed positioning */}
      {dialogOpen && (
        <ReportDialog
          reviewerLogin={reviewerLogin}
          onClose={() => setDialogOpen(false)}
          onSubmit={handleSubmit}
        />
      )}
    </div>
  );
}
