// The reply box, shared by CommentCard and HighlightHoverCard. Enter sends, Shift+Enter breaks.
import { useState } from 'react';
import { CommentComposer } from './CommentComposer';

interface Props {
  onSend: (text: string) => void;
  /** Lets the hover card stay open while a reply is being typed. */
  onDraftChange?: (hasText: boolean) => void;
  onFocusChange?: (focused: boolean) => void;
  className?: string;
}

export function ReplyField({ onSend, onDraftChange, onFocusChange, className = 'mt-2' }: Props) {
  const [text, setText] = useState('');
  const send = () => {
    if (!text.trim()) return;
    onSend(text);
    setText('');
    onDraftChange?.(false);
  };
  return (
    <CommentComposer
      className={className}
      value={text}
      onChange={(t) => { setText(t); onDraftChange?.(!!t.trim()); }}
      onSubmit={send}
      onFocus={() => onFocusChange?.(true)}
      onBlur={() => onFocusChange?.(false)}
      placeholder="Reply…"
      ariaLabel="Reply"
      sendLabel="Send reply"
    />
  );
}
