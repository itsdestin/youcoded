import { useCallback, useEffect, useRef, useState } from 'react';

/** One optional number kept by the computer (step guard, spending pause): loads it, saves commits in order, rolls a
 *  failed save back and offers it again. */
export function useSavedNumber({ read, write, loadFailed, saveFailed }: {
  read: () => Promise<number | null>;
  write: (value: number | null) => Promise<number | null>;
  loadFailed: string;
  saveFailed: string;
}) {
  const [saved, setSaved] = useState<number | null>(null);
  const savedRef = useRef<number | null>(null);
  const pendingRef = useRef<number | null | undefined>(undefined);
  const writingRef = useRef(false);
  const mountedRef = useRef(true);
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [ioError, setIoError] = useState<string | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [retryValue, setRetryValue] = useState<number | null | undefined>();
  useEffect(() => () => { mountedRef.current = false; }, []);
  const load = useCallback(async () => {
    setLoading(true); setIoError(null);
    try {
      const value = await read();
      if (!mountedRef.current) return;
      savedRef.current = value; setSaved(value); setLoaded(true);
    } catch {
      if (!mountedRef.current) return;
      setLoaded(false); setIoError(loadFailed);
    } finally { if (mountedRef.current) setLoading(false); }
  }, [read, loadFailed]);
  useEffect(() => { void load(); }, [load]);

  const drainWrites = useCallback(async () => {
    if (writingRef.current) return;
    writingRef.current = true; setSaving(true);
    // Serialize writes: rapid commits must win in order.
    while (pendingRef.current !== undefined) {
      const value = pendingRef.current;
      pendingRef.current = undefined;
      const previous = savedRef.current;
      setSaved(value); setIoError(null); setValidationError(null); setRetryValue(undefined);
      try {
        const persisted = await write(value);
        if (!mountedRef.current) return;
        savedRef.current = persisted; setSaved(persisted);
      } catch {
        if (!mountedRef.current) return;
        // A newer commit wins over the failed one; clearing the queue would drop the user's intent.
        if (pendingRef.current !== undefined) {
          setSaved(previous);
          continue;
        }
        setSaved(previous); setRetryValue(value);
        setIoError(saveFailed);
        break;
      }
    }
    writingRef.current = false;
    if (mountedRef.current) setSaving(false);
  }, [write, saveFailed]);
  const save = useCallback((value: number | null) => {
    pendingRef.current = value;
    void drainWrites();
  }, [drainWrites]);
  const retry = () => { if (retryValue !== undefined) save(retryValue); else void load(); };
  return { saved, loading, disabled: loading || saving || !loaded, ioError, validationError, save, retry, reject: setValidationError };
}
