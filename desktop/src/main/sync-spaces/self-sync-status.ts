// desktop/src/main/sync-spaces/self-sync-status.ts
// "This device" sync recency for the devices list: the spaces' persisted lastSync, maxed
// with the legacy .sync-marker (only the old Drive/iCloud push stamps that).
/** Returns SECONDS (the status:data wire unit — SyncPanel multiplies by 1000). */
export function deriveSelfLastSyncEpochSec(
  spacesLastSyncMs: number | null,
  legacyMarkerRaw: string | null,
): number | null {
  const legacySec = legacyMarkerRaw ? (parseInt(legacyMarkerRaw, 10) || null) : null;
  const spacesSec = spacesLastSyncMs != null ? Math.floor(spacesLastSyncMs / 1000) : null;
  if (spacesSec == null) return legacySec;
  if (legacySec == null) return spacesSec;
  return Math.max(spacesSec, legacySec);
}
