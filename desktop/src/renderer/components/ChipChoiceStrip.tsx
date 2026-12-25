import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { QuickChip } from './QuickChips';
import { Button, CloseButton } from './ui';
import { useEscClose } from '../hooks/use-esc-close';
import { useScreenOpen, ScreenMark } from '../shoot-mode';

// Asks what a quick chip should do when the message box already has words. The draft stays in
// InputBar (performance rule 5). Escape closes; focus goes to "Add to end", never Replace, so
// a stray Enter cannot discard the draft.
function ChipChoiceStrip({ onReplace, onAdd, onClose, focusAdd }: { onReplace: () => void; onAdd: () => void; onClose: () => void; focusAdd: boolean }) {
  // notPopup: as a popup it would make permission/question cards ignore Enter while open.
  useEscClose(true, onClose, { notPopup: true });
  const addRef = useRef<HTMLButtonElement>(null);
  // Not on touch: focusing a button drops the phone keyboard.
  useEffect(() => { if (focusAdd) addRef.current?.focus(); }, [focusAdd]);
  return (
    // Stop Enter here, or a card's window-level handler answers the same key press.
    <div className="px-2 sm:px-3 pb-1.5" data-chip-choice-strip role="group" aria-label="What should the quick chip do?"
      onKeyDown={(e) => { if (e.key === 'Enter') e.stopPropagation(); }}>
      <div className="layer-surface flex flex-wrap items-center gap-x-2 gap-y-1.5 rounded-xl px-3 py-2 shadow-lg">
        <div className="text-3xs text-fg-muted select-none shrink-0">You have words in the box</div>
        <div className="flex items-center gap-2 ml-auto">
          <Button ref={addRef} variant="secondary" size="sm" onClick={onAdd}>Add to end</Button>
          <Button variant="primary" size="sm" onClick={onReplace}>Replace</Button>
          <CloseButton label="Cancel" onClick={onClose} />
        </div>
        <ScreenMark name="chat/chip-choice" />
      </div>
    </div>
  );
}

/** The chip question's state and rules. The draft stays in InputBar, read and written through
 *  `textRef`/`setText` (performance rule 5). */
export function useChipChoice(
  textRef: React.MutableRefObject<string>,
  setText: (v: string) => void,
  inputRef: React.RefObject<HTMLTextAreaElement | null>,
  sessionId: string,
  text: string,
  /** Runs the chip's read and write once dictation cannot wipe it (useComposerVoice endDictation). */
  beforeFill?: (write: () => void) => void,
) {
  const [pending, setPending] = useState<{ chip: QuickChip; touch: boolean } | null>(null);
  useEffect(() => { setPending(null); }, [sessionId]); // a question about one chat's box must not follow to another
  // Box emptied (cleared or sent): nothing left to ask about.
  useEffect(() => { if (!text.trim()) setPending(null); }, [text]);
  const fill = useCallback((value: string) => {
    setText(value);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.setSelectionRange(value.length, value.length);
    });
  }, [setText, inputRef]);
  // Chips never overwrite typed words or send by themselves. Touch is read from the click's
  // pointerType, so no window-wide listeners (performance rule 2).
  const onChip = useCallback((chip: QuickChip, t?: string) => {
    const run = () => { if (textRef.current.trim()) setPending({ chip, touch: t === 'touch' || t === 'pen' }); else fill(chip.prompt); };
    if (beforeFill) beforeFill(run); else run();
  }, [textRef, fill, beforeFill]);
  const answer = useCallback((how: 'replace' | 'add' | 'close') => {
    const chip = pending?.chip;
    setPending(null);
    if (!chip || how === 'close') { inputRef.current?.focus(); return; }
    const write = () => {
      const cur = textRef.current;
      fill(how === 'replace' || !cur.trim() ? chip.prompt : `${cur}${/\s$/.test(cur) ? '' : ' '}${chip.prompt}`);
    };
    // Dictation may have started since the question opened: end it first, or its next words overwrite the answer.
    if (beforeFill) beforeFill(write); else write();
  }, [pending, textRef, inputRef, fill, beforeFill]);
  useScreenOpen('chat/chip-choice', () => { setText('Draft a reply to Maya about Thursday'); setPending({ chip: { label: 'Inbox', prompt: 'Check my inbox' }, touch: false }); });
  const strip = pending ? <ChipChoiceStrip onReplace={() => answer('replace')} onAdd={() => answer('add')} onClose={() => answer('close')} focusAdd={!pending.touch} /> : null;
  return { onChip, strip };
}
