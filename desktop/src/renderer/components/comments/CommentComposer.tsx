// The one text box with a send arrow inside it, for replies and new comments (panel draft and
// floating box), so caret, text and arrow line up identically in all three.
import React, { useRef, useState } from 'react';
import { useEscInField } from '../../hooks/use-esc-close';
import { Button } from '../ui/Button';
import { InputGroup } from '../ui/InputGroup';
import { FIELD_SIZE, FIELD_TEXT } from '../ui/field';

// Starts one line tall, grows to a cap, then scrolls. CSS `field-sizing` avoids measuring per
// keystroke (performance.md rule 6).
const GROW_STYLE = { fieldSizing: 'content', maxHeight: '14em', overflowY: 'auto' } as React.CSSProperties;

interface Props {
  value: string;
  onChange: (text: string) => void;
  /** Enter (without Shift) and the arrow. */
  onSubmit: () => void;
  onEscape?: () => void;
  onFocus?: () => void;
  onBlur?: () => void;
  placeholder: string;
  ariaLabel: string;
  sendLabel: string;
  textRef?: React.Ref<HTMLTextAreaElement>;
  /** Floating box only: stops the arrow's mousedown from blurring the field,
   *  so its click-away listener never races the arrow's own click. */
  keepFocusOnSend?: boolean;
  className?: string;
}

export function CommentComposer({
  value, onChange, onSubmit, onEscape, onFocus, onBlur, placeholder, ariaLabel, sendLabel, textRef, keepFocusOnSend, className = '',
}: Props) {
  const fieldRef = useRef<HTMLTextAreaElement | null>(null);
  const [focused, setFocused] = useState(false);
  // With no Escape of its own the box is just left, keeping what was typed.
  useEscInField(focused, () => (onEscape ? onEscape() : fieldRef.current?.blur()));
  return (
    // The caller's spacing goes on a plain wrapper: design lint can't check a
    // className built at runtime on a primitive, so InputGroup's stays static.
    <div className={className}>
    <InputGroup size="sm" className="w-full">
      <textarea
        ref={textRef}
        rows={1}
        style={GROW_STYLE}
        aria-label={ariaLabel}
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); onSubmit(); }
          else if (e.key === 'Escape' && onEscape) { e.preventDefault(); onEscape(); }
        }}
        onFocus={(e) => { fieldRef.current = e.target; setFocused(true); onFocus?.(); }}
        onBlur={() => { setFocused(false); onBlur?.(); }}
        // Bare (the wrapper has the border), same tokens as InputGroup.Field. data-edit-menu: our
        // cut/copy/paste menu (Electron has none). scroll-mask fades overflow past the cap.
        className={`scroll-mask flex-1 min-w-0 bg-transparent border-0 outline-none resize-none leading-snug ${FIELD_TEXT} ${FIELD_SIZE.sm}`}
        data-edit-menu
      />
      {/* self-end: stays beside the last line as the text grows. */}
      <Button
        size="icon-xs"
        aria-label={sendLabel}
        disabled={!value.trim()}
        onMouseDown={keepFocusOnSend ? (e) => e.preventDefault() : undefined}
        onClick={onSubmit}
        className="mr-0.5 self-end mb-1"
      >
        <svg className="w-2.5 h-2.5 text-on-accent" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5} aria-hidden>
          <path strokeLinecap="round" strokeLinejoin="round" d="M5 12h14M12 5l7 7-7 7" />
        </svg>
      </Button>
    </InputGroup>
    </div>
  );
}
