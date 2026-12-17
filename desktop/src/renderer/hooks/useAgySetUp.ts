import { useEffect, useState } from 'react';

/**
 * Is Antigravity set up on this computer (installed and signed in)? False until the answer arrives, and wherever the app cannot run it.
 * WHY: words and choices about Antigravity chats are for people who can have them; for everyone else they describe something they do not have.
 * WHY no refresh: the last known answer is enough to decide what to say, and asking afresh starts Antigravity.
 */
export function useAgySetUp(): boolean {
  const [setUp, setSetUp] = useState(false);
  useEffect(() => {
    let live = true;
    const status = (window as any).claude?.antigravity?.status;
    if (typeof status !== 'function') return;
    Promise.resolve().then(() => status())
      .then((s: { state?: string } | null | undefined) => { if (live) setSetUp(s?.state === 'signed-in'); })
      .catch(() => { /* benign: not known, so nothing about Antigravity is said */ });
    return () => { live = false; };
  }, []);
  return setUp;
}
