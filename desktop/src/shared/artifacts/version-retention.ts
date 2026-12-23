// Retention policy for an artifact record's version history. Every save and listing parses the whole sidecar, and an
// unbounded one has caused out-of-memory crashes.
//
// Policy (the owner's decision): drop entries older than VERSION_RETENTION_DAYS, BUT always keep the most recent
// VERSION_RETENTION_FLOOR per file, so a dormant project does not lose its history at the next touch, and never drop
// what a screen needs to show the record at all.
//
// Pure (no fs, no clock unless passed), so it cannot touch a live sidecar by accident. Android runs this same code.

import type { ProjectSidecar, VersionEvent } from './types';

/** Entries older than this may be dropped (the owner's choice). This and the floor below are the only two knobs. */
export const VERSION_RETENTION_DAYS = 30;

/** …but never fewer than this many per file, however old. */
export const VERSION_RETENTION_FLOOR = 10;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Returns the SAME array when nothing is dropped, so callers can tell "unchanged" from "pruned".
 * `nowMs` is injectable for tests.
 */
export function pruneVersions(versions: VersionEvent[], nowMs: number = Date.now()): VersionEvent[] {
  // The floor's hard guarantee: pruning can never empty a record.
  if (versions.length <= VERSION_RETENTION_FLOOR) return versions;

  const cutoffMs = nowMs - VERSION_RETENTION_DAYS * MS_PER_DAY;
  const keep = new Set<number>();

  // Anything that cannot be dated is KEPT: only delete what is provably old.
  const datable: { i: number; t: number }[] = [];
  versions.forEach((v, i) => {
    const t = Date.parse(v.ts);
    if (Number.isNaN(t)) keep.add(i);
    else datable.push({ i, t });
  });

  // Ties break toward the later array position, so pruning is idempotent when entries share a timestamp.
  const byRecency = [...datable].sort((a, b) => b.t - a.t || b.i - a.i);

  for (const { i } of byRecency.slice(0, VERSION_RETENTION_FLOOR)) keep.add(i);

  for (const { i, t } of datable) if (t >= cutoffMs) keep.add(i);

  // The entry giving the file's CURRENT state (`status` derives from the latest version). Last slot and newest timestamp can
  // disagree in a merged or hand-edited file, so both are kept.
  keep.add(versions.length - 1);
  if (byRecency.length > 0) keep.add(byRecency[0].i);

  // The newest non-'read' entry: Project View (main/artifacts/visible-artifacts.ts) lists an in-project file only if one
  // exists, so dropping it would make the file VANISH.
  const newestNonRead = byRecency.find(({ i }) => versions[i].type !== 'read');
  if (newestNonRead) keep.add(newestNonRead.i);

  if (keep.size === versions.length) return versions;   // nothing to drop
  return versions.filter((_, i) => keep.has(i));        // original order preserved
}

/**
 * Applies the policy to every record IN PLACE and returns how many entries were removed. Pass a private copy:
 * `readSidecarShared` hands out a read-only one.
 */
export function pruneSidecarVersions(sidecar: ProjectSidecar, nowMs: number = Date.now()): number {
  let removed = 0;
  for (const record of sidecar.artifacts) {
    const next = pruneVersions(record.versions, nowMs);
    if (next !== record.versions) {
      removed += record.versions.length - next.length;
      record.versions = next;
    }
  }
  return removed;
}
