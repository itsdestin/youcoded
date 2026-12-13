import { ReadAloudChip, useIsReading } from './read-aloud/ReadAloudChip';
import React from 'react';
import { ChatMessage } from '../../shared/types';
import LinkableText from './LinkableText';
import { splitFlowingKeywords } from './FlowingKeywords';
import { formatBubbleTime } from '../utils/format-time';
import { detectFilepaths } from '../hooks/useInlineFilepathDetector';
import { FilepathToken } from './FilepathToken';
import { RecordingBubbleBox } from './media/MediaRecording';
import { isRecordingPath, splitRecordingRuns, stripWrittenCopies } from '../recording/copy';
// Round 2 (Destin): a reference token typed via "Ask about this" / "Send to
// assistant" rides in message.content as an invisible marker (compose-ref.ts)
// — decode it back into the SAME pill the composer showed, inline in the
// sentence, so a reference reads identically before and after sending.
import { splitComposeRefs, jumpToRef, type ComposeRef } from './context-menu/compose-ref';
import { useOpenFilepath } from '../hooks/useOpenFilepath';
import { TokenPill } from './comments/TokenPill';
import { Button } from './ui';

interface Props {
  message: ChatMessage;
  sessionId: string;
  showTimestamps: boolean;
  /**
   * What the computer's record leaves in doubt about this message (one-core R5-4b): `unsure` (it could not tell) or `not-sent` (it shows the computer
   * never got it). Drawn under the bubble with a "Send again" button; absent once the message is confirmed.
   */
  sendNote?: 'unsure' | 'not-sent';
  /** "Send again": the person's own decision, never automatic (a duplicate is worse than a wait). */
  onSendAgain?: () => void;
  /** "Discard" (only on `not-sent`): the unsent bubble goes from this screen; its words return to an empty composer. Never sends. */
  onDiscard?: () => void;
  /** "Dismiss" (only on `unsure`): hides the note and keeps the bubble, since the message may well have arrived. Never sends. */
  onDismiss?: () => void;
}

// Render a plain-text run with the existing treatment: flowing-keyword spans +
// URL linking. Used for the text BETWEEN detected filepaths.
function renderTextRun(text: string, keyPrefix: string): React.ReactNode[] {
  return splitFlowingKeywords(text).map((seg, i) =>
    seg.flowing ? (
      <span key={`${keyPrefix}-${i}`} className="flowing-word">{seg.text}</span>
    ) : (
      <LinkableText key={`${keyPrefix}-${i}`} text={seg.text} />
    ),
  );
}

export default React.memo(function UserMessage({ message, sessionId, showTimestamps, sendNote, onSendAgain, onDiscard, onDismiss }: Props) {
  // A chip click opens its file when it isn't already open, then jumps to
  // the source text (compose-ref.ts "Chip ↔ source text").
  const openFile = useOpenFilepath(sessionId);
  const content = message.content;

  // Attached files: message.attachments carries the EXACT picker paths (which
  // routinely contain spaces the joined content string can't be split back out
  // of). By construction (InputBar), content = attachments space-joined + the
  // typed text — strip the known prefix so the remainder is just the text.
  // Falls back gracefully: if the prefix doesn't line up, everything renders
  // through the regex path like before.
  const attachments = message.attachments ?? [];
  let text = content;
  const attachmentPills: React.ReactNode[] = [];
  for (let i = 0; i < attachments.length; i++) {
    const p = attachments[i];
    if (!text.startsWith(p)) break;
    text = text.slice(p.length).replace(/^ /, '');
    // A recording you sent (card 267 task 10) is drawn as a sound, in the bubble, instead of a file pill.
    attachmentPills.push(isRecordingPath(p) ? <RecordingBubbleBox key={`a${i}`} path={p} /> : <FilepathToken key={`a${i}`} path={p} sessionId={sessionId} />);
    if (i < attachments.length - 1 || text.length > 0) attachmentPills.push(' ');
  }

  // WHY (card 267 task 10): a model that cannot hear sound is sent a written copy of your recording after your words; your own bubble shows the recording, not that copy.
  // Only when the message really carries a recording: a line someone typed or pasted that merely looks like it stays visible.
  if (attachments.some(isRecordingPath) || splitRecordingRuns(content).some((r) => r.type === 'recording')) text = stripWrittenCopies(text);

  // Detect filepaths in a plain-text segment and render each as a clickable
  // pill that opens in the artifact viewer, same as assistant messages.
  // Non-path spans keep the flowing-keyword + URL-link treatment. NOTE: this
  // covers the LIVE bubble; a reloaded-from-transcript message loses
  // attachment paths (the transcript stores images as blocks, not paths), so
  // pills there fall back to plain text.
  function renderProseSegment(segment: string, keyPrefix: string): React.ReactNode[] {
    const matches = detectFilepaths(segment);
    if (matches.length === 0) return renderTextRun(segment, keyPrefix);
    const out: React.ReactNode[] = [];
    let cursor = 0;
    matches.forEach((m, mi) => {
      if (m.start > cursor) out.push(...renderTextRun(segment.slice(cursor, m.start), `${keyPrefix}t${mi}`));
      // WHY (card 267 task 10): a conversation read back from Claude Code's record has lost its attachment list, so the recording is found in the words.
      out.push(isRecordingPath(m.path) ? <RecordingBubbleBox key={`${keyPrefix}p${mi}`} path={m.path} /> : <FilepathToken key={`${keyPrefix}p${mi}`} path={m.path} sessionId={sessionId} />);
      cursor = m.end;
    });
    if (cursor < segment.length) out.push(...renderTextRun(segment.slice(cursor), `${keyPrefix}end`));
    return out;
  }

  // Reference tokens (compose-ref.ts) split out from the REMAINING text —
  // they can sit anywhere, interleaved with ordinary words and filepaths.
  // The pill uses tone="on-accent": this bubble is bg-accent, and the
  // composer's neutral pill (tuned for a panel background) would sit at low
  // contrast on it — same reasoning as Button's own on-accent variant.
  const body: React.ReactNode[] = [...attachmentPills];
  const segs = splitComposeRefs(text);
  const pill = (ref: ComposeRef, key: string) => (
    <TokenPill key={key} ref_={ref} onJump={(r) => jumpToRef(r, openFile)} tone="on-accent" />
  );
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    if (seg.type === 'ref') body.push(pill(seg.ref, `ref-${seg.ref.id}-${i}`));
    else {
      // Recordings named in the words (a chat read back without its attachment list) are drawn as sounds too.
      splitRecordingRuns(seg.value).forEach((run, ri) => {
        if (run.type === 'recording') body.push(<RecordingBubbleBox key={`rec-${i}-${ri}`} path={run.path} />);
        else body.push(...renderProseSegment(run.value, `s${i}-${ri}-`));
      });
    }
  }

  // Read aloud (card 267 task 9): the menu offers it on your own messages too (the approved design). The wrapper takes over the 80% cap so the chip can
  // sit across the bubble's top outline, exactly as on a reply.
  const readKey = `user:${message.id}`;
  const reading = useIsReading(readKey);
  const bubble = (
    <div className="relative flex min-w-0 max-w-[80%]">
    <div className={`user-bubble max-w-full break-words rounded-2xl rounded-br-sm bg-accent px-5 py-3 text-sm text-on-accent whitespace-pre-wrap${reading ? ' ring-2 ring-on-accent' : ''}`} data-read-key={readKey} data-read-session={sessionId}>
      {/* WHY: Find indexes authored text, not the optional timestamp beside it. */}
      <span data-message-find-body="0" data-message-find-plain>{body}</span>
      {showTimestamps && (
        <div data-no-read className="bubble-timestamp text-4xs text-on-accent/50 text-right mt-1 -mb-0.5 select-none leading-none">
          {formatBubbleTime(message.timestamp)}
        </div>
      )}
    </div>
    <ReadAloudChip bubbleKey={readKey} />
    </div>
  );
  if (!sendNote) return <div className="flex justify-end px-4 py-2">{bubble}</div>;

  // The wording says what is KNOWN and how (error-message-standards.md): "not-sent" is the computer's record showing it never arrived; "unsure" is
  // the record unable to tell (it restarted, or the question could not be asked), so it claims nothing about a cause.
  // WHY flex-wrap + nowrap buttons: with a second button the row no longer fits a phone, and the buttons were splitting ("Send / again") and running off the
  // screen edge; now the sentence takes its own line and the buttons sit together under it.
  const noteText = sendNote === 'not-sent' ? "This didn't send — your computer never received it." : 'Not sure this was sent.';
  return (
    <div className="px-4 py-2">
      <div className="flex justify-end">{bubble}</div>
      <div className="mt-1 flex flex-wrap items-center justify-end gap-x-2 gap-y-1 text-xs text-fg-dim select-text" role="status" data-send-note={sendNote}>
        <span className="min-w-0 max-w-full">{noteText}</span>
        {onSendAgain && <Button variant="ghost" size="sm" className="whitespace-nowrap" onClick={onSendAgain}>Send again</Button>}
        {/* WHY: before this, a message that did not send could only be sent again. Same ghost style as Send again (Button's sm size already gets the 44px
            touch area on phones); the label says what happens to the bubble, which is the whole difference between the two. */}
        {onDiscard && <Button variant="ghost" size="sm" className="whitespace-nowrap" onClick={onDiscard} aria-label="Discard unsent message">Discard</Button>}
        {onDismiss && <Button variant="ghost" size="sm" className="whitespace-nowrap" onClick={onDismiss} aria-label="Dismiss this note">Dismiss</Button>}
      </div>
    </div>
  );
});
