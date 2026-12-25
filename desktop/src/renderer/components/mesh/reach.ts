// Can this device tell who is on? The one answer every screen uses before it says anything about another device being off.
//   'known'       the relay has answered: a device that is not on is off
//   'starting'    the first moments after launch: say nothing yet
//   'offline'     the system itself says there is no network: that may be said, about THIS device
//   'unreachable' the network is up and the relay does not answer: nobody is blamed
// WHY one store outside React: mesh-words' failure sentences are plain functions and must read the same answer as the screens.
import { useSyncExternalStore } from 'react';
import { networkOnlineNow, useNetworkOnline } from '../../hooks/useNetworkOnline';

export type Reach = 'known' | 'starting' | 'offline' | 'unreachable';
type Main = 'known' | 'starting' | 'unknown';

let main: Main | null = null;
let stop: (() => void) | null = null;
let turn = 0;
const subscribers = new Set<() => void>();

function read(): void {
  const mine = turn;
  void window.claude?.mesh?.state?.().then((s) => {
    const next: Main = (s?.on && s.whoIsOn) || 'known';
    if (mine !== turn || next === main) return;
    main = next;
    subscribers.forEach((cb) => cb());
  }, () => undefined /* benign: the last answer stands until the next notice */);
}

/** Asked on first use, then whenever main says something changed (a connection coming or going is one of those, and so is the end of the start-up hold). */
function start(): void {
  const mesh = typeof window === 'undefined' ? undefined : window.claude?.mesh;
  if (stop || !mesh?.state) return;
  main = 'starting';
  stop = mesh.onNoticesChanged?.(read) ?? (() => undefined);
  read();
}

const combine = (m: Main | null, online: boolean): Reach => m === 'starting' ? 'starting' : !online ? 'offline' : m === 'unknown' ? 'unreachable' : 'known';

export function reachNow(): Reach { start(); return combine(main, networkOnlineNow()); }

export function useReach(): Reach {
  const online = useNetworkOnline();
  // WHY started from the snapshot too: the first frame must already hold, not claim and then take it back
  const m = useSyncExternalStore((cb) => { subscribers.add(cb); return () => { subscribers.delete(cb); }; }, () => { start(); return main; });
  return combine(m, online);
}

/** Tests only: each gets its own host. */
export function resetReach(): void { stop?.(); stop = null; main = null; turn++; }
