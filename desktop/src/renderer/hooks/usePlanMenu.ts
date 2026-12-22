import { useEffect, useRef, useState } from 'react';
import { parsePlanMenu, type PlanMenuRead } from '../parser/plan-menu-parser';
import { getVisibleScreenText, onBufferReady } from './terminal-registry';
import { useOnScreen } from '../state/on-screen-context';

/** Re-read without output too: the card's fallback is time-based. */
const REREAD_MS = 500;

function keyOf(r: PlanMenuRead): string {
  return r.status === 'ready'
    ? `ready|${r.menu.signature}|${r.menu.selectedNumber}|${r.menu.feedbackDraft}`
    : r.status === 'unreadable' ? `unreadable|${r.reason}` : 'absent';
}

/** The plan-approval menu as it is in this session's terminal; re-renders only when what the
*  card draws changes. */
export function usePlanMenu(sessionId: string): PlanMenuRead {
  const onScreen = useOnScreen();
  const [read, setRead] = useState<PlanMenuRead>(() => parsePlanMenu(getVisibleScreenText(sessionId)));
  const keyRef = useRef(keyOf(read));

  useEffect(() => {
    // Hidden cards keep their last reading.
    if (!onScreen) return;
    let active = true;
    const check = () => {
      // Catch-up callbacks may already be queued.
      if (!active) return;
      const next = parsePlanMenu(getVisibleScreenText(sessionId));
      const k = keyOf(next);
      if (k !== keyRef.current) {
        keyRef.current = k;
        setRead(next);
      }
    };
    check();
    const unsub = onBufferReady((sid) => { if (sid === sessionId) check(); });
    const timer = setInterval(check, REREAD_MS);
    return () => { active = false; unsub(); clearInterval(timer); };
  }, [sessionId, onScreen]);

  return read;
}

/** Resolve on the next terminal update or after `ms`. */
export function nextTerminalUpdate(sessionId: string, ms: number): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    // `armed`: onBufferReady fires a catch-up call on subscribe; counting it would make every
    // wait return at once. Subscribe first, then arm, so that call is ignored.
    let armed = false;
    const finish = () => { if (done) return; done = true; unsub(); clearTimeout(timer); resolve(); };
    const unsub = onBufferReady((sid) => { if (armed && sid === sessionId) finish(); });
    queueMicrotask(() => { armed = true; });
    const timer = setTimeout(finish, ms);
  });
}
