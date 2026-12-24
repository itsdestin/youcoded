import { useCallback, useEffect, useRef, useState } from 'react';
import { ErrorState } from '../components/ui';
import { plainMessage, isUnsupportedHere } from '../utils/ipc-error';

interface SaveFailure { message: string; details?: string; retry: () => void }

/**
* "Couldn't save X" notices for small settings in a popup. Only a real failure (false,
* `{ok:false}` or a rejection; slow is not) shows one and runs `snapBack`. Results after close
* or superseded by a newer save of the same control are ignored; a later success or closing
* clears it. `open` = is the popup showing.
*/
export function useSaveNotice(open: boolean) {
  const [failures, setFailures] = useState<Record<string, SaveFailure>>({});
  const generation = useRef(0);
  /** Per control: newest save number, running count, newest outcome. */
  const seq = useRef<Record<string, number>>({});
  const inFlight = useRef<Record<string, number>>({});
  const newest = useRef<Record<string, { failed: boolean; details: string; unsupported: boolean }>>({});

  // Closing or reopening starts a new generation.
  useEffect(() => {
    generation.current += 1;
    seq.current = {}; inFlight.current = {}; newest.current = {};
    setFailures((f) => (Object.keys(f).length ? {} : f)); // no new object when there is nothing to clear
    return () => { generation.current += 1; };
  }, [open]);

  /**
   * One save of `key`. `retry` must read the control's CURRENT value, not capture the failed one.
   * `message` replaces "Couldn't save <label>" for an action that is not a setting.
   */
  const run = useCallback(async (
    key: string,
    label: string,
    save: () => Promise<unknown>,
    snapBack: () => void,
    retry: () => void,
    message = `Couldn't save ${label}`,
  ) => {
    const gen = generation.current;
    const mine = (seq.current[key] = (seq.current[key] ?? 0) + 1);
    inFlight.current[key] = (inFlight.current[key] ?? 0) + 1;
    let failed = false;
    let unsupported = false; // not allowed / not available on this client: the control goes back, but no "Couldn't save" notice
    let details = '';
    try {
      const r = await save();
      if (isUnsupportedHere(r)) { failed = true; unsupported = true; }
      if (r === false || (r && typeof r === 'object' && (r as { ok?: unknown }).ok === false)) {
        failed = true;
        const err = (r as { error?: unknown } | null)?.error;
        details = typeof err === 'string' ? err : '';
      }
    } catch (e) {
      failed = true;
      if (isUnsupportedHere(e)) unsupported = true; else details = plainMessage(e, '');
    }
    if (gen !== generation.current) return; // popup closed, or unmounted: nothing to say
    inFlight.current[key] -= 1;
    // Only the NEWEST save decides.
    if (mine === seq.current[key]) newest.current[key] = { failed, details, unsupported };
    // Wait for all saves of this control to settle, so screen and disk cannot end up disagreeing.
    if (inFlight.current[key] > 0) return;
    const outcome = newest.current[key];
    if (!outcome || !outcome.failed) {
      setFailures((f) => { if (!f[key]) return f; const { [key]: _gone, ...rest } = f; return rest; });
      return;
    }
    snapBack();
    if (outcome.unsupported) return;
    setFailures((f) => ({ ...f, [key]: { message, details: outcome.details || undefined, retry } }));
  }, []);

  /** The notice for one control, or null. */
  const notice = (key: string, className?: string) => {
    const f = failures[key];
    if (!f) return null;
    return (
      <ErrorState variant="inline" className={className} message={f.message} details={f.details}
        onRetry={() => { setFailures((x) => { const { [key]: _gone, ...rest } = x; return rest; }); f.retry(); }} />
    );
  };

  return { run, notice };
}
