import { useCallback, useEffect, useRef, useState } from 'react';

/** Panel slide duration; refreshing during it stutters the animation. */
const SLIDE_MS = 350;

/** The phone app's version and build for About, read while Settings is closed to avoid a "Loading..." flash. */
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
