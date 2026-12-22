import { useCallback, useEffect, useRef, useState } from 'react';
import { useSecondsTick } from '../hooks/useSecondsTick';
import { useOnScreen } from '../state/on-screen-context';
import { Button } from './ui';
import { plainMessage } from '../utils/ipc-error';
import { ProgressBar } from './ui/ProgressBar';
import { StatusStrip } from './ui/StatusStrip';
import type { SetupDownloadStatus } from '../../shared/first-run-types';

/**
 * The band above the message box while the model chosen at setup is downloading
 * or half-downloaded. Only for that first download: if any other model can
 * answer, main reports null.
 */

export type { SetupDownloadStatus };

/** Seconds a showing band keeps polling through null answers before hiding. */
const NULL_GRACE_READS = 3;

export function LocalModelDownloadStrip({ sessionId }: { sessionId: string | null }) {
  const [status, setStatus] = useState<SetupDownloadStatus | null>(null);

  // In every chat's message box, and each read blocks main on a file read, so:
  // read once, then poll only while a setup download is showing.
  const [polling, setPolling] = useState(true);
  const shownRef = useRef(false);
  const nullsRef = useRef(0);
  const [wake, setWake] = useState(0);
  const onScreen = useOnScreen();
  const tick = useSecondsTick(polling);
  // Frozen while not polling: useSecondsTick still returns the latest reading on
  // any re-render, which would re-run the read.
  const pollTick = useRef(tick);
  if (polling) pollTick.current = tick;
  const readKey = pollTick.current;
  const wasOnScreen = useRef(onScreen);
  useEffect(() => {
    // Re-arm in the same render as the wake, or it reads twice.
    if (onScreen && !wasOnScreen.current) { setPolling(true); setWake((w) => w + 1); }
    wasOnScreen.current = onScreen;
  }, [onScreen]);
  // A read that lands after the next one began is dropped in favour of the newer one.
  useEffect(() => {
    const read = window.claude?.firstRun?.localDownload;
    // No channel: never claim a download.
    if (typeof read !== 'function') { setPolling(false); return; }
    let alive = true;
    // sessionId is a dep only so switching chats re-reads.
    Promise.resolve(read())
      .then((s: SetupDownloadStatus | null) => {
        if (!alive) return;
        // main also answers null when its read throws, so after a showing band keep
        // polling a few more reads.
        if (!s && shownRef.current && nullsRef.current < NULL_GRACE_READS) {
          nullsRef.current += 1;
          setStatus(null);
          return;
        }
        nullsRef.current = 0;
        shownRef.current = !!s && s.state !== 'done';
        setStatus(s ?? null);
        setPolling(!!s && s.state !== 'done');
      })
      .catch(() => { /* a failed read keeps the last answer rather than flashing */ });
    return () => { alive = false; };
  }, [sessionId, readKey, wake]);

  // A refusal (no space, say) is shown: the press must not do nothing.
  const [refusal, setRefusal] = useState<string | null>(null);
  const resume = useCallback(() => {
    setRefusal(null);
    Promise.resolve(window.claude?.firstRun?.resumeLocalDownload?.())
      .catch((e: unknown) => setRefusal(plainMessage(e, 'Could not resume the download.')));
  }, []);

  if (!status || status.state === 'done') return null;

  const failedEngine = status.state === 'engine' && !!status.message;
  if (status.state === 'stopped' || failedEngine) {
    const why = refusal ?? status.message
      ?? (status.paused ? 'The download is paused, so this chat can’t answer yet.'
        : 'Setup closed before the download finished, so this chat can’t answer yet.');
    return (
      <div className="px-2 sm:px-3 pb-1.5">
        <StatusStrip
          tone="warn"
          detail={why}
          action={<Button variant="secondary" size="sm" onClick={resume}>{failedEngine ? 'Try again' : 'Resume download'}</Button>}
        >
          {status.modelLabel} {failedEngine ? 'can’t run yet' : 'isn’t downloaded yet'}
        </StatusStrip>
      </div>
    );
  }

  const verb = status.state === 'engine' ? `Installing the engine for ${status.modelLabel}` : `Downloading ${status.modelLabel}`;
  const left = status.minutesLeft == null
    ? 'Your assistant can answer once this finishes.'
    : `About ${status.minutesLeft} ${status.minutesLeft === 1 ? 'minute' : 'minutes'} left. Your assistant can answer once this finishes.`;

  return (
    <div className="px-2 sm:px-3 pb-1.5">
      <StatusStrip tone="busy" detail={left}>
        <span className="flex items-center gap-3">
          <span className="shrink-0">{verb}</span>
          <ProgressBar percent={status.percent} showLabel className="flex-1 min-w-0" aria-label={verb} />
        </span>
      </StatusStrip>
    </div>
  );
}
