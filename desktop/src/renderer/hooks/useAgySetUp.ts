import { useEffect, useState } from 'react';
import { AGY_ACCOUNT_EVENT } from '../components/SignInNotices';
import type { AgyAccountStatus } from '../../shared/agy-account-types';

/** Signed in now, or last time if not heard from yet. */
const setUpFrom = (s: AgyAccountStatus | null | undefined): boolean => s?.state === 'signed-in' || (s?.state === 'unknown' && s.signedInLastTime === true);

/**
* Is Antigravity set up here? Gates settings words about it. Three reads: what is known now (starts nothing), one fresh check
* (only while a page showing Antigravity is open, never at launch), then on every sign-in or out. A plain read right after
* launch wrongly says no.
*/
export function useAgySetUp({ fresh = true }: { fresh?: boolean } = {}): boolean {
  const [setUp, setSetUp] = useState(false);
  useEffect(() => {
    let live = true;
    const status = window.claude?.antigravity?.status;
    if (typeof status !== 'function') return;
    const read = (refresh: boolean) => Promise.resolve()
      .then(() => status(refresh ? { refresh: true } : undefined))
      .then((s: AgyAccountStatus) => { if (live) setSetUp(setUpFrom(s)); })
      .catch(() => { /* benign: an unread status proves nothing, so what is shown stays as it is */ });
    // Chained so the quick answer cannot overwrite the fresh one. `fresh: false` (About) never starts Antigravity.
    void read(false).then(() => (fresh ? read(true) : undefined));
    const onAccount = () => { void read(false); };
    window.addEventListener(AGY_ACCOUNT_EVENT, onAccount);
    return () => { live = false; window.removeEventListener(AGY_ACCOUNT_EVENT, onAccount); };
  }, [fresh]);
  return setUp;
}
