// Draws the two floating notice slots and listens for announce(). Here, not in App, so an announcement re-renders
// only this. One stacked column so they cannot overlap.
import { useEffect, useSyncExternalStore } from 'react';
import { APP_NOTICE_EVENT, type AppNoticeDetail } from '../utils/announce';
import { closeNeedsYou, getFloatingNotices, showNeedsYou, showRoutineToast, subscribeFloatingNotices } from '../state/floating-notices';
import { Toast } from './ui/Toast';
import { Button } from './ui/Button';
import { useToastBottom } from '../hooks/useToastClearance';
import { CONTENT_Z } from './overlays/Overlay';

function routeNotice(d: AppNoticeDetail): void {
  if (!d?.message) return;
  const tone = d.tone;
  if (d.untilClosed) {
    // No timer; either button closes only THIS notice. `id` is set before any click can happen.
    let id = 0;
    const action = d.action ? { label: d.action.label, onClick: () => { closeNeedsYou(id); d.action!.onClick(); } } : undefined;
    id = showNeedsYou({ message: d.message, tone, action, key: d.key });
    return;
  }
  const action = d.action ? { label: d.action.label, onClick: () => { showRoutineToast(null); d.action!.onClick(); } } : undefined;
  showRoutineToast(d.durationMs || action || tone ? { message: d.message, durationMs: d.durationMs, action, tone } : d.message);
}

export default function FloatingNotices() {
  const { routine, needsYou: queued, held } = useSyncExternalStore(subscribeFloatingNotices, getFloatingNotices, getFloatingNotices);
  const needsYou = held?.length ? queued.filter((n) => !n.key || !held.includes(n.key)) : queued;
  const bottom = useToastBottom();
  useEffect(() => {
    const onNotice = (e: Event) => routeNotice((e as CustomEvent<AppNoticeDetail>).detail);
    window.addEventListener(APP_NOTICE_EVENT, onNotice);
    return () => window.removeEventListener(APP_NOTICE_EVENT, onNotice);
  }, []);
  if (!routine && needsYou.length === 0) return null;
  const first = needsYou[0];
  const waiting = needsYou.length - 1;
  return (
    <div
      className="fixed left-1/2 -translate-x-1/2 flex flex-col items-center gap-2 pointer-events-none"
      style={{ bottom, width: 'max-content', maxWidth: 'calc(100vw - 2rem)', zIndex: CONTENT_Z[4] }}
    >
      {routine && (
        <Toast
          key={`quick-${routine.n}`}
          variant="stacked"
          message={routine.message}
          tone={routine.tone}
          durationMs={routine.durationMs}
          onDismiss={() => showRoutineToast(null)}
          action={routine.action ? <Button variant="secondary" size="sm" onClick={routine.action.onClick}>{routine.action.label}</Button> : undefined}
          actions={routine.actions}
          dismissible={!!routine.dismissible}
        />
      )}
      {first && (
        <Toast
          key={`needs-${first.id}`}
          variant="stacked"
          message={first.message}
          tone={first.tone}
          durationMs={null}
          dismissible
          onDismiss={() => closeNeedsYou(first.id)}
          footnote={waiting > 0 ? `${waiting} more` : undefined}
          actions={first.action ? [{ ...first.action, primary: true }] : undefined}
        />
      )}
    </div>
  );
}
