// The photo-only `chat/files/versions` screen: opens a practice file, then its Earlier versions.
import type { RefObject } from 'react';
import { useScreenOpen } from '../../shoot-mode';
import type { ActiveArtifactHandle } from './ActiveArtifactView';

export function useFileVersionsScreen(editRef: RefObject<ActiveArtifactHandle | null>, open: (artifactId: string) => void): void {
  useScreenOpen('chat/files/versions', () => {
    open('a-launch-brief');
    // The viewer mounts after the file is picked; retry briefly.
    const whenReady = (n: number): void => {
      if (editRef.current) editRef.current.openVersions();
      else if (n > 0) setTimeout(() => whenReady(n - 1), 100);
    };
    setTimeout(() => whenReady(40), 300);
  });
}
