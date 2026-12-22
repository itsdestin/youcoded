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
  /** A copy to this destination is running now; absent from an older backend. */
  syncing?: boolean;
}

export interface SyncStatus {
  backends: BackendInstanceStatus[];
  lastSyncEpoch: number | null;
  backupMeta: { last_backup: string; platform: string; toolkit_version: string } | null;
  warnings: SyncWarning[];
  syncInProgress: boolean;
  syncingBackendId: string | null;
  copyingBackendIds?: string[];
  syncedCategories: string[];
  // Keyed by machineId, value epoch-ms of last sync; absent → the launch-time value.
  lastSyncByDevice?: Record<string, number>;
}

export const BACKEND_LABELS: Record<string, string> = {
  drive: 'Google Drive',
  github: 'GitHub',
  icloud: 'iCloud',
};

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
