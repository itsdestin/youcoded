// Backup & sync: the status shapes (mirroring sync-state.ts) and each backup type's names.
import type { SyncWarning } from '../../main/sync-state';

export interface BackendInstanceStatus {
  id: string;
  type: 'drive' | 'github' | 'icloud';
  label: string;
  syncEnabled: boolean;
  config: Record<string, string>;
  connected: boolean;
  lastPushEpoch: number | null;
  lastError: string | null;
  /** A backup copy to this destination is running right now (the backend's own state; absent from an older backend). */
  syncing?: boolean;
}

export interface SyncStatus {
  backends: BackendInstanceStatus[];
  lastSyncEpoch: number | null;
  backupMeta: { last_backup: string; platform: string; toolkit_version: string } | null;
  // Fix: was string[] — now matches getSyncStatus() which returns SyncWarning[].
  warnings: SyncWarning[];
  syncInProgress: boolean;
  syncingBackendId: string | null;
  copyingBackendIds?: string[];
  syncedCategories: string[];
  // Per-device sync recency: key = device machineId (= the row's `d.id`), value =
  // epoch-ms of that device's most recent successful sync. Carried over the
  // SyncHub Durable Object (never git). Optional — an older main process that
  // doesn't populate it makes device rows fall back to the launch-time value.
  lastSyncByDevice?: Record<string, number>;
}

export const BACKEND_LABELS: Record<string, string> = {
  drive: 'Google Drive',
  github: 'GitHub',
  icloud: 'iCloud',
};

// Config fields shown per backup type (read-only in the edit form).
export const BACKEND_CONFIG_DISPLAY: Record<string, { key: string; label: string }[]> = {
  drive: [
    { key: 'DRIVE_ROOT', label: 'Drive folder' },
    { key: 'rcloneRemote', label: 'Connected via' },
  ],
  github: [
    { key: 'PERSONAL_SYNC_REPO', label: 'Repository' },
  ],
  icloud: [
    { key: 'ICLOUD_PATH', label: 'iCloud Path' },
  ],
};
