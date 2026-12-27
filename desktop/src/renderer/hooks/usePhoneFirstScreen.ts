// What a phone with no chat open shows: it opens the last chat by itself, or its first-session screen. Also asks whether
// there is anything to resume.
import React, { useState, useEffect } from 'react';
import { openPastChat, type PastChat } from '../state/past-chat-reader';
import { openPhoneMenuSoon } from '../components/header/phone-screen-menu';
import { setPhoneNoChatYet } from '../components/header/phone-first-session';
import { showFirstRunWelcome, phoneShowsNewChatScreen } from '../first-run-screen';
import { inPhoneApp } from '../device';

export function usePhoneFirstScreen({ isFirstRun, phoneLayout, sessions, pastTab, sessionListLoaded, remoteCatchingUp,
  resumeRequested, resumeProbe, hasResumable, setHasResumable, lastClosedRef, pastSkipRef }: {
  isFirstRun: boolean | null;
  phoneLayout: boolean;
  sessions: any[];
  pastTab: unknown;
  sessionListLoaded: boolean;
  remoteCatchingUp: boolean;
  resumeRequested: boolean;
  resumeProbe: number;
  hasResumable: boolean | null;
  setHasResumable: (has: boolean | null) => void;
  lastClosedRef: React.MutableRefObject<{ id: string; name?: string } | null>;
  pastSkipRef: React.MutableRefObject<Set<string>>;
}) {
  // 'none': nothing to open, so the page shows.
  const [phoneLastChat, setPhoneLastChat] = useState<'idle' | 'asking' | 'opened' | 'none'>('idle');
  useEffect(() => {
    if (isFirstRun !== false || sessions.length > 0) return;
    // Wait for the open chats to arrive, else a past chat opens in front of a running one.
    const opensLast = phoneLayout && !pastTab && sessionListLoaded && !remoteCatchingUp;
    // Otherwise only yes or no is wanted, and a yes does not go stale: no second read of the whole history.
    if (!opensLast && hasResumable === true) return;
    if (opensLast) setPhoneLastChat('asking');
    let alive = true;
    Promise.resolve()
      .then(() => window.claude?.session?.browse?.() as Promise<unknown[]> | undefined)
      // Anything that is not a list is not an answer (not "no past conversations").
      .then((list) => {
        if (!alive) return;
        setHasResumable(Array.isArray(list) ? list.length > 0 : null);
        if (opensLast && Array.isArray(list)) {
          const closed = lastClosedRef.current;
          const rows = (list as (PastChat & { lastModified?: number })[])
            // Not synced, folder elsewhere or living on another device: the app never opens or asks about one by itself.
            .filter((r) => !r.notSyncedYet && !r.missingProject && (!r.mesh || r.mesh.isThisDevice) && !pastSkipRef.current.has(r.sessionId) && (!closed || (r.sessionId !== closed.id && (!closed.name || r.name !== closed.name))))
            .sort((x, y) => (y.lastModified ?? 0) - (x.lastModified ?? 0));
          // Quietly: the menu stays as is.
          if (rows[0]) openPastChat(rows[0], { keepMenu: true });
          setPhoneLastChat(rows[0] ? 'opened' : 'none');
          // After a close the menu comes back over the chat that took its place.
          if (rows[0] && closed) { lastClosedRef.current = null; openPhoneMenuSoon(); }
        }
      })
      // A failed question is unknown, never "none"; a reconnect asks again.
      .catch(() => { if (alive) { setHasResumable(null); if (opensLast) setPhoneLastChat('none'); } });
    return () => { alive = false; };
  }, [isFirstRun, sessions.length, resumeRequested, resumeProbe, phoneLayout, !!pastTab, sessionListLoaded, remoteCatchingUp]); // eslint-disable-line react-hooks/exhaustive-deps
  // Blank, not a flash of No active session, while about to open the last chat.
  const phoneOpeningLastChat = phoneLayout && sessions.length === 0 && !pastTab && phoneLastChat !== 'none';
  const firstTimeWelcome = showFirstRunWelcome({ sessionCount: sessions.length, hasResumable, sessionListLoaded });
  // A phone with no chat and none about to open: the desktop's "No active session" never shows here.
  const phoneNoChat = phoneShowsNewChatScreen({ inPhoneApp: inPhoneApp(), sessionCount: sessions.length, sessionListLoaded, pastChatOpen: !!pastTab, catchingUp: remoteCatchingUp, openingLastChat: phoneOpeningLastChat });
  const phoneFirstSession = inPhoneApp() && (firstTimeWelcome || phoneNoChat);
  // The past-chats lookup can take 30s; after 1.5s say what is happening.
  const [phoneWaitSlow, setPhoneWaitSlow] = useState(false);
  const phoneWaiting = inPhoneApp() && sessions.length === 0 && !pastTab && !remoteCatchingUp && !phoneNoChat;
  useEffect(() => {
    if (!phoneWaiting) { setPhoneWaitSlow(false); return; }
    const t = setTimeout(() => setPhoneWaitSlow(true), 1500);
    return () => clearTimeout(t);
  }, [phoneWaiting]);
  useEffect(() => { setPhoneNoChatYet(phoneFirstSession); }, [phoneFirstSession]);

  return { phoneOpeningLastChat, firstTimeWelcome, phoneFirstSession, phoneWaitSlow };
}
