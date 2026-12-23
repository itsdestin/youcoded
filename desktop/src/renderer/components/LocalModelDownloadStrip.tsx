import { useCallback, useEffect, useRef, useState } from 'react';
import { useSecondsTick } from '../hooks/useSecondsTick';
import { useOnScreen } from '../state/on-screen-context';
import { plainMessage } from '../utils/ipc-error';
import { announceFailed } from '../utils/announce';
import { Button } from './ui';
import { ProgressBar } from './ui/ProgressBar';
import { StatusStrip } from './ui/StatusStrip';
import { useHoldGuide } from './guide/guide-hold';
import { cancelAndWait } from './local-model-fit';
import type { SetupDownloadStatus } from '../../shared/first-run-types';

/**
 * The band above the message box while the model chosen at setup is downloading
 * or half-downloaded. Only for that first download: if any other model can
 * answer, main reports null.
 */

export type { SetupDownloadStatus };

/** Seconds a showing band keeps polling through null answers before hiding. */
const NULL_GRACE_READS = 3;
const READY_MS = 8000;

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
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (!ready) return;
    const t = setTimeout(() => setReady(false), READY_MS);
    return () => clearTimeout(t);
  }, [ready]);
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
        // Only a band that showed the download says it finished.
        if (s?.state === 'done' && shownRef.current) setReady(true);
        shownRef.current = !!s && s.state !== 'done';
        setStatus(s ?? null);
        setPolling(!!s && s.state !== 'done');
      })
      .catch(() => { /* a failed read keeps the last answer rather than flashing */ });
    return () => { alive = false; };
  }, [sessionId, readKey, wake]);

  const [refusal, setRefusal] = useState<string | null>(null);
  const resume = useCallback(() => {
    setRefusal(null);
    window.claude?.firstRun?.resumeLocalDownload?.()?.catch((e: unknown) => setRefusal(plainMessage(e, 'The download did not resume.')));
  }, []);

  // Which download the person is being asked about cancelling.
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const cancel = useCallback(async (downloadId: string | undefined, modelId: string) => {
    setConfirmingId(null);
    try {
      if (downloadId) await cancelAndWait(downloadId);
      await window.claude.models.delete(modelId, undefined);
    } catch (e) { announceFailed('cancel the download', e); }
  }, []);

  // On the welcome screen the buddy's tip sits over this band's button, so tips wait (in a chat they clear it).
  const onWelcome = sessionId === null && !!status && status.state !== 'done';
  useHoldGuide(onWelcome, 'tips');
  // The tour stays, docked at the top, off this band's buttons.
  useHoldGuide(onWelcome, 'top');

  if (ready) {
    return (
      <div className="px-2 sm:px-3 pb-1.5">
        <StatusStrip tone="ok">Your assistant is ready</StatusStrip>
      </div>
    );
  }

  if (!status || status.state === 'done') return null;

  const { modelId } = status;
  // A running download is named by its download, a stopped one by its model. A finished model whose runner failed is not offered for deletion.
  const cancelKey = status.runnerFailed ? undefined : status.downloadId ?? modelId;
  if (status.state !== 'finishing' && cancelKey && modelId && confirmingId === cancelKey) {
    return (
      <div className="px-2 sm:px-3 pb-1.5">
        <StatusStrip
          tone="warn"
          detail="What has downloaded so far is deleted."
          actionBelow
          action={(
            <div className="flex justify-end gap-2">
              <Button variant="secondary" size="sm" onClick={() => setConfirmingId(null)}>{status.state === 'stopped' ? 'Keep it' : 'Keep downloading'}</Button>
              <Button variant="danger" size="sm" onClick={() => void cancel(status.downloadId, modelId)}>Delete download</Button>
            </div>
          )}
        >
          Cancel the download of {status.modelLabel}?
        </StatusStrip>
      </div>
    );
  }

  if (status.state === 'stopped') {
    const why = refusal ?? status.problem
      ?? `Setup closed before the download finished, so ${sessionId ? 'this chat' : 'your assistant'} can’t answer yet.`;
    return (
      <div className="px-2 sm:px-3 pb-1.5">
        <StatusStrip
          tone="warn"
          detail={why}
          action={(
            <div className="flex shrink-0 gap-1.5">
              {cancelKey && modelId && <Button variant="secondary" size="sm" onClick={() => setConfirmingId(cancelKey)}>Cancel</Button>}
              <Button variant="secondary" size="sm" onClick={resume}>{status.runnerFailed ? 'Try again' : 'Resume download'}</Button>
            </div>
          )}
        >
          {status.runnerFailed ? `The program that runs ${status.modelLabel} couldn’t be installed` : `${status.modelLabel} isn’t downloaded yet`}
        </StatusStrip>
      </div>
    );
  }

  if (status.state === 'finishing') {
    return (
      <div className="px-2 sm:px-3 pb-1.5">
        <StatusStrip tone="busy" detail="Your assistant can answer once this finishes.">Finishing setting up {status.modelLabel}…</StatusStrip>
      </div>
    );
  }

  const { downloadId } = status;

  const left = status.minutesLeft == null
    ? 'Your assistant can answer once this finishes.'
    : `About ${status.minutesLeft} ${status.minutesLeft === 1 ? 'minute' : 'minutes'} left. Your assistant can answer once this finishes.`;

  return (
    <div className="px-2 sm:px-3 pb-1.5">
      <StatusStrip
        tone="busy"
        detail={left}
        action={downloadId && (
          <div className="flex shrink-0 gap-1.5">
            {modelId && <Button variant="secondary" size="sm" onClick={() => setConfirmingId(downloadId)}>Cancel</Button>}
            <Button variant="secondary" size="sm" onClick={() => void window.claude.models.downloadCancel(downloadId).catch((e) => announceFailed('pause the download', e))}>Pause</Button>
          </div>
        )}
      >
        {/* Wraps: beside two buttons on a narrow window the bar would otherwise shrink to nothing. */}
        <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="shrink-0">Downloading {status.modelLabel}</span>
          <ProgressBar percent={status.percent} showLabel className="flex-1 min-w-32" aria-label={`Downloading ${status.modelLabel}`} />
        </span>
      </StatusStrip>
    </div>
  );
}
