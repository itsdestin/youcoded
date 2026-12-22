import { useEffect, useRef, useState } from 'react';
import { hasAndroidHost, OPEN_SESSION_NUDGE, takePendingSession } from '../android-local-bridge';

/**
* Tapping a phone's "needs you" alert opens that conversation. The phone keeps the id until the page asks (at start and on
* each nudge); the switch waits for the list and is dropped if the chat is gone.
*/
export function useOpenSessionFromHost(sessions: ReadonlyArray<{ id: string }>, open: (sessionId: string) => void): void {
  const wanted = useRef<string | null>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const [asked, setAsked] = useState(0);

  useEffect(() => {
    if (!hasAndroidHost()) return;
    const pull = () => {
      takePendingSession().then((sid) => { if (sid) { wanted.current = sid; setAsked((n) => n + 1); } }).catch(() => {});
    };
    pull();
    window.addEventListener(OPEN_SESSION_NUDGE, pull);
    return () => window.removeEventListener(OPEN_SESSION_NUDGE, pull);
  }, []);

  useEffect(() => {
    const sid = wanted.current;
    if (!sid || sessions.length === 0) return; // wait for the list
    wanted.current = null;
    if (sessions.some((s) => s.id === sid)) openRef.current(sid);
  }, [sessions, asked]);
}
