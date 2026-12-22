// External file-change events for a project root while mounted (main's watcher is refcounted
// per renderer). Events arrive as artifacts.onChanged by:'external'. Android rejects the
// channel: no live refresh.
import { useEffect, useRef } from 'react';
import { REMOTE_RECONNECTED_EVENT } from '../remote-events';

export function useProjectWatch(
  projectRoot: string | null | undefined,
  /** After a reconnect's re-subscribe: events during the drop never arrived, so reload lists. */
  onReconnected?: () => void,
): void {
  const onReconnectedRef = useRef(onReconnected);
  onReconnectedRef.current = onReconnected;
  useEffect(() => {
    if (!projectRoot) return;
    const api = window.claude.artifacts;
    if (!api?.watchProject) return;
    let unwatchNeeded = true;
    const subscribe = () => Promise.resolve(api.watchProject(projectRoot))
      // A late success must be unwatched too.
      .then(() => { unwatchNeeded = true; })
      .catch(() => { unwatchNeeded = false; });
    void subscribe();
    // The host keys the subscription by socket, so a reconnect must re-subscribe.
    const onReconnect = () => { void subscribe().then(() => onReconnectedRef.current?.()); };
    window.addEventListener(REMOTE_RECONNECTED_EVENT, onReconnect);
    return () => {
      window.removeEventListener(REMOTE_RECONNECTED_EVENT, onReconnect);
      // Unwatching an unknown root is harmless; skip only if the channel was rejected.
      if (!unwatchNeeded) return;
      Promise.resolve(api.unwatchProject?.(projectRoot)).catch(() => { /* platform without watcher */ });
    };
  }, [projectRoot]);
}
