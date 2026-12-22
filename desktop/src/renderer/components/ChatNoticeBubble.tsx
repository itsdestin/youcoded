import React from 'react';
import { FoldRow } from './ui/FoldRow';

// The chat's notice card: status ring, one sentence, optional Details, buttons at
// the right. Shared by the error, expired-sign-in and no-internet cards.

// Only the two tones any card uses.
export type ChatNoticeTone = 'danger' | 'success';

// Status hues are fixed across themes and live only in the ring, never the words.
const RING: Record<ChatNoticeTone, string> = {
  danger: 'ring-1 ring-[var(--destructive)]',
  // A fixed problem: the same card, green.
  success: 'ring-1 ring-green-500',
};

export function ChatNoticeBubble({ tone, line, buttons, details, footer }: {
  tone: ChatNoticeTone;
  line: React.ReactNode;
  /** The card's buttons, outlined first and the one filled main action last. */
  buttons?: React.ReactNode;
  /** Machine words (a provider's raw message) — only ever under this fold. */
  details?: string | null;
  /** Small print under the card (a request id). */
  footer?: React.ReactNode;
}) {
  const row = buttons ? <div className="ml-auto flex items-center justify-end gap-2 shrink-0" data-parts-agree="chat-notice">{buttons}</div> : null;
  return (
    <div className="flex flex-col items-start gap-1 px-4 py-1.5 in-view">
      <div className={`flex flex-col gap-2 bg-inset rounded-2xl rounded-bl-sm px-4 py-2.5 max-w-full ${RING[tone]}`}>
        {/* With Details the buttons sit below it; without, beside the sentence. */}
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-sm text-fg-2 min-w-0">{line}</span>
          {!details && row}
        </div>
        {details && (
          <FoldRow title="Details" flush>
            <p className="text-2xs text-fg-2 font-mono break-all select-text">{details}</p>
          </FoldRow>
        )}
        {details && row}
      </div>
      {footer}
    </div>
  );
}
