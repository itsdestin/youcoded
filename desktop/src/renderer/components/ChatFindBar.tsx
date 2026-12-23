import React from 'react';
import type { SessionChatState } from '../state/chat-types';
import { useChatMessageFind } from '../hooks/use-chat-message-find';
import { ContentFindBar } from './ContentFindBar';

interface Props {
  state: SessionChatState;
  sessionId: string;
  contentRef: React.RefObject<HTMLElement | null>;
  scrollRef: React.RefObject<HTMLElement | null>;
  getEntryEl: (key: string) => HTMLElement | undefined;
  revealAndPin: (key: string) => () => void;
  unfoldNearViewport: () => void;
  releaseStick: () => void;
  onClose: () => void;
  focusRequest: number;
  /** Older pages exist that were never loaded, so never searched. */
  partial: boolean;
}

/** Mounted only while open: the Find hook in ChatView ran on every streamed word even closed. */
export function ChatFindBar({ state, sessionId, contentRef, scrollRef, getEntryEl,
  revealAndPin, unfoldNearViewport, releaseStick, onClose, focusRequest, partial }: Props) {
  const chatFind = useChatMessageFind(
    state, true, contentRef, getEntryEl, revealAndPin, unfoldNearViewport, releaseStick,
  );
  return (
    <ContentFindBar
      layout="row"
      containerRef={contentRef}
      scrollRef={scrollRef}
      highlightName="chat-find"
      chatFind={chatFind}
      placeholder="Find in chat"
      resetKey={sessionId}
      onClose={onClose}
      focusRequest={focusRequest}
      // A "0/0" must not read as "not in this chat" when only part of it was searched.
      countNote={partial ? 'recent messages only' : undefined}
    />
  );
}
