import { useCallback, useEffect, useRef } from 'react';
import { announceFailed } from '../utils/announce';

/** Saves new-session defaults and toasts a real failure (rejection, null, false, {ok:false}; slow is not). The screen goes
*  back to the last value KNOWN saved, only once every save of the batch settled; nothing after unmount. */
export function useDefaultsSaver<D extends object>(
  defaults: D,
  setDefaults: (d: D) => void,
  save: (updates: Partial<D>) => Promise<unknown> | undefined,
) {
  const saved = useRef<D>(defaults);
  const shown = useRef<D>(defaults);
  const inFlight = useRef(0);
  const failedInBatch = useRef(false);
  const lastWhy = useRef<unknown>(undefined);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  // A re-read while nothing is saving is the new truth.
  if (inFlight.current === 0) { saved.current = defaults; shown.current = defaults; }

  return useCallback(async (updates: Partial<D>) => {
    const merged = { ...shown.current, ...updates } as D;
    shown.current = merged;
    setDefaults(merged);
    inFlight.current += 1;
    let failed = false;
    let why: unknown;
    try {
      const r = await save(updates);
      // The channel answers null when the write failed; undefined = no channel (older host).
      if (r === null || r === false || (r && typeof r === 'object' && (r as { ok?: unknown }).ok === false)) { failed = true; why = (r as { error?: unknown } | null)?.error; }
    } catch (e) { failed = true; why = e; }
    inFlight.current -= 1;
    if (failed) { failedInBatch.current = true; lastWhy.current = why; } else saved.current = { ...saved.current, ...updates } as D;
    if (inFlight.current > 0) return;
    // Complain only if the screen differs from what is saved.
    const hadFailure = failedInBatch.current; failedInBatch.current = false;
    if (!hadFailure || !alive.current || JSON.stringify(shown.current) === JSON.stringify(saved.current)) return;
    shown.current = saved.current;
    setDefaults(saved.current);
    announceFailed('save this setting', lastWhy.current);
  }, [save, setDefaults]);
}
