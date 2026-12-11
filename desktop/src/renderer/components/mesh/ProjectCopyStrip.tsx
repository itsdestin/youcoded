// ProjectCopyStrip.tsx — the strip above the message box while a chat's project copies to this device (owner decks mesh-sync-project-copy-2: Q-2 "two lines", Q-3 "two lines", S-4, S-5, S-6).
// Built only from the app's shared parts (StatusStrip with its spinner / resting dot, ProgressBar, ErrorState, Button), like the watch strip it sits beside.
//   * copying   : line 1 the title, line 2 the standard bar with the sizes in line, Stop at the right. NOTHING under the bar (the owner: "remove the 'you can keep chatting' line").
//   * waiting   : the same, with a resting dot, the bar kept where it got to, and one line that the other device is off and this carries on by itself.
//   * done      : NO bar, ONE line: "<Project name> sync is complete. The assistant may now access this project's files".
//   * stopped   : one grey line. * failed: the app's red notice (specific only for the reasons the engine names).
// Presentational parts take everything by props (so every state is photographed and tested); `ProjectCopyStrip` follows the store and talks to the engine.
import { useCallback, useEffect, useState } from 'react';
import { Button, ErrorState, ProgressBar, StatusStrip } from '../ui';
import { BugReportPopup } from '../development/BugReportPopup';
import { useAnyCopy, useProjectCopy, dismissCopy, ensureCopyFeed, type CopyView } from '../../state/project-copy';
import { copyWords as C, copySize } from './mesh-words';
import { copyFailure } from './project-copy-failure';
import { useSessionChat } from './session-chat';

const pct = (v: CopyView): number => (v.bytesTotal > 0 ? (v.bytesDone / v.bytesTotal) * 100 : 0);
const sizes = (v: CopyView): string => (v.bytesTotal > 0 ? `${copySize(v.bytesDone)} / ${copySize(v.bytesTotal)}` : '');

/** The strip for a copy that is running or waiting: title, then the bar with the sizes in line, Stop at the right. */
export function CopyingStrip({ view, onStop }: { view: CopyView; onStop: () => void }) {
  const waiting = view.phase === 'waiting';
  const other = view.holderName ?? '';
  return (
    <StatusStrip tone={waiting ? 'idle' : 'busy'}
      action={<Button variant="secondary" size="sm" className="shrink-0" onClick={onStop}>{C.stop}</Button>}
      detail={waiting ? (view.holderName ? C.waitingDetail(other) : undefined) : undefined}>
      {/* WHY two rows inside the one strip: title first, then the standard bar with the sizes in line (the owner's Q-2 / Q-3 pick, "two lines") */}
      <span className="flex flex-col gap-1.5 w-full" data-copy-strip={waiting ? 'waiting' : 'copying'}>
        <span className="truncate">{waiting && view.holderName ? C.waiting(other) : C.copying}</span>
        <span className="flex items-center gap-3">
          <ProgressBar percent={pct(view)} outlined className="flex-1 min-w-0" aria-label={C.copying} />
          {view.bytesTotal > 0 && <span className="text-xs text-fg-muted tabular-nums shrink-0" data-copy-numbers>{sizes(view)}</span>}
        </span>
      </span>
    </StatusStrip>
  );
}

/** The finished line: one line, no bar. While the chat waits for its reply to end the approved second sentence says so; a switch that failed says so loudly and offers Try again. */
export function DoneStrip({ view, onRetrySwitch }: { view: CopyView; onRetrySwitch: () => void }) {
  const name = view.name ?? '';
  if (view.switching === 'failed') {
    return <StatusStrip tone="warn" action={<Button variant="secondary" size="sm" className="shrink-0" onClick={onRetrySwitch}>{C.tryAgain}</Button>}>{C.switchFailed}</StatusStrip>;
  }
  return (
    <StatusStrip tone="ok" detail={view.switching === 'waiting-reply' ? C.doneLate : view.held.length > 0 ? C.heldAfter : undefined}>
      <span data-copy-strip="done">{C.done(name)}</span>
    </StatusStrip>
  );
}

export function StoppedStrip({ view }: { view: CopyView }) {
  return <StatusStrip tone="idle"><span data-copy-strip="stopped">{C.stopped(view.holderName ?? 'the other device')}</span></StatusStrip>;
}

export function FailedNotice({ view, onRetry, onDismiss, onReport }: { view: CopyView; onRetry?: () => void; onDismiss: () => void; onReport: () => void }) {
  const f = copyFailure(view.failure, view.holderName);
  const more = [{ label: C.dismiss, onClick: onDismiss }];
  return f.message
    ? <ErrorState message={f.message} {...(onRetry ? { onRetry } : { onReportBug: onReport })} moreActions={more} />
    : <ErrorState title={f.title} explainer={f.explainer} onReportBug={onReport} onDiagnose={onReport} moreActions={more} />;
}

/** One strip for a view, by its phase (the screens draw this with a made-up view; the app draws it with the real one). */
export function CopyStripFor({ view, onStop, onRetry, onDismiss, onReport, onRetrySwitch }: {
  view: CopyView; onStop: () => void; onRetry?: () => void; onDismiss: () => void; onReport: () => void; onRetrySwitch: () => void;
}) {
  if (view.phase === 'done') return <DoneStrip view={view} onRetrySwitch={onRetrySwitch} />;
  if (view.phase === 'stopped') return <StoppedStrip view={view} />;
  if (view.phase === 'failed') return <FailedNotice view={view} onRetry={onRetry} onDismiss={onDismiss} onReport={onReport} />;
  return <CopyingStrip view={view} onStop={onStop} />;
}

/** How long a finished (and switched) or stopped strip stays before it goes by itself. WHY 8 s: the length the app's own floating notices stay (FloatingNotices); long enough to read one line. */
export const STRIP_STAYS_MS = 8000;

/** The strip of the chat THIS tab shows. Draws nothing, and asks nothing, until some copy exists. */
export function ProjectCopyStrip({ sessionId }: { sessionId: string | null }) {
  const any = useAnyCopy();
  if (!any || !sessionId) return null;
  return <StripBody sessionId={sessionId} />;
}

function StripBody({ sessionId }: { sessionId: string }) {
  const chat = useSessionChat(sessionId);
  const view = useProjectCopy(chat);
  const [report, setReport] = useState(false);
  useEffect(() => { ensureCopyFeed(); }, []);
  // a stopped line and a finished-and-switched line go by themselves; a failure stays until it is acted on
  const goes = view && (view.phase === 'stopped' || (view.phase === 'done' && view.switching === undefined));
  useEffect(() => {
    if (!goes || !chat) return undefined;
    const t = setTimeout(() => dismissCopy(chat), STRIP_STAYS_MS);
    return () => clearTimeout(t);
  }, [goes, chat]);
  const stop = useCallback(() => { if (view) void window.claude.mesh?.cancelFetchProject?.({ job: view.job }); }, [view]);
  const retry = useCallback(() => { if (chat) { dismissCopy(chat); void import('./project-copy-actions').then((m) => m.retryCopy(chat), () => undefined); } }, [chat]);
  const retrySwitch = useCallback(() => { if (chat) void import('./project-copy-switch').then((m) => m.retrySwitch(chat), () => undefined); }, [chat]);
  if (!view || !chat) return null;
  return (
    <div className="px-2 sm:px-3 pb-1.5" data-project-copy-strip="">
      <CopyStripFor view={view} onStop={stop} onRetry={view.failure && view.failure.reason !== 'held-files' ? retry : undefined} onDismiss={() => dismissCopy(chat)} onReport={() => setReport(true)} onRetrySwitch={retrySwitch} />
      <BugReportPopup open={report} onClose={() => setReport(false)} context={{ surface: 'Copying a chat\'s project' }} />
    </div>
  );
}
