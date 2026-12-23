import React from 'react';
import { FoldRow } from './ui/FoldRow';

// The chat's notice card: status ring, one sentence, optional Details, buttons at
// the right. Shared by the error, expired-sign-in and no-internet cards.

// Only the two tones any card uses.
export type ChatNoticeTone = 'danger' | 'success';

// Status hues are fixed across themes and live only in the ring, never the words.
export const NOTICE_RING: Record<ChatNoticeTone, string> = {
  danger: 'ring-1 ring-[var(--destructive)]',
  // A fixed problem: the same card, green.
  success: 'ring-1 ring-green-500',
};

/** The row and bubble of a notice card: the reply bubble's own margins, tail and theme hooks, so theme bubble
 *  styles, phone density and the buddy's sizes reach it too. Keep in step with AssistantTurnBubble.tsx
 *  (tests/chat-notice-bubbles.test.tsx compares the two). `in-view` is what turns on wallpaper glass, and
 *  `max-w-17/20` is the reply's 85% written without an off-scale value. */
export function ChatNoticeShell({ className, footer, children }: {
  className: string;
  footer?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col items-start gap-1 px-4 py-0.5 in-view">
      <div className={`assistant-bubble max-w-17/20 break-words rounded-2xl rounded-bl-sm bg-inset text-sm text-fg px-5 py-3.5 ${className}`}>
        {children}
      </div>
      {footer}
    </div>
  );
}

interface NoticeBody {
  line: React.ReactNode;
  /** The card's buttons, outlined first and the one filled main action last. */
  buttons?: React.ReactNode;
  /** Machine words (a provider's raw message) — only ever under this fold. */
  details?: string | null;
}

/** The inside of a notice card, for a bubble that draws its own shell (a reply that ended in an error). */
export function ChatNoticeBody({ line, buttons, details }: NoticeBody) {
  const row = buttons ? <div className="ml-auto flex items-center justify-end gap-2 shrink-0" data-parts-agree="chat-notice">{buttons}</div> : null;
  return (
    <>
      {/* With Details the buttons sit below it; without, beside the sentence. */}
      <div className="flex items-center gap-2 flex-wrap">
        <span className="text-sm text-fg-2 min-w-0">{line}</span>
        {!details && row}
      </div>
      {details && (
        <FoldRow title="Details" flush>
          <p className="text-2xs text-fg-2 font-mono whitespace-pre-wrap break-all select-text">{details}</p>
        </FoldRow>
      )}
      {details && row}
    </>
  );
}

export function ChatNoticeBubble({ tone, footer, ...body }: NoticeBody & {
  tone: ChatNoticeTone;
  /** Small print under the card (a request id). */
  footer?: React.ReactNode;
}) {
  return (
    <ChatNoticeShell className={`flex flex-col gap-2 ${NOTICE_RING[tone]}`} footer={footer}>
      <ChatNoticeBody {...body} />
    </ChatNoticeShell>
  );
}
