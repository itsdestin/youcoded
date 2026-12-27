import React from 'react';
import { Button } from './ui';
import { workbenchQueuePreview } from '../workbench-mode';
import { EditPencilButton } from './EditPencilButton';
import { Chip } from './ui/Chip';
import { fileNameOf } from './AttachmentChip';
import { refsAsLabels } from './context-menu/compose-ref';
import { FileKindIcon } from './project-view/icons';
import { fileKind } from '../../shared/artifacts/categorization';
import { STARTING_PREFIX, cancelStartingSend } from '../state/starting-sends';

// Messages the native host queued behind an in-flight turn, docked at the bottom
// of the chat, NOT in the timeline: a bubble appended at enqueue time would sit
// above reply content that arrives later. A message joins the timeline when the
// host drains it. The rows are the HOST's queue, so every screen shows the same.

/** Same trash glyph as the doc-comments delete action. */
function TrashGlyph() {
  return (
    <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M3 6h18" />
      <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
      <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
    </svg>
  );
}

/** "Send now": the send button's own primary style and arrow; on hover or focus
 *  "Interrupt and Send Now" rolls out inside it (on an inner span, since the
 *  Button owns its styling; one wrapper so its gap leaves no space). */
function SendNowButton({ onClick, paused = false, uncertain = false }: { onClick: () => void; paused?: boolean; uncertain?: boolean }) {
  return (
    <Button variant="primary" size="sm" aria-label={uncertain ? 'Check delivery without resending' : paused ? 'Resume queue and send now' : 'Interrupt and send now'} onClick={onClick} className="group">
      <span className="flex items-center">
        <span
          aria-hidden
          className="max-w-0 overflow-x-clip overflow-y-visible whitespace-nowrap opacity-0 group-hover:max-w-48 group-hover:opacity-100 group-hover:pr-1.5 group-focus-visible:max-w-48 group-focus-visible:opacity-100 group-focus-visible:pr-1.5"
          // textBox centres the letters in any theme font. overflow-x-clip only:
          // a vertical clip would cut the descenders.
          style={{ textBox: 'trim-both cap alphabetic', transition: 'max-width var(--dur-reveal) var(--ease-reveal), opacity var(--dur-reveal) var(--ease-reveal), padding var(--dur-reveal) var(--ease-reveal)' } as React.CSSProperties}
        >
          {uncertain ? 'Check Delivery' : paused ? 'Resume and Send Now' : 'Interrupt and Send Now'}
        </span>
        {/* The send arrow turned to point up. */}
        <svg className="w-3.5 h-3.5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden>
          <path strokeLinecap="round" strokeLinejoin="round" d="M12 19V5M5 12l7-7 7 7" />
        </svg>
      </span>
    </Button>
  );
}

/** What an Unconfirmed row says (the host's own diagnostic wording is for logs, not people). */
const UNCONFIRMED_NOTE = 'This may not have reached Claude Code. Check the conversation above; Dismiss puts the words back in your message box.';

interface QueuedMessage {
  queueId: string;
  content: string;
  timestamp: number;
  paused?: boolean;
  /** The pause can lift by itself. */
  resumes?: boolean;
  status?: 'waiting' | 'delivering' | 'uncertain';
  editing?: boolean;
  /** Full paths of files waiting with this message (the host keeps them; the strip shows names only). */
  attachments?: string[];
  /** The host's sentence about why this message waits or was not sent. */
  notice?: string;
}

/** How many name chips one waiting message shows before the rest fold into "+N more". */
const MAX_NAME_CHIPS = 3;

interface Props {
  queuedMessages: QueuedMessage[];
  // Pure callbacks: App owns the queue-remove IPC, the dispatch (on both
  // outcomes) and the too-late toast.
  onCancel?: (queueId: string) => void;
  onEdit?: (queueId: string, text: string) => void;
  // "Send now" — App stops the current task and sends this message next.
  onSendNow?: (queueId: string) => void;
}

// forwardRef: ChatView measures this root's height (`--queued-strip-height`). It
// must be the root: it is position:absolute, so a wrapper would measure 0.
const QueuedMessagesStrip = React.forwardRef<HTMLDivElement, Props>(function QueuedMessagesStrip(
  { queuedMessages, onCancel, onEdit, onSendNow },
  ref,
) {
  // Photo fixtures pose states only.
  const preview = workbenchQueuePreview();
  const [dismissed, setDismissed] = React.useState(false);
  const proposed = preview?.endsWith('-after');
  if (preview === 'stack') {
    // Two waiting cards, for reviewing the spacing between stacked cards.
    queuedMessages = [
      { queueId: 'review-only-1', content: 'Please check the release notes.', timestamp: 0, status: 'waiting' },
      { queueId: 'review-only-2', content: 'Then update the changelog.', timestamp: 0, status: 'waiting' },
    ];
  } else if (preview) {
    queuedMessages = preview === 'idle-after' || preview === 'blocked-after' || dismissed ? [] : [{
      queueId: 'review-only', content: 'Please check the release notes.', timestamp: 0,
      // Review pictures only.
      ...(preview === 'waiting-long-after' ? { content: 'Please check the release notes against the changelog, then compare the version numbers in every package file, and tell me anything that does not match before we ship tonight.' } : {}),
      ...(preview.startsWith('waiting') ? { attachments: ['/home/me/Documents/release-notes.pdf', '/home/me/Pictures/screenshot.png'] } : {}),
      status: preview.startsWith('idle') ? 'delivering' : preview.startsWith('waiting') ? 'waiting' : 'uncertain',
    }];
  }
  if (queuedMessages.length === 0) return null;

  return (
    <>
    <div
      ref={ref}
      className="queued-messages-strip absolute left-3 right-3 z-10 flex flex-col gap-1.5"
      aria-label="Queued messages"
    >
      {queuedMessages.map((q) => {
        const hasNote = !!q.notice || q.status === 'uncertain';
        // Held by this screen while the chat starts (starting-sends.ts): it can only be thrown away. "Send now" would type it into the question.
        const starting = q.queueId.startsWith(STARTING_PREFIX);
        return (
        <div
          key={q.queueId}
          // WHY wrap only with a note: in a narrow chat (beside a page) the sentence was squeezed one word
          // wide; its buttons go under it instead.
          className={`layer-surface flex items-center gap-2 rounded-xl px-3 py-2 shadow-lg${hasNote ? ' flex-wrap' : ''}`}
        >
          {/* Sentence case; 3xs is the readable floor. */}
          <div className="text-3xs text-fg-muted select-none shrink-0">
            {q.editing ? 'Editing' : q.status === 'uncertain' ? 'Unconfirmed' : q.status === 'delivering' ? 'Sending' : q.paused ? (q.resumes ? 'Paused' : 'Not sent') : 'Queued'}
          </div>
          <div className={`flex-1 ${hasNote ? 'min-w-48' : 'min-w-0'}`}>
            {/* File chips sit inline after the words; a long message truncates so
                they stay visible. On a phone the row may wrap (words keep 6rem). */}
            <div className="flex flex-wrap sm:flex-nowrap items-center gap-x-1.5 gap-y-1" data-testid="queued-row-text">
              <div className="truncate text-sm text-fg-2 min-w-[6rem] max-w-full shrink sm:min-w-0">{refsAsLabels(q.content)}</div>
              {q.attachments && q.attachments.length > 0 && (
                <div className="flex flex-wrap items-center gap-1 shrink-0 max-w-full" data-testid="queued-file-chips">
                  {q.attachments.slice(0, MAX_NAME_CHIPS).map((p, i) => (
                    <Chip key={`${p}-${i}`} className="max-w-[10rem] min-w-0" title={fileNameOf(p)}>
                      <FileKindIcon kind={fileKind(p)} size={12} />
                      <span className="truncate">{fileNameOf(p)}</span>
                    </Chip>
                  ))}
                  {q.attachments.length > MAX_NAME_CHIPS && <Chip>+{q.attachments.length - MAX_NAME_CHIPS} more</Chip>}
                </div>
              )}
            </div>
            {/* Say what is known and what Dismiss does, on this row only. */}
            {hasNote && (
              <div className="text-3xs text-fg-muted">
                {q.status === 'uncertain' ? UNCONFIRMED_NOTE : q.notice}
              </div>
            )}
          </div>
          {q.status !== 'delivering' && (onEdit || onCancel || onSendNow) && (
            <div className="flex items-center gap-0.5 shrink-0 ml-auto">
              {/* The quick chips' edit button. */}
              {onEdit && !starting && q.status !== 'uncertain' && <EditPencilButton plain label="Edit queued message" onClick={() => onEdit(q.queueId, q.content)} />}
              {onCancel && q.status !== 'uncertain' && (
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="Cancel queued message"
                  onClick={() => { if (starting) cancelStartingSend(q.queueId); else onCancel(q.queueId); }}
                  className="w-6 h-6 rounded-full text-fg-dim hover:text-fg text-xs leading-none"
                >
                  <TrashGlyph />
                </Button>
              )}
              {q.status === 'uncertain' && (!preview || proposed) && (onCancel || proposed) && (
                <Button variant="secondary" size="sm" aria-label="Dismiss without resending" onClick={() => { if (preview) setDismissed(true); else onCancel?.(q.queueId); }}>Dismiss</Button>
              )}
              {onSendNow && !starting && <SendNowButton paused={q.paused} uncertain={q.status === 'uncertain'} onClick={() => { if (!preview) onSendNow(q.queueId); }} />}
            </div>
          )}
        </div>
        );
      })}
    </div>
    </>
  );
});

export default QueuedMessagesStrip;
