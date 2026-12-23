// Post-sign-in prompt for a handle (needed to be discoverable). Skippable, and a skip persists.

import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useAccount } from '../state/account-context';
import { featureWorks } from '../feature-gate';
import { Button, Dialog, FieldError, InputGroup, OneJobCard, OneJobHint, OneJobLabel } from './ui';
import { useScreenOpen } from '../shoot-mode';

// Skip flag, keyed by account id so one user's skip doesn't suppress another's. The legacy
// global key is read as a fallback, never written.
const LEGACY_DISMISS_KEY = 'youcoded-handle-prompt-dismissed';
const dismissKey = (userId: string) => `youcoded-handle-prompt-dismissed:${userId}`;

export default function HandlePrompt() {
  const { signedIn, user, setHandle } = useAccount();
  const [open, setOpen] = useState(false);
  // photo-only build: `?signedIn=1&handleMissing=1` opens it via the effect below.
  useScreenOpen('handle-prompt', () => {});

  // Once answered or dismissed, don't reopen when refresh() re-fires the effect.
  const closedRef = useRef(false);

  // Open when signed in, no handle and not dismissed.
  useEffect(() => {
    // Not from a browser or paired phone, which cannot save one.
    if (closedRef.current || !featureWorks('account')) return;
    // This account's key, else the legacy global one.
    const dismissed = user
      ? localStorage.getItem(dismissKey(user.id)) === '1' ||
        localStorage.getItem(LEGACY_DISMISS_KEY) === '1'
      : false;
    setOpen(Boolean(signedIn && user && !user.handle && !dismissed));
  }, [signedIn, user]);

  if (!open || !user) return null;
  return <HandlePromptPopup userId={user.id} setHandle={setHandle} closedRef={closedRef} setOpen={setOpen} />;
}

// Mounted only while open so the input's initial state seeds cleanly.
function HandlePromptPopup({
  userId,
  setHandle,
  closedRef,
  setOpen,
}: {
  userId: string;
  setHandle: (handle: string) => Promise<void>;
  closedRef: React.MutableRefObject<boolean>;
  setOpen: (open: boolean) => void;
}) {
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Skip persists the per-account key only.
  const skip = () => {
    localStorage.setItem(dismissKey(userId), '1');
    closedRef.current = true;
    setOpen(false);
  };

  // ESC calls the popup's onClose (`skip`); don't add a second useEscClose.

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      await setHandle(draft.trim());
      // A claimed handle: close without the dismissal flag.
      closedRef.current = true;
      setOpen(false);
    } catch (err) {
      // The server's message (taken / reserved / invalid).
      setError(err instanceof Error ? err.message : 'Could not set handle');
    } finally {
      setSaving(false);
    }
  };

  return createPortal(
    <>
      {/* Scrim click skips. Shared one-job card, as in Rename session and Connect OpenRouter. */}
      <Dialog open onClose={skip} size="panel" title="Pick a handle" screen="handle-prompt">
        <OneJobCard actions={<>
          <Button onClick={() => void save()} disabled={saving || draft.trim().length === 0}>
            {saving ? 'Saving…' : 'Save'}
          </Button>
          <Button variant="secondary" onClick={skip}>Skip for now</Button>
        </>}>
          <div>
            <OneJobLabel htmlFor="handle-prompt-input">Handle</OneJobLabel>
            {/* "@" prefix. */}
            <InputGroup size="md">
              <span className="pl-3 text-xs text-fg-muted select-none">@</span>
              <InputGroup.Field
                id="handle-prompt-input"
                className="pl-0"
                autoFocus
                value={draft}
                onChange={(e) => { setDraft(e.target.value); setError(null); }}
                onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && draft.trim().length > 0 && !saving) void save(); }}
              />
            </InputGroup>
            {/* Plain words, no glyphs. */}
            {error && <FieldError as="p" className="mt-1.5">{error}</FieldError>}
            {/* Grey words sit under the box. */}
            <OneJobHint>Friends will find you by your handle — like a username. You can change it later in Settings → Account.</OneJobHint>
          </div>
        </OneJobCard>
      </Dialog>
    </>,
    document.body,
  );
}
