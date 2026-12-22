import { useCallback, useEffect, useRef, useState } from 'react';

/** How long the panel slides in; refreshes wait for it (bridge calls during the slide visibly stuttered it). */
const SLIDE_MS = 350;

/**
 * The phone app's version and build, for the About row.
 *
 * WHY read once while Settings is still closed, then refresh quietly (Destin, 2026-11-04: Settings "briefly flash[es]
 * 'loading'"): the panel stays mounted while closed, so the answer is there before the first open. `loading` can only
 * be true if Settings is opened before that first read has answered.
 */
export function usePhoneAbout(open: boolean) {
  const [loading, setLoading] = useState(true);
  const [about, setAbout] = useState<{ version: string; build: string } | null>(null);

  const load = useCallback(() => {
    const read = (window as any).claude?.android?.getAbout?.() ?? { version: 'unknown', build: '' };
    return Promise.resolve(read)
      .then(setAbout)
      .catch(() => { /* keep what is shown; the next open tries again */ })
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => { void load(); }, [load]);

  const openedOnce = useRef(false);
  useEffect(() => {
    if (!open) return;
    if (!openedOnce.current) { openedOnce.current = true; return; } // the startup read covers the first open
    const timer = setTimeout(() => { void load(); }, SLIDE_MS);
    return () => clearTimeout(timer);
  }, [open, load]);

  return { loading, about };
}
