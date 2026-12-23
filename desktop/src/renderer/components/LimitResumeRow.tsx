import { useEffect, useState } from 'react';
import { Button } from './ui';
import { ChatNoticeShell } from './ChatNoticeBubble';
import { useLimitResume } from '../state/limit-resume-store';
import { announce, announceFailed } from '../utils/announce';
import type { LimitResumeAction } from '../../shared/session-live-types';

/** "in 2h 10m", floored like the plan bars' "resets in" (plan-windows.tsx). */
export function untilLabel(resetsAt: number, now: number): string {
  const diff = resetsAt - now;
  if (diff < 60_000) return 'in under a minute';
  const hours = Math.floor(diff / 3_600_000);
  const mins = Math.floor((diff % 3_600_000) / 60_000);
  if (hours === 0) return `in ${mins}m`;
  if (hours < 24) return `in ${hours}h ${mins}m`;
  return `in ${Math.floor(hours / 24)}d`;
}

/** A chat stopped on a plan limit: one quiet line to continue at the reset. Same recipe as KeepGoingRow.
 *  The computer holds the timer (main/limit-resume.ts); this draws its state on every screen. */
export function LimitResumeRow({ sessionId, visible, underLimitCard = false }: {
  sessionId: string;
  visible: boolean;
  /** The limit's own card is on screen just above, so this line must not announce the limit a second time. */
  underLimitCard?: boolean;
}) {
  const view = useLimitResume(sessionId);
  const [, setMinute] = useState(0);
  const phase = view?.phase;

  // The countdown only has minutes, and only a chat on screen needs it redrawn.
  useEffect(() => {
    if (!visible || !phase || phase === 'missed') return;
    const redraw = () => { if (!document.hidden) setMinute((n) => n + 1); };
    const timer = setInterval(redraw, 15_000);
    document.addEventListener('visibilitychange', redraw); // back after hours: the number is right at once
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', redraw); };
  }, [visible, phase]);

  const act = (action: LimitResumeAction) => {
    void window.claude.session.limitResume(sessionId, action).then((r) => {
      if (!r?.ok && action === 'continue') announce('Not sent. This chat is waiting on something else first.');
    }).catch((e) => announceFailed(action === 'cancel' ? 'cancel' : 'do that', e));
  };

  // Typing a message here takes the chat back: the wait is cancelled before anything is sent over it.
  useEffect(() => {
    if (!visible || phase !== 'waiting') return;
    const onType = (e: Event) => {
      const el = e.target as HTMLTextAreaElement | null;
      // This chat's box only: a page's chat beside it has a box of its own.
      if (el?.classList?.contains('input-bar-textarea') && el.dataset.chat === sessionId && el.value.trim()) act('cancel');
    };
    document.addEventListener('input', onType, true);
    return () => document.removeEventListener('input', onType, true);
  }, [visible, phase, sessionId]);

  if (!view) return null;
  return (
    <ChatNoticeShell className="flex flex-wrap items-center gap-x-3 gap-y-2">
      {view.phase === 'offer' && (
        <>
          {!underLimitCard && <span className="text-sm text-fg-2">Usage limit reached.</span>}
          <Button size="sm" onClick={() => act('arm')}>Continue when it resets ({untilLabel(view.resetsAt, Date.now())})</Button>
        </>
      )}
      {view.phase === 'waiting' && (
        <>
          <span className="text-sm text-fg-2">Continuing when your limit resets, {untilLabel(view.resetsAt, Date.now())}.</span>
          <Button size="sm" variant="secondary" onClick={() => act('cancel')}>Cancel</Button>
        </>
      )}
      {view.phase === 'missed' && (
        <>
          <span className="text-sm text-fg-2">Your limit has reset.</span>
          <Button size="sm" onClick={() => act('continue')}>Continue</Button>
        </>
      )}
    </ChatNoticeShell>
  );
}
