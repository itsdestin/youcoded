// A typed value that is saved only once it makes sense (a time, a money limit). WHY: Settings save as you
// type, and a half-typed time ran at 9:00 while an emptied limit saved as $0, which stops every run.
import React, { useRef, useState } from 'react';
import { TextInput } from '../ui';

type Props = Omit<React.ComponentProps<typeof TextInput>, 'value' | 'onChange' | 'onBlur'> & {
  value: string; valid: (text: string) => boolean; onValid: (text: string) => void;
  /** For a value whose first characters are valid on their own: leaving it unusable undoes the whole edit. */
  undoUnfinished?: boolean;
};

export function CheckedInput({ value, valid, onValid, undoUnfinished, ...rest }: Props) {
  // What is being typed; null = show the saved value (so leaving the field drops a half-typed one).
  const [typed, setTyped] = useState<string | null>(null);
  // WHY remembered: deleting "50" passes through "5", which is valid and was saved on the way. Left empty,
  // the box must go back to 50, not stay at a $5 nobody typed. Not for a time: "8:3" is never saved.
  const atFocus = useRef(value);
  const leave = () => {
    if (undoUnfinished && typed !== null && !valid(typed) && atFocus.current !== value) onValid(atFocus.current);
    setTyped(null);
  };
  return (
    <TextInput {...rest} value={typed ?? value} onFocus={() => { atFocus.current = value; }} onBlur={leave}
      onChange={(e) => { setTyped(e.target.value); if (valid(e.target.value)) onValid(e.target.value); }} />
  );
}

const isTime = (t: string) => /^([01]?\d|2[0-3]):[0-5]\d$/.test(t);
const isMoney = (t: string) => /^\d+(\.\d{0,2})?$/.test(t);

export function TimeInput({ at, onTime, label, className }: { at: string; onTime: (at: string) => void; label: string; className?: string }) {
  return <CheckedInput className={className} value={at} valid={isTime} onValid={onTime} aria-label={label} />;
}

export function LimitInput({ limit, onLimit, className }: { limit: number; onLimit: (n: number) => void; className?: string }) {
  return <CheckedInput undoUnfinished className={className} inputMode="decimal" value={String(limit)} valid={isMoney} onValid={(t) => onLimit(Number(t))} aria-label="Monthly limit in dollars" />;
}
