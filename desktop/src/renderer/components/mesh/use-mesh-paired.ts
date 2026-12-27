// Is this device paired with another one? For the screens that say "Sync is turned off": that line is false for paired devices, whose projects travel without GitHub sync.
import { useEffect, useState } from 'react';
import { followMeshState } from './mesh-state';

/** `null` while not yet answered, so the false line never flashes before the answer. */
export function useMeshPaired(): boolean | null {
  const [paired, setPaired] = useState<boolean | null>(null);
  useEffect(() => {
    // no Mesh at all (or an answer that fails) reads as not paired
    if (!window.claude?.mesh?.state) { setPaired(false); return undefined; }
    return followMeshState((s) => setPaired(!!s?.on && !!s.inSet && !!s.devices?.some((d) => !d.isThis && !d.pending)), () => setPaired(false));
  }, []);
  return paired;
}
