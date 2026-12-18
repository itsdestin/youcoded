import { useEffect, useState } from 'react';
import { AGY_ACCOUNT_EVENT } from '../components/SignInNotices';
import type { AgyAccountStatus } from '../../shared/agy-account-types';

/** Signed in now, or, while this run has not heard from Antigravity yet, signed in last time. */
const setUpFrom = (s: AgyAccountStatus | null | undefined): boolean => s?.state === 'signed-in' || (s?.state === 'unknown' && s.signedInLastTime === true);

/**
 * Is Antigravity set up on this computer (installed and signed in)? Used by the Settings pages that speak about Antigravity chats.
 * WHY: words and choices about Antigravity chats are for people who can have them; for everyone else they describe something they do not have.
 * WHY three reads (task 20 re-review): nothing asks Antigravity at launch, so a single plain read right after a launch said "no" to someone
 * who uses it. So: what is known now (with what was true last time, which starts nothing) at once; then one fresh check, because this
 * hook runs only while a Settings page that shows Antigravity is open (never at launch); then again whenever a sign-in or out is reported.
 */
export function useAgySetUp({ fresh = true }: { fresh?: boolean } = {}): boolean {
  const [setUp, setSetUp] = useState(false);
  useEffect(() => {
    let live = true;
    const status = (window as any).claude?.antigravity?.status;
    if (typeof status !== 'function') return;
    const read = (refresh: boolean) => Promise.resolve()
      .then(() => status(refresh ? { refresh: true } : undefined))
      .then((s: AgyAccountStatus) => { if (live) setSetUp(setUpFrom(s)); })
      .catch(() => { /* benign: an unread status proves nothing, so what is shown stays as it is */ });
    // WHY chained: the fresh answer must land after the quick one, never be overwritten by it.
    // `fresh: false` (Settings > About): only what is known, so opening About never starts Antigravity to ask.
    void read(false).then(() => (fresh ? read(true) : undefined));
    const onAccount = () => { void read(false); };
    window.addEventListener(AGY_ACCOUNT_EVENT, onAccount);
    return () => { live = false; window.removeEventListener(AGY_ACCOUNT_EVENT, onAccount); };
  }, [fresh]);
  return setUp;
}
