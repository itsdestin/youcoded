import { useEffect, useState } from 'react';

/** True once `on` has held for `ms`, so a short wait is never announced. */
export function useStaysTrue(on: boolean, ms: number): boolean {
  const [late, setLate] = useState(false);
  useEffect(() => {
    if (!on) return;
    const t = setTimeout(() => setLate(true), ms);
    return () => { clearTimeout(t); setLate(false); };
  }, [on, ms]);
  return on && late;
}
