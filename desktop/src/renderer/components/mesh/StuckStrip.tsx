// The strip above the message box for a chat that moved here and cannot run yet (mesh deck rounds 4 and 5): signed out, still downloading, or an unexplained failure.
import { useEffect, useRef, useState } from 'react';
import { Button, ErrorState, StatusStrip } from '../ui';
import { BugReportPopup } from '../development/BugReportPopup';
import { useNarrowViewport } from '../../hooks/use-narrow-viewport';
import { resetSignIn, startSignIn, useSignInPhase } from '../../state/provider-sign-in-store';
import { StartMissing } from './StartMissing';
import { setChatStuck, type ChatStuck } from '../../state/chat-stuck';
import { deviceNoun, isRemoteMode } from '../../platform';
import { reportContinueFailure } from './continue-failure';
import { confirmStarted } from './confirm-started';
import { resumeHere } from './MoveChat';
import { showWhereItRuns } from './start-failed';
import { stuckWords as S } from './mesh-words';

export function StuckStrip({ sessionId, stuck }: { sessionId: string; stuck: ChatStuck }) {
  const narrow = useNarrowViewport();
  const [report, setReport] = useState(false);
  const [busy, setBusy] = useState(false);
  const from = stuck.kind === 'downloading' ? undefined : stuck.from;
  const chatId = stuck.kind === 'downloading' ? undefined : stuck.chatId;
  const sendBack = async () => {
    if (!from || !chatId) return;
    setBusy(true);
    try {
      // WHY its own call in a visiting browser: the general move and continue calls are closed to it (ipc/mesh.ts)
      const r = isRemoteMode() ? await window.claude.mesh?.visitSendBack?.(chatId) : await window.claude.mesh?.moveChat?.({ chatId, to: from.id });
      if (r?.ok) { setChatStuck(sessionId, null); await showWhereItRuns(chatId); void window.claude.session.destroy(sessionId, { only: 'running' }); }
      else if (r && r.failure.reason !== 'cancelled') reportContinueFailure(r.failure, 'StuckStrip.sendBack');
    } catch (cause) { console.warn("[mesh] couldn't send the chat back:", cause instanceof Error ? cause.message : cause); reportContinueFailure({ reason: 'error' }, 'StuckStrip.sendBack'); }
    finally { setBusy(false); }
  };
  // the same start again; the watched copy stays until the program is up (App.tsx youcoded:resume-here)
  // a visit's own form of confirmStarted: the computer checks the chat really started, and says so if it did not
  const confirmVisit = async (chat: string) => {
    const r = await window.claude.mesh?.visitStarted?.(chat);
    if (r && !r.ok && r.failure.reason !== 'cancelled') reportContinueFailure(r.failure, 'StuckStrip.tryAgain');
  };
  const tryAgain = async () => {
    if (!chatId) return;
    setBusy(true);
    try {
      const r = isRemoteMode() ? await window.claude.mesh?.visitTryAgain?.(chatId) : await window.claude.mesh?.continueHere({ chatId });
      if (r && !r.ok) { if (r.failure.reason !== 'cancelled') reportContinueFailure(r.failure, 'StuckStrip.tryAgain'); }
      else if (r?.resume) { const { sessionId: chat, resume } = r; if (await resumeHere(chat, resume, sessionId)) { setChatStuck(sessionId, null); if (isRemoteMode()) void confirmVisit(chatId); else confirmStarted({ chatId }, chat); } }
    } catch (cause) { console.warn("[mesh] couldn't start the chat:", cause instanceof Error ? cause.message : cause); reportContinueFailure({ reason: 'error' }, 'StuckStrip.tryAgain'); }
    finally { setBusy(false); }
  };
  // Signing in (here, from Settings or from a notice) starts the chat by itself. Only a sign-in that finishes while this is shown: an old one must not loop a start that keeps failing.
  const provider = stuck.kind === 'signed-out' ? 'claude' : stuck.kind === 'missing' && stuck.missing === 'agy-signed-out' ? 'antigravity' : null;
  const phase = useSignInPhase(provider ?? 'claude').phase;
  const before = useRef(phase);
  useEffect(() => { if (provider) resetSignIn(provider); }, [provider]);
  useEffect(() => {
    const was = before.current; before.current = phase;
    if (provider && phase === 'signed-in' && was !== 'signed-in') void tryAgain();
  }, [phase, provider]); // eslint-disable-line react-hooks/exhaustive-deps -- only the sign-in finishing starts it
  const wrap = (node: React.ReactNode) => <div className="px-2 sm:px-3 pb-1.5" data-stuck-strip="">{node}</div>;
  if (stuck.kind === 'downloading') return wrap(<StatusStrip tone="busy">{S.downloading}</StatusStrip>);
  if (stuck.kind === 'signed-out') {
    const buttons = (
      <span className={narrow ? 'flex flex-col gap-1.5 shrink-0' : 'flex gap-2 shrink-0'}>
        {from && <Button size="sm" variant="secondary" disabled={busy} onClick={() => void sendBack()}>{S.sendBack(from.name)}</Button>}
        <Button size="sm" onClick={() => void startSignIn('claude')}>{S.signIn}</Button>
      </span>
    );
    return wrap(<StatusStrip tone="warn" action={buttons}>{S.signedOut(deviceNoun())}</StatusStrip>);
  }
  if (stuck.kind === 'missing') {
    return wrap(<StartMissing missing={stuck.missing} busy={busy} onSupplied={() => void tryAgain()} sendBack={from ? <Button size="sm" variant="secondary" disabled={busy} onClick={() => void sendBack()}>{S.sendBack(from.name)}</Button> : null} />);
  }
  return wrap(
    <>
      <ErrorState variant="inline" detailsUnderRow message={narrow ? S.failedShort : S.failed} details={stuck.detail} busy={busy}
        onRetry={() => void tryAgain()} onReportBug={() => setReport(true)} moreActions={from ? [{ label: S.sendBack(from.name), onClick: () => void sendBack() }] : []} />
      <BugReportPopup open={report} onClose={() => setReport(false)} context={{ surface: 'Chat', ...(stuck.detail ? { error: stuck.detail } : {}) }} />
    </>,
  );
}
