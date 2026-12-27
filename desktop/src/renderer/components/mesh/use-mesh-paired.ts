// Is this device paired with another one? For the screens that say "Sync is turned off": that line is false for paired devices, whose projects travel without GitHub sync.
import { useEffect, useState } from 'react';

/** `null` while not yet answered, so the false line never flashes before the answer. */
export function useMeshPaired(): boolean | null {
  const [paired, setPaired] = useState<boolean | null>(null);
  useEffect(() => {
    let live = true;
    const mesh = window.claude?.mesh;
    const none = () => { if (live) setPaired(false); };
    if (!mesh?.state) { none(); return undefined; }
    void mesh.state().then((s) => { if (live) setPaired(!!s?.on && !!s.inSet && !!s.devices?.some((d) => !d.isThis && !d.pending)); }, none);
    return () => { live = false; };
  }, []);
  return paired;
}
