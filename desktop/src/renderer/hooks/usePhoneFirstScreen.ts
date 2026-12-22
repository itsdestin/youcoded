// What a phone with no chat open shows: it opens the last chat by itself, or else its first-session screen. Also asks
// whether there is anything to resume, which every screen's welcome needs.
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
  // 'none': nothing to open (no past chats, only the one just closed, or the question failed), so the page shows.
  const [phoneLastChat, setPhoneLastChat] = useState<'idle' | 'asking' | 'opened' | 'none'>('idle');
  useEffect(() => {
    if (isFirstRun !== false || sessions.length > 0) return;
    // Wait for the open chats to arrive (a phone browser learns them from the computer), else this would open a past
    // chat in front of a running one.
    const opensLast = phoneLayout && !pastTab && sessionListLoaded && !remoteCatchingUp;
    if (opensLast) setPhoneLastChat('asking');
    let alive = true;
    Promise.resolve()
      .then(() => window.claude?.session?.browse?.() as Promise<unknown[]> | undefined)
      // Anything that is not a list is not an answer either: an older or remote host that
      // replied with an object must not be read as "you have no past conversations".
      .then((list) => {
        if (!alive) return;
        setHasResumable(Array.isArray(list) ? list.length > 0 : null);
        if (opensLast && Array.isArray(list)) {
          const closed = lastClosedRef.current;
          const rows = (list as (PastChat & { lastModified?: number })[])
            .filter((r) => !pastSkipRef.current.has(r.sessionId) && (!closed || (r.sessionId !== closed.id && (!closed.name || r.name !== closed.name))))
            .sort((x, y) => (y.lastModified ?? 0) - (x.lastModified ?? 0));
          // Quietly: the menu stays as it is (open after a close from it, deck Q-6; closed at launch).
          if (rows[0]) openPastChat(rows[0], { keepMenu: true });
          setPhoneLastChat(rows[0] ? 'opened' : 'none');
          // After a close (always from the menu on a phone) the menu comes back over the chat that took its place.
          if (rows[0] && closed) { lastClosedRef.current = null; openPhoneMenuSoon(); }
        }
      })
      // A failed question is unknown, never "none" (Destin, 2026-09-11: the phone sometimes
      // opened on "Start your first session"). Unknown keeps the everyday screen AND keeps
      // Resume offered; the reconnect above asks again.
      .catch(() => { if (alive) { setHasResumable(null); if (opensLast) setPhoneLastChat('none'); } });
    return () => { alive = false; };
  }, [isFirstRun, sessions.length, resumeRequested, resumeProbe, phoneLayout, !!pastTab, sessionListLoaded, remoteCatchingUp]); // eslint-disable-line react-hooks/exhaustive-deps
  // While the phone is about to open the last chat, the start page stays blank rather than flashing No active session.
  const phoneOpeningLastChat = phoneLayout && sessions.length === 0 && !pastTab && phoneLastChat !== 'none';
  const firstTimeWelcome = showFirstRunWelcome({ sessionCount: sessions.length, hasResumable, sessionListLoaded });
  // The phone apps' first session opens in the Sessions tab's look (components/header/phone-first-session.tsx).
  // WHY also when past chats exist or the question failed (phone sweep 2026-12-17, sessions fixer): the desktop's "No active
  // session" screen and its Starting / Couldn't-start strips must never show on a phone. Whenever a phone has no chat and
  // is not about to open one, this screen is the page — after Create, after a failed start, after closing the last chat,
  // and when the past-chats lookup failed — instead of only when the lookup said "none".
  const phoneNoChat = phoneShowsNewChatScreen({ inPhoneApp: inPhoneApp(), sessionCount: sessions.length, sessionListLoaded, pastChatOpen: !!pastTab, catchingUp: remoteCatchingUp, openingLastChat: phoneOpeningLastChat });
  const phoneFirstSession = inPhoneApp() && (firstTimeWelcome || phoneNoChat);
  // A phone waiting on the past-chats lookup shows blank; past 1.5 s that reads as frozen (the lookup can take 30 s), so say what it is doing.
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
