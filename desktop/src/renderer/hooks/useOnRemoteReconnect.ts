// Run a callback after a remote reconnect (inert on desktop): screens that load once would keep what a dropped request left.
// Read through a ref.
import { useEffect, useRef } from 'react';
import { REMOTE_RECONNECTED_EVENT } from '../remote-events';

export function useOnRemoteReconnect(callback: () => void): void {
  const ref = useRef(callback);
  ref.current = callback;
  useEffect(() => {
    const onReconnect = () => ref.current();
    window.addEventListener(REMOTE_RECONNECTED_EVENT, onReconnect);
    return () => window.removeEventListener(REMOTE_RECONNECTED_EVENT, onReconnect);
  }, []);
}
