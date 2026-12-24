import { fingerSized } from '../../device';
import React, { useEffect, useRef, useState } from 'react';
import type { PasswordAsk } from '../../../shared/types';
import { Button, Callout, InputGroup } from '../ui';
import { announceFailed } from '../../utils/announce';
import { EyeIcon, EyeOffIcon } from '../Icons';

/**
 * The admin password card, shown on a RUNNING Bash card whose sudo is waiting. Every word is
 * the app's own: a command can set sudo's prompt to anything, so it is never shown, and the
 * command line comes from the real sudo process. No Skip; the chat's Stop backs out.
 */
export function AdminPasswordPrompt({ ask, onSubmit }: {
  ask: PasswordAsk;
  /** Rejects when the password did not get through. */
  onSubmit?: (password: string) => void | Promise<void>;
}) {
  const [value, setValue] = useState('');
  const [shown, setShown] = useState(false);
  const [sending, setSending] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  // Focus the field: a password typed into the message box would reach the assistant.
  useEffect(() => { inputRef.current?.focus(); }, [ask.requestId, ask.triesLeft]);

  // A new ask or a wrong try empties and hides the field. `requestId` too: two asks can share a
  // triesLeft.
  useEffect(() => { setValue(''); setShown(false); setSending(false); }, [ask.requestId, ask.triesLeft]);

  const submit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!value || sending) return;
    setSending(true);
    const typed = value;
    setValue('');
    // A dropped connection at Confirm: nothing will ever answer, so give the field back. Never resent or kept.
    try { await onSubmit?.(typed); }
    catch (err) { setSending(false); announceFailed('send the password', err); }
  };

  // Enter is handled here and calls the same submit().
  const onFieldKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter' || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
    e.preventDefault();
    void submit();
  };

  const wrong = typeof ask.triesLeft === 'number';
  const pad = fingerSized() ? 'py-1.5' : 'py-0.5';

  return (
    <form className="px-3 py-2 space-y-2 border-t border-edge bg-inset/30" data-testid="admin-password-prompt" onSubmit={(e) => { void submit(e); }}>
      <div className="space-y-0.5">
        <p className="text-xs font-medium text-fg-2">Enter your computer password</p>
        <p className="text-2xs text-fg-dim leading-relaxed">To run this with full control of your computer:</p>
      </div>
      {/* A script asking for admin partway is the shape of an attack, so who asks stands out. */}
      {ask.via && (
        <Callout tone="info" title={`Asked partway through ${ask.via}`}>
          Only type your password if you expected this step.
        </Callout>
      )}
      <p className="text-2xs leading-relaxed text-fg-2 bg-inset/70 px-2 py-1.5 rounded-sm break-all font-mono">
        {ask.command}
      </p>
      {wrong && (
        <div role="alert">
          <Callout tone="warning" title="Wrong password">
            {ask.triesLeft === 1
              ? '1 try left. Another wrong one may lock you out of admin actions for about 10 minutes.'
              : `${ask.triesLeft} tries left.`}
          </Callout>
        </div>
      )}
      <InputGroup size="sm" disabled={sending}>
        {/* Keep browsers and password managers from saving it, and spellcheck from sending it. */}
        <InputGroup.Field
          ref={inputRef}
          type={shown ? 'text' : 'password'}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={onFieldKeyDown}
          placeholder="Password"
          aria-label="Your computer password"
          autoComplete="off"
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          data-1p-ignore
          data-lpignore="true"
          disabled={sending}
        />
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={shown ? 'Hide password' : 'Show password'}
          aria-pressed={shown}
          onClick={() => { setShown((v) => !v); inputRef.current?.focus(); }}
        >
          {shown ? <EyeOffIcon className="w-3.5 h-3.5" /> : <EyeIcon className="w-3.5 h-3.5" />}
        </Button>
        <button
          type="submit"
          disabled={sending || !value}
          className={`px-2.5 ${pad} text-xs font-medium rounded-md bg-green-400/60 hover:bg-green-400/80 text-green-100 transition-colors disabled:opacity-50 shrink-0`}
        >
          Confirm
        </button>
      </InputGroup>
    </form>
  );
}
