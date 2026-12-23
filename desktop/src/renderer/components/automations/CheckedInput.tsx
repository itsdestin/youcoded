// A typed value that is saved only once it makes sense (a time, a money limit). WHY: Settings save as you
// type, and a half-typed time ran at 9:00 while an emptied limit saved as $0, which stops every run.
import React, { useState } from 'react';
import { TextInput } from '../ui';

type Props = Omit<React.ComponentProps<typeof TextInput>, 'value' | 'onChange' | 'onBlur'> & {
  value: string; valid: (text: string) => boolean; onValid: (text: string) => void;
};

export function CheckedInput({ value, valid, onValid, ...rest }: Props) {
  // What is being typed; null = show the saved value (so leaving the field drops a half-typed one).
  const [typed, setTyped] = useState<string | null>(null);
  return (
    <TextInput {...rest} value={typed ?? value} onBlur={() => setTyped(null)}
      onChange={(e) => { setTyped(e.target.value); if (valid(e.target.value)) onValid(e.target.value); }} />
  );
}

const isTime = (t: string) => /^([01]?\d|2[0-3]):[0-5]\d$/.test(t);
const isMoney = (t: string) => /^\d+(\.\d{0,2})?$/.test(t);

export function TimeInput({ at, onTime, label, className }: { at: string; onTime: (at: string) => void; label: string; className?: string }) {
  return <CheckedInput className={className} value={at} valid={isTime} onValid={onTime} aria-label={label} />;
}

export function LimitInput({ limit, onLimit, className }: { limit: number; onLimit: (n: number) => void; className?: string }) {
  return <CheckedInput className={className} inputMode="decimal" value={String(limit)} valid={isMoney} onValid={(t) => onLimit(Number(t))} aria-label="Monthly limit in dollars" />;
}
