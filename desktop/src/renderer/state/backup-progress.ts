// Whether the status bar shows a "Backing up..." chip while a copy runs (Settings shows
// "Uploading..." regardless). The chip also follows the 'Sync warnings' switch.
export const BACKUP_PROGRESS_CHIP_ENABLED = true;

export function showBackupProgressChip(copyingBackendIds: readonly string[] | undefined, enabled: boolean = BACKUP_PROGRESS_CHIP_ENABLED): boolean {
  return enabled && !!copyingBackendIds && copyingBackendIds.length > 0;
}
