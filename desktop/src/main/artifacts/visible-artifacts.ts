import { canonicalize } from '../../shared/artifacts/canonicalize';

interface TrackableArtifact {
  kind: string;
  path: string;
  absolutePath?: string | null;
  versions?: Array<{ type: string }>;
}

/**
 * Which sidecar artifacts are TRACKED-visible (the one place; do not re-inline):
 * 1. manualIncludes pin: always, and wins over excludes (nothing writes pins now; old ones stay visible)
 * 2. manualExcludes: hidden
 * 3. internal: only with a non-read version
 * 4. external: only when pinned (ungated externals were mostly noise)
 * Canonicalize BOTH sides: the tracker stores raw paths, the manual lists canonical ones.
 */
export function trackedArtifacts<T extends TrackableArtifact>(
  artifacts: T[],
  manualIncludes: Array<{ path: string }>,
  manualExcludes: string[] = [],
  projectRoot = ''
): T[] {
  const included = new Set(manualIncludes.map((i) => canonicalize(i.path, null)));
  const excluded = new Set(manualExcludes.map((p) => canonicalize(p, null)));
  const rootCanon = projectRoot ? canonicalize(projectRoot, null) : '';

  const absoluteKey = (a: TrackableArtifact): string | null => {
    if (a.kind === 'internal') {
      if (!rootCanon) return null; // no root supplied — can't build an absolute key
      return canonicalize(`${rootCanon}/${a.path.replace(/\\/g, '/')}`, null);
    }
    return a.absolutePath ? canonicalize(a.absolutePath, null) : null;
  };

  return artifacts.filter((a) => {
    const key = absoluteKey(a);
    if (key && included.has(key)) return true;   // rule 1 — pinned wins
    if (key && excluded.has(key)) return false;  // rule 2 — hidden
    if (a.kind !== 'internal') return false;     // rule 4 — externals need a pin
    return (a.versions ?? []).some((v) => v.type !== 'read');
  });
}
