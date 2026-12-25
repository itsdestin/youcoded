// Live count of a session's still-present files: not 'deleted', and not gone from disk
// (useMissingArtifacts, shared with the drawer so they agree and the badge warms the cache).

import { useArtifactSelector } from '../state/ArtifactContext';
import { useMissingArtifacts, checkableArtifactIds } from './useMissingArtifacts';

export function useArtifactCount(activeSessionId: string | null, projectRoot?: string): number {
  // `?? []` stays OUTSIDE the selector: a fresh array inside reads as a change.
  const selected = useArtifactSelector((s) => (activeSessionId ? s.sessionArtifacts?.[activeSessionId] : undefined));
  const sessionArtifacts = selected ?? [];

  const liveIds = checkableArtifactIds(sessionArtifacts.filter((a) => a.status !== 'deleted'));
  const { missingIds } = useMissingArtifacts(projectRoot ?? null, liveIds);

  return sessionArtifacts.filter((a) => a.status !== 'deleted' && !missingIds.has(a.id)).length;
}
