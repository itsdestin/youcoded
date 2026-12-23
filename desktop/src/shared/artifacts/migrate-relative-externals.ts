// One-time repair for sidecar records that hold a RELATIVE string in `absolutePath`, a field contractually absolute.
// Consumers resolve it against the process cwd, so files that exist render as "no longer on disk".
//
// It reuses resolveTrackedPath's rules, so repair and tracking cannot drift and no filesystem access is needed.
// Pure (no fs/path/os) so it can never touch a live sidecar by accident. `reclassified` is also the caller's
// run-once gate (runSidecarMigration in main/artifacts/artifact-store.ts).
import type { ProjectSidecar, ArtifactRecord, VersionEvent } from './types';
import { resolveTrackedPath } from './resolve-tracked-path';

export interface MigrationResult {
  sidecar: ProjectSidecar;
  reclassified: number;
  merged: number;
  /** One entry per reclassified record, which the caller logs: over-reclassifying shows as phantom in-project files, not as an
   *  error. `wasAbsolute` flags the cross-OS remap shape, the one most likely to misfire. */
  reclassifiedFrom: { from: string; to: string; merged: boolean; wasAbsolute: boolean }[];
}

/** Drive letter or leading separator. A pure string test: this file must stay platform-free. */
function looksAbsolute(p: string): boolean {
  return /^(?:[A-Za-z]:[\\/]|[\\/])/.test(p);
}

/** ULIDs sort lexicographically by creation time, so the smaller id is older. */
function older(a: ArtifactRecord, b: ArtifactRecord): ArtifactRecord {
  return a.id <= b.id ? a : b;
}

function mergeVersions(a: VersionEvent[], b: VersionEvent[]): VersionEvent[] {
  const byId = new Map<string, VersionEvent>();
  for (const v of [...a, ...b]) byId.set(v.id, v);   // dedup — re-runs cannot duplicate history
  return [...byId.values()].sort((x, y) => x.ts.localeCompare(y.ts));
}

/** `status` is a cache derived from the latest version (types.ts). */
function statusFrom(versions: VersionEvent[], fallback: ArtifactRecord['status']) {
  const last = versions[versions.length - 1];
  if (!last) return fallback;
  return last.type === 'delete' ? 'deleted' : 'active';
}

function mergeRecords(keep: ArtifactRecord, drop: ArtifactRecord): ArtifactRecord {
  const versions = mergeVersions(keep.versions, drop.versions);
  return {
    ...keep,
    kind: 'internal',
    absolutePath: null,
    versions,
    status: statusFrom(versions, keep.status),
    lastModified: keep.lastModified >= drop.lastModified ? keep.lastModified : drop.lastModified,
    tags: [...new Set([...keep.tags, ...drop.tags])],
    comments: [...keep.comments, ...drop.comments],
  };
}

export function migrateRelativeExternals(
  sidecar: ProjectSidecar,
  projectRoot: string
): MigrationResult {
  let reclassified = 0;
  let merged = 0;
  const reclassifiedFrom: MigrationResult['reclassifiedFrom'] = [];

  // Internal records by path: the collision targets. A plain field rewrite would leave two records at one path with split
  // histories. Keys are raw, not canonicalized.
  const byPath = new Map<string, ArtifactRecord>();
  const out: ArtifactRecord[] = [];

  for (const a of sidecar.artifacts) {
    if (a.kind === 'internal') {
      byPath.set(a.path, a);
      out.push(a);
    }
  }

  for (const a of sidecar.artifacts) {
    if (a.kind === 'internal') continue;
    if (a.absolutePath === null) { out.push(a); continue; }

    const resolved = resolveTrackedPath(a.absolutePath, projectRoot);
    if (resolved.kind !== 'internal') { out.push(a); continue; }   // genuinely external — untouched

    reclassified++;
    const existing = byPath.get(resolved.path);
    if (existing) {
      // Merge into the older record: its id is the one most likely referenced by an open draft or selection. The result replaces
      // `existing` in place, so a later external resolving to the same path finds it here.
      const keep = older(existing, a);
      const drop = keep === existing ? a : existing;
      const mergedRec = mergeRecords({ ...keep, path: resolved.path }, drop);
      const idx = out.indexOf(existing);
      // `idx` cannot be -1 today. Guarded because splice(-1, 1, x) would silently REPLACE another file's history.
      if (idx === -1) out.push(mergedRec);
      else out.splice(idx, 1, mergedRec);
      byPath.set(resolved.path, mergedRec);
      merged++;
      reclassifiedFrom.push({ from: a.absolutePath, to: resolved.path, merged: true, wasAbsolute: looksAbsolute(a.absolutePath) });
    } else {
      // BOTH fields must change: `path` is the basename for externals but root-relative for internals.
      const converted: ArtifactRecord = {
        ...a, kind: 'internal', path: resolved.path, absolutePath: null,
      };
      out.push(converted);
      byPath.set(resolved.path, converted);
      reclassifiedFrom.push({ from: a.absolutePath, to: resolved.path, merged: false, wasAbsolute: looksAbsolute(a.absolutePath) });
    }
  }

  return { sidecar: { ...sidecar, artifacts: out }, reclassified, merged, reclassifiedFrom };
}
