import { useEffect, useRef, useState } from 'react';

const RECHECK_MS = 1_000;

/**
 * Whether the phone says its Tailscale is off, asked while `active`. A phone that would not say (`on: null`)
 * and a computer's browser (no such call) read as not off: this never guesses. `onBack` runs when it goes from
 * off to on, because an attempt begun while it was off hangs for its whole time limit.
 */
export function useTailscaleOff(active: boolean, onBack?: () => void): boolean {
  const [off, setOff] = useState(false);
  const back = useRef(onBack);
  back.current = onBack;
  useEffect(() => {
    if (!active) { setOff(false); return undefined; }
    const ask = (window as any).claude?.android?.tailscaleStatus as (() => Promise<{ on: boolean | null }>) | undefined;
    if (!ask) return undefined;
    let live = true;
    let wasOff = false;
    const check = async () => {
      const on = await Promise.resolve(ask()).then((s) => s?.on ?? null, () => null);
      if (!live) return;
      setOff(on === false);
      if (on === false) wasOff = true;
      else if (on === true && wasOff) { wasOff = false; back.current?.(); }
    };
    let poll: ReturnType<typeof setInterval> | undefined;
    const run = () => {
      clearInterval(poll);
      if (document.visibilityState === 'hidden') return;
      void check();
      poll = setInterval(() => { void check(); }, RECHECK_MS);
    };
    run();
    document.addEventListener('visibilitychange', run);
    return () => { live = false; clearInterval(poll); document.removeEventListener('visibilitychange', run); };
  }, [active]);
  return off;
}

/** Opens the Tailscale app, or its store page when it is not installed. */
export function openTailscale(): void {
  void (window as any).claude?.android?.openTailscale?.();
}
