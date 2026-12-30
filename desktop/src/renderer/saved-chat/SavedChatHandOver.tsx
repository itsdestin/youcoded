// The live app under the saved copy: opens the chat the copy shows when words were left in it, takes those words over, and
// lifts the copy once the real chat is drawn. Also saves the next copy whenever the app is left.
import { useEffect, useRef } from 'react';
import type { InputBarHandle } from '../components/InputBar';
import { addToStoredDraft, conversationOf } from '../components/composer-draft-recovery';
import { announce } from '../utils/announce';
import { isPastTabId, openPastChat, pastTabId, type PastChat } from '../state/past-chat-reader';
import { anotherChatOnScreen, forgetLastChat } from '../android-local-bridge';
import { drawsBeforeBackend } from '../phone-backend';
import { saveLastChat } from './capture';
import { endSavedChat, holdReadersPlace, savedChatHeld, savedChatIs, savedConversation, takenOver, useSavedChatShown } from './saved-chat';
import { rowForChat } from '../../shared/chat-identity';

/** A chat with nothing to draw (or one that will not load) is shown as it is after this. */
const GIVE_UP_MS = 4_000;
const LOOK_MS = 50;
/** No chat to show by now (its list never came, or it will not open): the app is shown as it is. */
const NO_CHAT_MS = 20_000;

interface Session { id: string; resumeSessionId?: string }

function conversationIdOf(sessionId: string, sessions: Session[]): string {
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

  useEffect(() => anotherChatOnScreen(), [sessionId]);

  useEffect(() => {
    if (!drawsBeforeBackend()) return undefined;
    const leave = () => {
      const { sessionId: id, sessions: list, chatView: chat, listed: ready } = now.current;
      if (document.visibilityState !== 'hidden' || document.getElementById('last-chat')) return;
      // With no chat to keep (none open, its terminal, an empty one) an older chat's copy must not open next time.
      const kept = !!id && chat && saveLastChat({ sessionId: id, conversation: conversationIdOf(id, list) });
      if (!kept && ready) forgetLastChat();
    };
    document.addEventListener('visibilitychange', leave);
    return () => document.removeEventListener('visibilitychange', leave);
  }, []);

  useEffect(() => {
    if (!shown) return undefined;
    let done = false; let asked = false; let since = 0; let waitingFor: string | null = null; let timer: ReturnType<typeof setInterval> | undefined;
    const began = performance.now();
    const finish = (live: HTMLElement | null) => {
      const words = takenOver();
      if (!live && words.text !== null) { keepWords(); return; }
      done = true; clearInterval(timer);
      if (live) holdReadersPlace(live);
      if (live && (words.text !== null || words.focus)) box.current?.takeOver(words);
      // Two frames: a message just sent has to be drawn before the copy that already shows it goes.
      requestAnimationFrame(() => requestAnimationFrame(() => endSavedChat()));
    };
    /** The chat with the words cannot be opened: they wait in its box, and the person is told. */
    const keepWords = () => {
      const words = takenOver(); const conversation = savedConversation(); const { sessionId: id, sessions: list } = now.current;
      const text = [words.text, words.next].filter((t) => t?.trim()).join('\n\n');
      if (text && conversation) {
        // The chat may be open with only its messages missing: then its own box takes them.
        if (id && savedChatIs(id, conversationIdOf(id, list)) && box.current) box.current.takeOver({ text, send: false, next: '', focus: null });
        else addToStoredDraft(pastTabId(conversation), { text, attachments: [] });
        announce('That chat couldn’t be opened, so your message wasn’t sent. It’s kept in that chat’s message box.', { durationMs: 8000, untilClosed: true });
      }
      endSavedChat(); done = true; clearInterval(timer);
    };
    const look = () => {
      if (done) return;
      if (performance.now() - began > NO_CHAT_MS) { if (savedChatHeld()) keepWords(); else finish(null); return; }
      const { sessionId: id, sessions: list, listed: ready, noChat: none, select: pick } = now.current;
      const held = savedChatHeld();
      if (held && !(id && savedChatIs(id, conversationIdOf(id, list)))) {
        if (!ready) return; // whether that chat is open is not known yet, and no other may have these words
        const open = list.find((s) => savedChatIs(s.id, conversationIdOf(s.id, list)));
        if (open) { if (id !== open.id) pick(open.id); return; }
        if (asked) return;
        asked = true;
        void Promise.resolve(window.claude.session.browse() as Promise<PastChat[]>).then((rows) => {
          const row = Array.isArray(rows) ? rowForChat(rows, savedConversation()) : undefined;
          if (row && !row.notSyncedYet) openPastChat(row, { keepMenu: true }); else keepWords();
        }).catch(keepWords);
        return;
      }
      if (!id) { if (none) { forgetLastChat(); if (held) keepWords(); else finish(null); } return; }
      if (waitingFor !== id) { waitingFor = id; since = performance.now(); }
      const live = document.getElementById('root')?.querySelector<HTMLElement>(`[data-chat-session-id="${CSS.escape(id)}"]`) ?? null;
      if (live?.querySelector('.timeline-entry') || performance.now() - since > GIVE_UP_MS) finish(live);
    };
    const run = () => { clearInterval(timer); if (!done && document.visibilityState !== 'hidden') timer = setInterval(look, LOOK_MS); };
    run();
    document.addEventListener('visibilitychange', run);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', run); };
  }, [shown, box]);

  return null;
}
