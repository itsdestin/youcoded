// The browser's online flag. Only `false` proves anything ("No internet connection" may be said only then).
import { useSyncExternalStore } from 'react';
import { workbenchNetworkOffline } from '../workbench-mode';

function subscribe(cb: () => void) {
  window.addEventListener('online', cb);
  window.addEventListener('offline', cb);
  return () => {
    window.removeEventListener('online', cb);
    window.removeEventListener('offline', cb);
  };
}

const read = () => !workbenchNetworkOffline() && (typeof navigator === 'undefined' || navigator.onLine !== false);

/** One read, no listener, for popups that stay mounted while closed. */
export const networkOnlineNow = read;

export function useNetworkOnline(): boolean {
  return useSyncExternalStore(subscribe, read, () => true);
}
