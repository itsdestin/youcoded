// use-tab-replaced.ts — the window's side of `session:replaced`, the ONE event for "this tab's chat is now shown by another tab".
//
//   replaced(old, '')   the chat's session here ended because it moved. The old tab stays (with its box), sends nothing, and after a moment says so.
//   replaced(old, new)  `new` was already announced: the old tab goes by the window's own end-of-tab steps, and comes forward only if the old one was on screen.
//   replaced(x, x)      a built-in chat keeps one id on every device: the tab is simply running (or watched) again.
//
// The words in the box need no carrying: the two tabs are views of one draft (state/chat-draft.ts).
import { useCallback, useEffect, useRef, type Dispatch, type MutableRefObject, type RefObject } from 'react';
import type { SessionRegistry } from '../../hooks/useSessionRegistry';
import type { ChatAction } from '../../state/chat-types';
import type { InputBarHandle } from '../InputBar';
import { noteStarted, noteEnded, shareDraft, claimDraftForChat, keepDraftForChat } from '../../state/chat-draft';
import { clearChatNotice } from '../../state/chat-notice-store';
import { raiseMovedAway, openMovedChat, closeLeftoverTab, MOVED_NOTICE_MS } from '../../state/hand-over-follow';
import { isUpdateNeededTab, clearUpdateNeeded } from '../../state/update-needed-tabs';
import { isWatchedChat } from '../../state/watch-state';
import { cancelPending as cancelPendingMove } from './pending-move';

interface Deps {
  registry: SessionRegistry;
  dispatch: Dispatch<ChatAction>;
  inputBarRef: RefObject<InputBarHandle | null>;
  /** Read a tab's messages again from this computer (what it showed came from the session that ended). */
  refill: (id: string) => void;
  /** The window's own end-of-tab steps, naming the tab to show instead. */
  endTabRef: MutableRefObject<(id: string, exitCode: number, focusSessionId?: string | null) => void>;
  showList: () => void;
}

export function useTabReplaced({ registry, dispatch, inputBarRef, refill, endTabRef, showList }: Deps) {
  /** Old tabs still on screen after their session ended: the timer only decides when to SAY the replacement has not come. */
  const waiting = useRef(new Map<string, { timer?: ReturnType<typeof setTimeout>; chat?: string }>());
  const swapping = useRef<string | null>(null);
  const showListRef = useRef(showList);
  showListRef.current = showList;
  const refillRef = useRef(refill);
  refillRef.current = refill;

  const settle = useCallback((id: string) => {
    const w = waiting.current.get(id);
    if (!w) return false;
    clearTimeout(w.timer);
    waiting.current.delete(id);
    clearChatNotice(id, 'chat-moved-away');
    return true;
  }, []);

  const swap = useCallback((oldId: string, newId: string) => {
    if (oldId === newId) { settle(oldId); noteStarted(oldId); return; }
    if (!registry.has(oldId)) return;
    shareDraft(oldId, newId);
    // Files attached to a watched tab were uploaded to the other device; the tab that replaces it runs here.
    if (isWatchedChat(oldId) && !isWatchedChat(newId)) inputBarRef.current?.filesAreHere(oldId);
    swapping.current = oldId;
    try { endTabRef.current(oldId, 0, newId); } finally { swapping.current = null; }
  }, [registry, inputBarRef, endTabRef, settle]);

  useEffect(() => {
    const open = (oldId: string, chat: string) => void openMovedChat(chat, { openChat: async (c) => window.claude.mesh?.openChat?.(c), show: (id) => swap(oldId, id), showList: () => showListRef.current() });
    const handler = window.claude.on.sessionReplaced((oldId, newId, chatId) => {
      if (newId) { swap(oldId, newId); return; }
      if (!registry.has(oldId)) return;
      noteEnded(oldId);
      const w = waiting.current.get(oldId) ?? {};
      waiting.current.set(oldId, { ...w, chat: chatId });
      // A chat stopped for an update stays here, with what was said and the update bar: it has not "moved".
      if (isUpdateNeededTab(oldId)) { dispatch({ type: 'SESSION_PROCESS_EXITED', sessionId: oldId, exitCode: 0, onPurpose: true }); return; }
      clearTimeout(w.timer);
      waiting.current.get(oldId)!.timer = setTimeout(() => { if (registry.has(oldId)) raiseMovedAway(oldId, chatId, open); }, MOVED_NOTICE_MS);
    });
    const held = waiting.current;
    return () => { window.claude.off('session:replaced', handler); for (const w of held.values()) clearTimeout(w.timer); };
  }, [registry, dispatch, swap]);

  // A view that became the chat running here, under the same tab id: what the tab shows came from the view, so it is read again from this computer.
  useEffect(() => window.claude.session.onWatchState?.((e: { sessionId: string; state: string }) => {
    if (e.state !== 'closed' || !registry.has(e.sessionId)) return;
    inputBarRef.current?.filesAreHere(e.sessionId);
    refillRef.current(e.sessionId);
  }), [registry, inputBarRef]);

  return {
    /** A session was announced. True: it takes a listed tab's place, so it must not come forward yet. */
    onCreated(info: { id: string; replacesTab?: string; draftChat?: string; chatId?: string; resumeSessionId?: string }): boolean {
      clearUpdateNeeded(info.id);
      noteStarted(info.id); // a resumed chat can reuse an id an earlier end marked as gone
      // a chat taken back under the same id: the waiting tab IS the new session's tab
      if (settle(info.id)) refill(info.id);
      const takesPlace = !!info.replacesTab && info.replacesTab !== info.id && registry.has(info.replacesTab);
      if (info.replacesTab) shareDraft(info.replacesTab, info.id);
      claimDraftForChat(info.draftChat ?? info.chatId ?? info.resumeSessionId, info.id); // words left in the box of a tab of this chat that closed
      return takesPlace;
    },
    /** A tab is ending, by any path. True: another tab is taking its place. */
    onEnding(id: string, askingToClose: (fn: (c: string | null) => string | null) => void, /** the chat's name, when the computer said it */ chat?: string): boolean {
      const replaced = swapping.current === id;
      settle(id);
      // A timer set before the tab went must not move or continue the chat the person just closed.
      cancelPendingMove(id);
      // "Close session" asking about a tab that is replaced, or a watched one that went, has nothing left to close.
      if (replaced || isWatchedChat(id)) askingToClose((c) => (c === id ? null : c));
      // Words still in a closing tab's box are the chat's, not the tab's.
      const session = registry.get().sessions.find((s) => s.id === id);
      if (!replaced) keepDraftForChat(chat ?? session?.chatId ?? session?.resumeSessionId, id);
      return replaced;
    },
    /** Closing a tab whose session already ended because the chat moved: it just goes, telling no other device. */
    closeLeftover(id: string, removeLocally: (id: string) => void): boolean {
      return closeLeftoverTab(id, { destroy: (x) => window.claude.session.destroy(x, { only: 'running' }), removeLocally, chat: waiting.current.get(id)?.chat });
    },
  };
}
