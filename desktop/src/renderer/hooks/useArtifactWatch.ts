// Live refresh for the one file or folder a screen is showing, while it shows it. News arrives on
// artifacts.onChanged as by:'external', named as it is here.
import { useEffect, useRef } from 'react';
import { REMOTE_RECONNECTED_EVENT } from '../remote-events';

export function useArtifactWatch(
  projectRoot: string | null | undefined,
  /** `path`: where the record is now. A rename keeps its id, and the watch must follow. */
  shown: { artifactId: string; path: string } | { relDir: string } | null,
  /** After a reconnect: changes made during the drop never arrived, so read again. */
  onReconnected?: () => void,
): void {
  const onReconnectedRef = useRef(onReconnected);
  onReconnectedRef.current = onReconnected;
  const artifactId = shown && 'artifactId' in shown ? shown.artifactId : undefined;
  const path = shown && 'path' in shown ? shown.path : undefined;
  const relDir = shown && 'relDir' in shown ? shown.relDir : undefined;
  useEffect(() => {
    const api = window.claude.artifacts;
    if (!projectRoot || (artifactId === undefined && relDir === undefined) || !api?.watch) return;
    const thing = artifactId !== undefined ? { artifactId } : { relDir };
    const subscribe = () => Promise.resolve(api.watch(projectRoot, thing))
      .then((r) => r?.ok !== false, () => false); // refused: this screen just does not refresh by itself
    let watching = subscribe();
    // The host keys the subscription by socket, so a reconnect must re-subscribe.
    const onReconnect = () => { watching = subscribe(); void watching.then(() => onReconnectedRef.current?.()); };
    window.addEventListener(REMOTE_RECONNECTED_EVENT, onReconnect);
    return () => {
      window.removeEventListener(REMOTE_RECONNECTED_EVENT, onReconnect);
      // After the answer, or a quick leave would arrive before the watch it ends.
      void watching.then((ok) => (ok ? api.unwatch?.(projectRoot, thing) : undefined)).catch(() => {}); // benign: a dropped phone is forgotten by the computer anyway
    };
  }, [projectRoot, artifactId, path, relDir]);
}
