import type { SyncWarning } from '../../main/sync-state';

export type SyncDisplayState =
  | { kind: 'unconfigured' }
  | { kind: 'syncing' }
  | { kind: 'failing'; warningCount: number }
  | { kind: 'attention'; warningCount: number; lastSyncEpoch: number | null }
  | { kind: 'synced'; lastSyncEpoch: number }
  | { kind: 'stale'; lastSyncEpoch: number | null };

export interface DeriveSyncStateInput {
  hasBackends: boolean;
  syncInProgress: boolean;
  lastSyncEpoch: number | null;
  warnings: SyncWarning[];
  /** When provided, only warnings whose `backendId` matches are considered. */
  scope?: { backendId: string };
}

const TWENTY_FOUR_HOURS_SECONDS = 86400;

/** Red (and a red dot on Settings). "Never set up" is not an alarm: it stays grey. */
export function isSyncAlarm(w: { level?: string; code?: string } | null | undefined): boolean {
  return w?.level === 'danger' && w.code !== 'PERSONAL_NOT_CONFIGURED';
}

export function deriveSyncState(input: DeriveSyncStateInput): SyncDisplayState {
  const { hasBackends, syncInProgress, lastSyncEpoch, warnings, scope } = input;

  if (!hasBackends) return { kind: 'unconfigured' };
  if (syncInProgress) return { kind: 'syncing' };

  const relevantWarnings = scope
    ? warnings.filter(w => w.backendId === scope.backendId)
    : warnings;

  const dangerCount = relevantWarnings.filter(w => w.level === 'danger').length;
  if (dangerCount > 0) {
    return { kind: 'failing', warningCount: relevantWarnings.length };
  }

  if (relevantWarnings.length > 0) {
    return { kind: 'attention', warningCount: relevantWarnings.length, lastSyncEpoch };
  }

  if (lastSyncEpoch !== null) {
    const ageSeconds = Math.floor(Date.now() / 1000) - lastSyncEpoch;
    if (ageSeconds < TWENTY_FOUR_HOURS_SECONDS) {
      return { kind: 'synced', lastSyncEpoch };
    }
  }

  return { kind: 'stale', lastSyncEpoch };
}

/** `box` is deriveSyncBoxState's output; `lastSyncAt` is in MS (legacy fields are SECONDS). */
export interface SpacesRowInput {
  enabled: boolean;
  box: 'setup' | 'off' | 'waiting-github' | 'error' | 'hydrating' | 'syncing' | 'synced';
  lastSyncAt: number | null;
}

/**
 * Settings-row state merging both sync systems: sync-spaces leads when enabled, legacy rclone
 * otherwise. The row never reads Synced while either has warnings:
 *   legacy danger or sync-spaces error → failing; legacy warn → attention;
 *   sync-spaces setup/hydrating/syncing → syncing; synced → synced/stale by ITS marker.
 */
export function deriveSettingsRowState(
  legacy: DeriveSyncStateInput,
  spaces: SpacesRowInput | null,
): SyncDisplayState {
  if (!spaces?.enabled) return deriveSyncState(legacy);

  const severity = deriveWarningSeverity(legacy.warnings);
  if (severity === 'failing') return { kind: 'failing', warningCount: legacy.warnings.length };
  // waiting-github only occurs while disabled; if it leaks through, sync cannot run.
  if (spaces.box === 'error' || spaces.box === 'waiting-github') {
    return { kind: 'failing', warningCount: legacy.warnings.length + 1 };
  }
  if (severity === 'attention') {
    return {
      kind: 'attention',
      warningCount: legacy.warnings.length,
      lastSyncEpoch: spaces.lastSyncAt != null ? Math.floor(spaces.lastSyncAt / 1000) : legacy.lastSyncEpoch,
    };
  }
  if (spaces.box === 'setup' || spaces.box === 'hydrating' || spaces.box === 'syncing') {
    return { kind: 'syncing' };
  }
  // Green is evidence-gated upstream, so reuse the staleness logic on sync-spaces' marker.
  return deriveSyncState({
    hasBackends: true,
    syncInProgress: false,
    lastSyncEpoch: spaces.lastSyncAt != null ? Math.floor(spaces.lastSyncAt / 1000) : legacy.lastSyncEpoch,
    warnings: [],
  });
}

/** For surfaces that only see warnings (StatusBar pill): 'failing' on any danger, else
 *  'attention', else null. `scope` filters by backendId. */
export function deriveWarningSeverity(
  warnings: SyncWarning[],
  scope?: { backendId: string },
): 'failing' | 'attention' | null {
  const relevant = scope
    ? warnings.filter(w => w.backendId === scope.backendId)
    : warnings;
  if (relevant.length === 0) return null;
  if (relevant.some(w => w.level === 'danger')) return 'failing';
  return 'attention';
}
