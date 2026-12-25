// The live app under the saved copy: opens the chat the copy shows when words were left in it, takes those words over, and
// lifts the copy once the real chat is drawn. Also saves the next copy whenever the app is left.
import { useEffect, useRef } from 'react';
import type { InputBarHandle } from '../components/InputBar';
import { addToStoredDraft, conversationOf } from '../components/composer-draft-recovery';
import { announce } from '../utils/announce';
import { isPastTabId, openPastChat, pastTabId, type PastChat } from '../state/past-chat-reader';
import { hasAndroidHost } from '../android-local-bridge';
import { saveLastChat } from './capture';
import { endSavedChat, holdReadersPlace, savedChatHeld, savedChatIs, savedConversation, takenOver, useSavedChatShown } from './saved-chat';

/** A chat with nothing to draw (or one that will not load) is shown as it is after this. */
const GIVE_UP_MS = 4_000;
const LOOK_MS = 50;

interface Session { id: string; resumeSessionId?: string }

export function conversationIdOf(sessionId: string, sessions: Session[]): string {
  if (isPastTabId(sessionId)) return sessionId.slice(pastTabId('').length);
  return conversationOf(sessionId) ?? sessions.find((s) => s.id === sessionId)?.resumeSessionId ?? sessionId;
}

export function SavedChatHandOver({ sessionId, sessions, chatView, listed, noChat, select, box }: {
  sessionId: string | null;
  sessions: Session[];
  /** The chat, not its terminal, is what this session shows. */
  chatView: boolean;
  /** The list of open chats has arrived. */
  listed: boolean;
  /** Decided: there is no chat to open. */
  noChat: boolean;
  select: (id: string) => void;
  box: React.RefObject<InputBarHandle | null>;
}) {
  const shown = useSavedChatShown();
  const now = useRef({ sessionId, sessions, chatView, listed, noChat, select }); now.current = { sessionId, sessions, chatView, listed, noChat, select };

  useEffect(() => {
    if (!hasAndroidHost()) return undefined;
    const leave = () => {
      const { sessionId: id, sessions: list, chatView: chat } = now.current;
      if (document.visibilityState === 'hidden' && id && chat && !document.getElementById('last-chat')) saveLastChat({ sessionId: id, conversation: conversationIdOf(id, list) });
    };
    document.addEventListener('visibilitychange', leave);
    return () => document.removeEventListener('visibilitychange', leave);
  }, []);

  useEffect(() => {
    if (!shown) return undefined;
    let done = false; let asked = false; let since = 0; let waitingFor: string | null = null;
    const finish = (live: HTMLElement | null) => {
      done = true; clearInterval(timer);
      const words = takenOver();
      if (live) holdReadersPlace(live);
      if (live && (words.text !== null || words.focus)) box.current?.takeOver(words);
      // Two frames: a message just sent has to be drawn before the copy that already shows it goes.
      requestAnimationFrame(() => requestAnimationFrame(() => endSavedChat()));
    };
    /** The chat with the words cannot be opened: they wait in its box, and the person is told. */
    const keepWords = () => {
      const { text } = takenOver(); const conversation = savedConversation();
      if (text?.trim() && conversation) {
        addToStoredDraft(pastTabId(conversation), { text, attachments: [] });
        announce('That chat couldn’t be opened, so your message wasn’t sent. It’s kept in that chat’s message box.', { durationMs: 8000, untilClosed: true });
      }
      endSavedChat(); done = true; clearInterval(timer);
    };
    const look = () => {
      if (done) return;
      const { sessionId: id, sessions: list, listed: ready, noChat: none, select: pick } = now.current;
      const held = savedChatHeld();
      if (held && ready && !(id && savedChatIs(id, conversationIdOf(id, list)))) {
        const open = list.find((s) => savedChatIs(s.id, conversationIdOf(s.id, list)));
        if (open) { if (id !== open.id) pick(open.id); return; }
        if (asked) return;
        asked = true;
        void Promise.resolve(window.claude.session.browse() as Promise<PastChat[]>).then((rows) => {
          const row = Array.isArray(rows) ? rows.find((r) => r.sessionId === savedConversation() && !r.notSyncedYet) : undefined;
          if (row) openPastChat(row, { keepMenu: true }); else keepWords();
        }).catch(keepWords);
        return;
      }
      if (!id) { if (none) { if (held) keepWords(); else finish(null); } return; }
      if (waitingFor !== id) { waitingFor = id; since = performance.now(); }
      const live = document.getElementById('root')?.querySelector<HTMLElement>(`[data-chat-session-id="${CSS.escape(id)}"]`) ?? null;
      if (live?.querySelector('.timeline-entry') || performance.now() - since > GIVE_UP_MS) finish(live);
    };
    const timer = setInterval(look, LOOK_MS);
    return () => clearInterval(timer);
  }, [shown, box]);

  return null;
}
