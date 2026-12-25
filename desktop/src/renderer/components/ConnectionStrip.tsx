// ConnectionStrip — where a phone's copy of the conversation stands: reconnecting,
// catching up, slow computer, maybe out of date, and a brief "Up to date."
// Only a phone sets these props.
import { useEffect, useRef, useState } from 'react';
import { StatusStrip, Button } from './ui';
import { isAndroid } from '../platform';
import { openTailscale, useTailscaleOff } from '../hooks/useTailscaleOff';
import { useSessionIsEmpty } from '../state/chat-context';

export type ConversationStatus = 'reconnecting' | 'restoring' | 'incomplete' | 'complete';

export interface ConnectionStripProps {
  sessionId: string;
  /** Where this phone's copy stands. Undefined / `complete` shows nothing (after a transition out of catching up, "Up to date."). */
  conversationStatus?: ConversationStatus;
  /** The connection is up but the computer is slow to answer. */
  waitingForComputer?: boolean;
  /** The conversation is being filled right now (switched to, not watched yet): while it has no content, say "catching up". */
  filling?: boolean;
  /** Asks the computer for a fresh copy — the out-of-date strip's Refresh. */
  onRefresh?: () => void;
  /** The Android app leaves its unreachable computer for the phone's own runtime. */
  onUsePhoneOnly?: () => void;
  /** The phone's own assistant dropped (not a computer): same band, wording without "your computer". */
  ownBackend?: boolean;
  /** Drawn where there is no message box (the no-chat screen): no word about a draft. */
  noDraft?: boolean;
}

/** After ~20 s of silence, say the computer may be off. "Slow" starts at 5 s, so
 *  15 s more; a reconnect's silence is of unknown length, so it waits the full 20 s. */
export const CANT_REACH_COMPUTER = "Can't reach your computer. It may be asleep or off.";
const UNREACHABLE_MESSAGE = `${CANT_REACH_COMPUTER} YouCoded will keep trying.`;
export const UNREACHABLE_AFTER_SLOW_MS = 15_000;
export const UNREACHABLE_AFTER_RECONNECTING_MS = 20_000;

export function ConnectionStrip(props: ConnectionStripProps) {
  // An unfilled chat shows the same "Catching up" as a reconnect.
  return <ConnectionBand {...props} empty={useSessionIsEmpty(props.sessionId)} />;
}

/** The band itself, for a place with no chats loaded (the saved copy, saved-chat/). */
export function ConnectionBand({ empty, conversationStatus, waitingForComputer, filling, onRefresh, onUsePhoneOnly, ownBackend, noDraft }: Omit<ConnectionStripProps, 'sessionId'> & { empty: boolean }) {
  // "Up to date" only after a transition out of restoring/incomplete, never an initial `complete`.
  const [status, setStatus] = useState<'reconnecting' | 'restoring' | 'incomplete' | 'up-to-date' | null>(null);
  const prevRef = useRef<ConversationStatus | undefined>(undefined);
  useEffect(() => {
    const prev = prevRef.current;
    prevRef.current = conversationStatus;
    if (conversationStatus === 'complete') {
      if (prev === 'restoring' || prev === 'incomplete') {
        setStatus('up-to-date');
        const t = window.setTimeout(() => setStatus(null), 2500);
        return () => window.clearTimeout(t);
      }
      setStatus(null);
      return;
    }
    setStatus(conversationStatus ?? null);
  }, [conversationStatus]);
  // "Slow" only when nothing more specific shows.
  const live = status ?? (filling && empty ? 'restoring' : waitingForComputer ? 'slow' : null);
  // Time the silence while slow or reconnecting.
  const silent = live === 'slow' || live === 'reconnecting' ? live : null;
  const [unreachable, setUnreachable] = useState(false);
  useEffect(() => {
    if (!silent) { setUnreachable(false); return undefined; }
    // Slow and reconnecting are one stretch of silence.
    const t = window.setTimeout(() => setUnreachable(true), silent === 'slow' ? UNREACHABLE_AFTER_SLOW_MS : UNREACHABLE_AFTER_RECONNECTING_MS);
    return () => window.clearTimeout(t);
  }, [silent !== null]); // eslint-disable-line react-hooks/exhaustive-deps -- slow and reconnecting share ONE clock: it restarts only when the silence ends
  const tailscaleOff = useTailscaleOff(silent !== null && !ownBackend, () => {
    // Infinity: replaces an attempt already in flight, which began with Tailscale off and would hang.
    void import('../remote-shim').then((m) => m.checkConnectionAfterWake(Infinity));
  });
  const shown = silent && !ownBackend && tailscaleOff ? 'tailscale-off' : silent && unreachable && !ownBackend ? 'unreachable' : live;
  if (!shown) return null;

  return (
    <div className="px-2 sm:px-3 pb-1.5" data-conversation-status={shown}>
      {shown === 'incomplete' ? (
        <StatusStrip
          tone="warn"
          detail="The last refresh didn’t finish, so newer messages may be missing."
          action={<Button size="sm" onClick={onRefresh}>Refresh</Button>}
        >
          This conversation may be out of date.
        </StatusStrip>
      ) : shown === 'tailscale-off' ? (
        <StatusStrip
          tone="warn"
          detail={noDraft ? 'YouCoded reconnects by itself once it’s on.' : 'Your draft is kept. YouCoded reconnects by itself once it’s on.'}
          actionBelow
          action={
            <div className="flex flex-col gap-2 w-full">
              <Button size="sm" className="w-full justify-center" onClick={openTailscale}>Open Tailscale</Button>
              {onUsePhoneOnly && isAndroid() && <Button size="sm" variant="secondary" className="w-full justify-center" onClick={onUsePhoneOnly}>Use this phone only</Button>}
            </div>
          }
        >
          Tailscale is off on this phone.
        </StatusStrip>
      ) : shown === 'unreachable' ? (
        // A computer that is off is exactly when "Use this phone only" helps.
        <StatusStrip
          tone="warn"
          actionBelow
          action={onUsePhoneOnly && isAndroid() ? <Button size="sm" variant="secondary" className="w-full justify-center" onClick={onUsePhoneOnly}>Use this phone only</Button> : undefined}
        >
          {UNREACHABLE_MESSAGE}
        </StatusStrip>
      ) : shown === 'reconnecting' ? (
        // Nothing sends on its own after a drop.
        <StatusStrip
          tone="busy"
          detail={noDraft ? undefined : 'Your draft is kept. Press Send again once you’re reconnected.'}
          // Beside the words the button squeezes them at phone width.
          actionBelow
          action={onUsePhoneOnly && isAndroid() ? <Button size="sm" variant="secondary" className="w-full justify-center" onClick={onUsePhoneOnly}>Use this phone only</Button> : undefined}
        >
          {ownBackend ? 'Reconnecting…' : 'Reconnecting to your computer…'}
        </StatusStrip>
      ) : shown === 'slow' ? (
        <StatusStrip tone="busy" detail="It's taking longer than usual to answer. Anything you send will arrive once it does.">
          Waiting for your computer…
        </StatusStrip>
      ) : shown === 'restoring' ? (
        // No draft line: the connection IS back.
        <StatusStrip tone="busy" detail="Loading the newest messages…">
          Catching up with your computer…
        </StatusStrip>
      ) : (
        <StatusStrip tone="ok">Up to date.</StatusStrip>
      )}
    </div>
  );
}
