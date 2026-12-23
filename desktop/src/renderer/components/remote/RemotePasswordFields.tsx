// Settings → Remote access: the password, typed twice. The hook refuses to save until the two match.
import React, { useRef, useState } from 'react';
import { Button, FieldError, InputGroup } from '../ui';
import { PasswordReveal, PASSWORD_INPUT_PROPS } from './PasswordReveal';

export function RemotePasswordFields({ value, confirm, onValue, onConfirm, onSave, status, hasPassword, hostOnly }: {
  value: string;
  confirm: string;
  onValue: (v: string) => void;
  onConfirm: (v: string) => void;
  onSave: () => void;
  status: 'idle' | 'saving' | 'saved' | 'too-short';
  hasPassword: boolean;
  /** A remote screen cannot change it: one greyed box, nothing to confirm or reveal. */
  hostOnly: boolean;
}) {
  const [shown, setShown] = useState(false);
  // True once the second box was left (or Enter pressed): a short entry is then wrong, not unfinished.
  const [finished, setFinished] = useState(false);
  const confirmRef = useRef<HTMLInputElement>(null);
  const matches = confirm === value;
  const mismatch = !!confirm && !matches && (finished || !value.startsWith(confirm));
  const canSave = !hostOnly && !!value.trim() && matches && status !== 'saving';

  const onEnter = (e: React.KeyboardEvent, act: () => void) => {
    // Not while an IME word is being confirmed.
    if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
    e.preventDefault();
    act();
  };

  // A text box's own action is a small filled button inside it.
  const setButton = (
    <Button size="sm" onClick={onSave} disabled={!canSave}>
      {status === 'saved' ? '✓' : status === 'saving' ? '...' : 'Set'}
    </Button>
  );

  return (
    <>
      <InputGroup size="sm">
        <InputGroup.Field
          type={shown ? 'text' : 'password'}
          {...PASSWORD_INPUT_PROPS}
          placeholder={hasPassword ? 'Change password...' : 'Set password...'}
          value={value}
          onChange={(e) => onValue(e.target.value)}
          onKeyDown={(e) => onEnter(e, () => confirmRef.current?.focus())}
          aria-label="Remote access password"
          disabled={hostOnly}
        />
        {hostOnly ? setButton : <PasswordReveal shown={shown} onToggle={() => setShown((v) => !v)} />}
      </InputGroup>
      {!hostOnly && (
        <InputGroup size="sm">
          <InputGroup.Field
            ref={confirmRef}
            type={shown ? 'text' : 'password'}
            {...PASSWORD_INPUT_PROPS}
            placeholder="Confirm password"
            value={confirm}
            onChange={(e) => { setFinished(false); onConfirm(e.target.value); }}
            onBlur={() => setFinished(true)}
            onKeyDown={(e) => onEnter(e, () => { setFinished(true); if (canSave) onSave(); })}
            aria-label="Confirm remote access password"
          />
          {setButton}
        </InputGroup>
      )}
      {mismatch && <FieldError as="p">Passwords don't match.</FieldError>}
    </>
  );
}
