import type { BackendInstance } from '../sync-state';
import type { BackupTarget } from './daily-backup';
import { isRunningOnPhone } from '../backup-platform';

/** One backend as a copy destination, or null when it can't be one here. A phone has no
 *  rclone, so a Drive entry there could never succeed. */
export function targetForBackend(b: BackendInstance): BackupTarget | null {
  if (b.type === 'drive') {
    if (isRunningOnPhone()) return null;
    return { type: 'drive', base: `${b.config?.rcloneRemote ?? 'gdrive'}:${b.config?.DRIVE_ROOT ?? 'Claude'}` };
  }
  if (b.type === 'icloud') {
    const base = b.config?.ICLOUD_PATH ?? '';
    return base.length > 0 ? { type: 'icloud', base } : null;
  }
  return null;
}

function selectSpaceBackupTargets(backends: BackendInstance[]): BackupTarget[] {
  // Paused destinations allow manual Upload now but never the automatic snapshot.
  return backends
    .filter((b) => b.syncEnabled === true)
    .map(targetForBackend)
    .filter((t): t is BackupTarget => t !== null);
}

// Read config on every request, not once at startup.
export async function loadSpaceBackupTargets(
  getConfig: () => Promise<{ backends?: BackendInstance[] } | null>,
): Promise<BackupTarget[]> {
  const cfg = await getConfig();
  return selectSpaceBackupTargets(cfg?.backends ?? []);
}
