// What was opened or pressed on setup before the assistant could act on it. Module state, because setup is drawn first by
// the gate and then by the app, and the second drawing must carry on exactly where the first was.
import { useSyncExternalStore } from 'react';
import { startsOnSetup } from '../../phone-backend';
import type { WayIn } from './SignInChoices';

interface EarlySetup {
  /** Sign-in cannot start yet, so what is opened is remembered. Never true on a computer or in a browser. */
  waiting: boolean;
  /** The kind of sign-in whose page is open. */
  open: 'plan' | 'payg' | 'local' | null;
  /** The way in pressed too early; runs by itself once sign-in can start. */
  pressed: WayIn | null;
}

let current: EarlySetup = { waiting: startsOnSetup(), open: null, pressed: null };
const listeners = new Set<() => void>();

export const earlySetup = (): EarlySetup => current;
export function setEarlySetup(change: Partial<EarlySetup>): void {
  current = { ...current, ...change };
  for (const l of [...listeners]) l();
}
export const useEarlySetup = (): EarlySetup => useSyncExternalStore((cb) => { listeners.add(cb); return () => { listeners.delete(cb); }; }, earlySetup);
