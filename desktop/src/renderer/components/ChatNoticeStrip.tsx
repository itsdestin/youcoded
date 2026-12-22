// This chat's notice, in the status strip above its message box, so it never covers a message.
import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { clearChatNotice, getChatNotice, recheckChatNotice, subscribeChatNotice, type ChatNotice } from '../state/chat-notice-store';
import { useOptionalChatStore } from '../state/chat-context';
import { subscribeScreenInputBlocks } from '../state/screen-input-store';
import { getCapabilities } from '../platform';
import { NoticeBand } from './NoticeBand';
import { ScreenMark } from '../shoot-mode';

/** Removes a notice once `stillTrue` fails. Listens only while such a notice is up. */
function useNoticeRecheck(sessionId: string | null, notice: ChatNotice | undefined, chatVisible: boolean): void {
  const chatStore = useOptionalChatStore();
  const watching = !!notice?.stillTrue;
  const poll = !!notice?.recheckEverySecond;
  useEffect(() => {
    if (!sessionId || !watching) return;
    const check = () => { recheckChatNotice(sessionId); };
    check(); // the reason may already be gone
    const offChat = chatStore?.subscribeSession(sessionId, check);
    const offScreen = subscribeScreenInputBlocks(check);
    // Only where the host reads terminal text, with the chat on screen and the window visible.
    const timer = poll && chatVisible && !getCapabilities().sessionRecord ? setInterval(() => { if (!document.hidden) check(); }, 1000) : undefined;
    return () => { offChat?.(); offScreen(); if (timer) clearInterval(timer); };
  }, [sessionId, watching, poll, chatVisible, chatStore, notice?.key]);
}

// Its own component, so NoticeBand's narrow-screen hook runs only with a notice showing.
function NoticeBody({ sessionId, notice }: { sessionId: string; notice: ChatNotice }) {
  return (
    <NoticeBand
      className="px-2 sm:px-3 pb-1.5"
      mark={<ScreenMark name="chat/notice-strip" />}
      tone={notice.tone}
      text={notice.text}
      onDismiss={() => clearChatNotice(sessionId, notice.key)}
      actions={notice.actions}
    />
  );
}

export function ChatNoticeStrip({ sessionId, chatVisible = true }: { sessionId: string | null; chatVisible?: boolean }) {
  const subscribe = useCallback((listener: () => void) => subscribeChatNotice(sessionId, listener), [sessionId]);
  const snapshot = useCallback(() => getChatNotice(sessionId), [sessionId]);
  const notice = useSyncExternalStore(subscribe, snapshot, snapshot);
  useNoticeRecheck(sessionId, notice, chatVisible);
  if (!notice || !sessionId) return null;
  return <NoticeBody sessionId={sessionId} notice={notice} />;
}
