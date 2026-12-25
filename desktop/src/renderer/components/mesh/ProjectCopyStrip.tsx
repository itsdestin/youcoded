// ProjectCopyStrip.tsx — the strip above the message box while a chat's project copies to this device (owner decks mesh-sync-project-copy-2: Q-2 "two lines", Q-3 "two lines", S-4, S-5, S-6).
// Built only from the app's shared parts (StatusStrip with its spinner / resting dot, ProgressBar, ErrorState, Button), like the watch strip it sits beside.
//   * copying   : line 1 the title, line 2 the standard bar with the sizes in line, Stop at the right. NOTHING under the bar (the owner: "remove the 'you can keep chatting' line").
//   * waiting   : the same, with a resting dot, the bar kept where it got to, and one line that the other device is off and this carries on by itself.
//   * done      : NO bar, ONE line: "<Project name> sync is complete. The assistant may now access this project's files", only once the chat can use them.
//   * stopped   : one grey line. * failed: the app's red notice (specific only for the reasons the engine names).
// Presentational parts take everything by props (so every state is photographed and tested); `ProjectCopyStrip` follows the store and talks to the engine.
import { useCallback, useEffect, useState } from 'react';
import { Button, ErrorState, ProgressBar, StatusStrip } from '../ui';
import { BugReportPopup } from '../development/BugReportPopup';
import { useAnyCopy, useProjectCopy, dismissCopy, ensureCopyFeed, getCopy, markDoneHere, type CopyView, copyingThere } from '../../state/project-copy';
import { isRemoteMode } from '../../platform';
import { ownsTab } from '../../state/owned-tabs';
import { retrySwitch } from './project-copy-switch';
import { copyWords as C, copySize, MOVE_WAITS_LINE } from './mesh-words';
import { copyFailure } from './project-copy-failure';
import { chatIdOf, useSessionChat, useSessionTab } from './session-chat';

const pct = (v: CopyView): number => (v.bytesTotal > 0 ? (v.bytesDone / v.bytesTotal) * 100 : 0);
const sizes = (v: CopyView): string => (v.bytesTotal > 0 ? `${copySize(v.bytesDone)} / ${copySize(v.bytesTotal)}` : '');

/**
 * The bar by phase, using only the app's own loading bars (U3): `preparing` (the other device is still getting the project ready, no total known) = the indeterminate sweep; `checking` / `placing` = the full bar
 * with the sweep over it (the same "finalizing" look the model loader uses, never a frozen 100% download); `downloading` and `waiting` = the real bar. No sizes unless a real total is known.
 */
function CopyBar({ view }: { view: CopyView }) {
  const phase = view.phase;
  if (phase === 'checking' || phase === 'placing') return <div className="model-load-finalize h-2 rounded-full flex-1 min-w-0 border border-edge" role="progressbar" aria-label={C.copying} data-copy-bar="finishing" />;
  if (phase === 'preparing' || (phase === 'downloading' && view.bytesTotal <= 0)) return <div className="model-load-track h-2 rounded-full bg-inset flex-1 min-w-0 border border-edge" role="progressbar" aria-label={C.copying} data-copy-bar="indeterminate" />;
  return <ProgressBar percent={pct(view)} outlined className="flex-1 min-w-0" aria-label={C.copying} />;
}

/** The strip for a copy that is running or waiting: title, then the bar with the sizes in line (only while a real total is known), Stop at the right. */
export function CopyingStrip({ view, onStop }: { view: CopyView; /** absent once every file is here: nothing is left to stop */ onStop?: () => void }) {
  const waiting = view.phase === 'waiting';
  const other = view.holderName ?? '';
  const sized = (view.phase === 'downloading' || waiting) && view.bytesTotal > 0;
  return (
    <StatusStrip tone={waiting ? 'idle' : 'busy'}
      action={onStop ? <Button variant="secondary" size="sm" className="shrink-0" onClick={onStop}>{C.stop}</Button> : undefined}
      detail={waiting && view.holderName ? C.waitingDetail(other) : undefined}>
      {/* WHY two rows inside the one strip: title first, then the standard bar with the sizes in line (the owner's Q-2 / Q-3 pick, "two lines") */}
      <span className="flex flex-col gap-1.5 w-full" data-copy-strip={waiting ? 'waiting' : 'copying'} data-copy-phase={view.phase}>
        <span className="truncate">{waiting ? (view.holderName ? C.waiting(other) : C.queued) : C.copying}</span>
        <span className="flex items-center gap-3">
          <CopyBar view={view} />
          {sized && <span className="text-xs text-fg-muted tabular-nums shrink-0" data-copy-numbers>{sizes(view)}</span>}
        </span>
      </span>
    </StatusStrip>
  );
}

/** The finished line: one line, no bar. While the chat waits for its reply to end the approved second sentence says so; a switch that failed says so loudly and offers Try again. */
export function DoneStrip({ view, onRetrySwitch, onDismiss }: { view: CopyView; onRetrySwitch: () => void; onDismiss?: () => void }) {
  const name = view.name ?? '';
  const dismiss = onDismiss ? <Button variant="secondary" size="sm" className="shrink-0" onClick={onDismiss}>{C.dismiss}</Button> : undefined;
  if (view.switching === 'failed') {
    return <StatusStrip tone="warn" action={<Button variant="secondary" size="sm" className="shrink-0" onClick={onRetrySwitch}>{C.tryAgain}</Button>}>{C.switchFailed}</StatusStrip>;
  }
  // the chat could not be reopened either: its text is saved and the way back is the Resume list
  if (view.switching === 'lost') return <StatusStrip tone="warn" action={dismiss}>{C.switchLost}</StatusStrip>;
  // a native chat is not switched by itself (its model is chosen again when it is reopened)
  if (view.switching === 'manual') return <StatusStrip tone="ok" action={dismiss} detail={C.manualDetail}><span data-copy-strip="done">{C.done(name)}</span></StatusStrip>;
  // WHY (two-computer run 5): the project is here but the other device is still writing a reply; the chat moves by itself when it ends. Dismiss gives the wait up (the takeover loop sees the strip gone).
  // WHY "sync is complete" is not said yet in the next two: it shows only once the files can really be used, which is after the chat has switched to them
  if (view.switching === 'waiting-move' || view.switching === 'reply-wait') return <StatusStrip tone="busy" action={dismiss}><span data-copy-strip="waiting-reply">{MOVE_WAITS_LINE}</span></StatusStrip>;
  if (view.switching === 'waiting-reply' || view.switching === 'switching') return <CopyingStrip view={{ ...view, phase: 'placing' }} />;
  return (
    <StatusStrip tone="ok" detail={view.held.length > 0 ? C.heldAfter : undefined} action={view.held.length > 0 ? dismiss : undefined}>
      <span data-copy-strip="done">{C.done(name)}</span>
    </StatusStrip>
  );
}

export function StoppedStrip({ view }: { view: CopyView }) {
  return <StatusStrip tone="idle"><span data-copy-strip="stopped">{C.stopped(view.holderName || 'the other device')}</span></StatusStrip>;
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
  if (view.phase === 'done') return <DoneStrip view={view} onRetrySwitch={onRetrySwitch} onDismiss={onDismiss} />;
  if (view.phase === 'stopped') return <StoppedStrip view={view} />;
  if (view.phase === 'failed') return <FailedNotice view={view} onRetry={onRetry} onDismiss={onDismiss} onReport={onReport} />;
  return <CopyingStrip view={view} onStop={onStop} />;
}

/** How long a finished (and switched) or stopped strip stays before it goes by itself. WHY 8 s: the length the app's own floating notices stay (FloatingNotices); long enough to read one line. */
export const STRIP_STAYS_MS = 8000;

/** The strip of the chat THIS tab shows. Draws nothing, and asks nothing, until some copy exists. */
export function ProjectCopyStrip({ sessionId }: { sessionId: string | null }) {
  const any = useAnyCopy();
  // WHY not in a browser or phone that only watches a computer (review S3): the copy, the switch and Stop belong to the computer that holds the chat; the Mesh also reads as off there, so this is a second guard
  if (!sessionId || isRemoteMode()) return null;
  return <><RestrictedRecheck sessionId={sessionId} />{any && <StripBody sessionId={sessionId} />}</>;
}

/**
 * A tab open in restricted mode whose project turns out to be here already (a copy that finished while no window was open, or right before the app restarted) switches to full abilities too (review S5).
 * Asked once when the tab is shown, and only for a restricted tab, so a normal chat costs nothing.
 */
function RestrictedRecheck({ sessionId }: { sessionId: string }) {
  const tab = useSessionTab(sessionId);
  useEffect(() => {
    const chat = chatIdOf(tab ?? undefined);
    if (!tab || !chat || !tab.projectNotHere || getCopy(chat) || !ownsTab(tab.id)) return undefined;
    let live = true;
    const name = tab.projectNotHere.replace(/\\/g, '/').split('/').filter(Boolean).pop() ?? '';
    // the engine's own "where is the project now" answer: it refuses a project that is not here and changes nothing when it answers
    void window.claude.mesh?.continueHere({ chatId: chat }).then((r) => {
      if (live && r.ok && r.resume && !getCopy(chat)) { markDoneHere(chat, name); void retrySwitch(chat); }
    }, (cause) => console.warn('[project-copy] could not check whether the project is here', cause));
    return () => { live = false; };
  }, [tab]);
  return null;
}

function StripBody({ sessionId }: { sessionId: string }) {
  const chat = useSessionChat(sessionId);
  const view = useProjectCopy(chat);
  const [report, setReport] = useState(false);
  useEffect(() => { ensureCopyFeed(); }, []);
  // a stopped line and a finished-and-switched line go by themselves; a failure, and a finish that left files out, stay until the person acts (review S1)
  const goes = view && (view.phase === 'stopped' || (view.phase === 'done' && view.switching === undefined && view.held.length === 0));
  useEffect(() => {
    if (!goes || !chat) return undefined;
    const t = setTimeout(() => dismissCopy(chat), STRIP_STAYS_MS);
    return () => clearTimeout(t);
  }, [goes, chat]);
  const stop = useCallback(() => {
    if (!view) return;
    const to = copyingThere(view.chat);
    if (to) void window.claude.mesh?.fetchProject?.({ chatId: view.chat, to, stop: true }); else void window.claude.mesh?.cancelFetchProject?.({ job: view.job });
  }, [view]);
  const retry = useCallback(() => { if (chat) { dismissCopy(chat); void import('./project-copy-actions').then((m) => m.retryCopy(chat), (cause) => console.warn('[project-copy] could not load', cause)); } }, [chat]);
  const retrySwitchNow = useCallback(() => { if (chat) void retrySwitch(chat); }, [chat]);
  if (!view || !chat) return null;
  return (
    <div className="px-2 sm:px-3 pb-1.5" data-project-copy-strip="">
      <CopyStripFor view={view} onStop={stop} onRetry={view.failure && view.failure.reason !== 'held-files' ? retry : undefined} onDismiss={() => dismissCopy(chat)} onReport={() => setReport(true)} onRetrySwitch={retrySwitchNow} />
      <BugReportPopup open={report} onClose={() => setReport(false)} context={{ surface: 'Copying a chat\'s project' }} />
    </div>
  );
}
