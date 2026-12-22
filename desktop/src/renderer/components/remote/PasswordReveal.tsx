// The show/hide eye inside a password box, as on the admin password card.
import React, { useState } from 'react';
import { Button, InputGroup } from '../ui';
import { EyeIcon, EyeOffIcon } from '../Icons';

export function PasswordReveal({ shown, onToggle, disabled }: { shown: boolean; onToggle: () => void; disabled?: boolean }) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      aria-label={shown ? 'Hide password' : 'Show password'}
      aria-pressed={shown}
      disabled={disabled}
      // The cursor stays in the box being typed in.
      onMouseDown={(e) => e.preventDefault()}
      onClick={onToggle}
    >
      {shown ? <EyeOffIcon className="w-3.5 h-3.5" /> : <EyeIcon className="w-3.5 h-3.5" />}
    </Button>
  );
}

/** A revealed password is plain text: keep the keyboard from changing or learning it. */
export const PASSWORD_INPUT_PROPS = { spellCheck: false, autoCapitalize: 'off', autoCorrect: 'off', autoComplete: 'off' } as const;

/** One password box with its eye. Hidden again whenever it is mounted afresh (a closed form or window). */
export function PasswordBox(props: Omit<React.InputHTMLAttributes<HTMLInputElement>, 'type' | 'size'>) {
  const [shown, setShown] = useState(false);
  return (
    <InputGroup size="sm" className="w-full">
      <InputGroup.Field type={shown ? 'text' : 'password'} {...PASSWORD_INPUT_PROPS} {...props} />
      <PasswordReveal shown={shown} onToggle={() => setShown((v) => !v)} />
    </InputGroup>
  );
}
