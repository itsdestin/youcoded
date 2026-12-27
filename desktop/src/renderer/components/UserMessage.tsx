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
// A reference token rides in message.content as an invisible marker (compose-ref.ts); decoded back into the pill.
import { splitComposeRefs, jumpToRef, type ComposeRef } from './context-menu/compose-ref';
import { useOpenFilepath } from '../hooks/useOpenFilepath';
import { TokenPill } from './comments/TokenPill';
import { Button, Callout } from './ui';

interface Props {
  message: ChatMessage;
  sessionId: string;
  showTimestamps: boolean;
  /** `unsure` (cannot tell) or `not-sent` (the computer never got it): shown under the bubble with "Send again". */
  sendNote?: 'unsure' | 'not-sent';
  /** The person's own decision, never automatic: a duplicate is worse than a wait. */
  onSendAgain?: () => void;
  /** Only on `not-sent`: removes the bubble and returns the words to an empty composer. Never sends. */
  onDiscard?: () => void;
  /** Only on `unsure`: hides the note; the message may have arrived. Never sends. */
  onDismiss?: () => void;
}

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
  const openFile = useOpenFilepath(sessionId);
  const content = message.content;

  // message.attachments has the exact picker paths (spaces and all). content = attachments joined + typed text, so
  // strip that prefix; if it does not line up, the regex path handles it.
  const attachments = message.attachments ?? [];
  let text = content;
  const attachmentPills: React.ReactNode[] = [];
  for (let i = 0; i < attachments.length; i++) {
    const p = attachments[i];
    if (!text.startsWith(p)) break;
    text = text.slice(p.length).replace(/^ /, '');
    attachmentPills.push(isRecordingPath(p) ? <RecordingBubbleBox key={`a${i}`} path={p} /> : <FilepathToken key={`a${i}`} path={p} sessionId={sessionId} attachedAt={message.timestamp} />);
    if (i < attachments.length - 1 || text.length > 0) attachmentPills.push(' ');
  }

  // A model that cannot hear gets a written copy of a recording; the bubble hides it, only when the message really
  // carries a recording.
  if (attachments.some(isRecordingPath) || splitRecordingRuns(content).some((r) => r.type === 'recording')) text = stripWrittenCopies(text);

  // Filepaths become clickable pills. A reloaded transcript loses the attachment list, so those render from text.
  function renderProseSegment(segment: string, keyPrefix: string): React.ReactNode[] {
    const matches = detectFilepaths(segment);
    if (matches.length === 0) return renderTextRun(segment, keyPrefix);
    const out: React.ReactNode[] = [];
    let cursor = 0;
    matches.forEach((m, mi) => {
      if (m.start > cursor) out.push(...renderTextRun(segment.slice(cursor, m.start), `${keyPrefix}t${mi}`));
      // No attachment list on a reloaded conversation: find the recording in the words.
      out.push(isRecordingPath(m.path) ? <RecordingBubbleBox key={`${keyPrefix}p${mi}`} path={m.path} /> : <FilepathToken key={`${keyPrefix}p${mi}`} path={m.path} sessionId={sessionId} />);
      cursor = m.end;
    });
    if (cursor < segment.length) out.push(...renderTextRun(segment.slice(cursor), `${keyPrefix}end`));
    return out;
  }

  // Reference tokens can sit anywhere. tone="on-accent" because the bubble is bg-accent.
  const body: React.ReactNode[] = [...attachmentPills];
  const segs = splitComposeRefs(text);
  const pill = (ref: ComposeRef, key: string) => (
    <TokenPill key={key} ref_={ref} onJump={(r) => jumpToRef(r, openFile)} tone="on-accent" />
  );
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    if (seg.type === 'ref') body.push(pill(seg.ref, `ref-${seg.ref.id}-${i}`));
    else {
      splitRecordingRuns(seg.value).forEach((run, ri) => {
        if (run.type === 'recording') body.push(<RecordingBubbleBox key={`rec-${i}-${ri}`} path={run.path} />);
        else body.push(...renderProseSegment(run.value, `s${i}-${ri}-`));
      });
    }
  }

  // The wrapper takes over the 80% cap so the Read aloud chip sits across the bubble's top outline.
  const readKey = `user:${message.id}`;
  const reading = useIsReading(readKey);
  // Say only what is known (error-message-standards.md): "unsure" claims no cause. The Callout sits inside the
  // bubble, coloured from the bubble (surface="on-accent") so red and amber stay readable.
  const notSent = sendNote === 'not-sent';
  const note = sendNote && (
    <div className="mt-2.5 whitespace-normal select-text" data-send-note={sendNote}>
      <Callout tone={notSent ? 'danger' : 'warning'} surface="on-accent" compact role="status"
        actions={(onDiscard || onDismiss || onSendAgain) && <>
          {onDiscard && <Button variant="on-accent-outline" size="sm" className="whitespace-nowrap" onClick={onDiscard} aria-label="Discard unsent message">Discard</Button>}
          {onDismiss && <Button variant="on-accent-outline" size="sm" className="whitespace-nowrap" onClick={onDismiss}>Dismiss</Button>}
          {onSendAgain && <Button variant="on-accent-solid" size="sm" className="whitespace-nowrap" onClick={onSendAgain}>Send again</Button>}
        </>}>
        {notSent ? "This didn't send — your computer never received it." : 'Not sure this was sent.'}
      </Callout>
    </div>
  );

  const bubble = (
    <div className="user-bubble-wrap relative flex min-w-0 max-w-[80%]">
    <div className={`user-bubble max-w-full break-words rounded-2xl rounded-br-sm bg-accent px-5 py-3 text-sm text-on-accent whitespace-pre-wrap${reading ? ' ring-2 ring-on-accent' : ''}`} data-read-key={readKey} data-read-session={sessionId}>
      {/* Find indexes authored text, not the timestamp. */}
      <span data-message-find-body="0" data-message-find-plain>{body}</span>
      {showTimestamps && (
        <div data-no-read className="bubble-timestamp text-4xs text-on-accent/50 text-right mt-1 -mb-0.5 select-none leading-none">
          {formatBubbleTime(message.timestamp)}
        </div>
      )}
      {note}
    </div>
    <ReadAloudChip bubbleKey={readKey} />
    </div>
  );
  return <div className="flex justify-end px-4 py-2">{bubble}</div>;
});
