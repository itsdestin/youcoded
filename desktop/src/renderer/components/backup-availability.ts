/**
 * Which extra backups this device can run; every picker and row asks here.
 *   - GitHub: nowhere.
 *   - Google Drive: not on a phone running its OWN backend (no rclone); a paired phone keeps it.
 *   - iCloud: Mac and Windows only.
 */
import { deviceNoun, isAndroid } from '../platform';

export type DesktopOS = 'mac' | 'windows' | 'linux' | 'other';

/** OS read from the page, for prerequisite hints. */
export function detectDesktopOS(): DesktopOS {
  const ua = (navigator.userAgent || '').toLowerCase();
  const platform = (navigator.platform || '').toLowerCase();
  if (platform.includes('mac') || ua.includes('mac os')) return 'mac';
  if (platform.includes('win') || ua.includes('windows')) return 'windows';
  if (platform.includes('linux') || ua.includes('linux')) return 'linux';
  return 'other';
}

/** Android app on its own backend, not paired to a computer. */
export function onOwnPhone(): boolean {
  return deviceNoun() === 'phone';
}

/** Offered to start here? */
export function backupTypeOffered(type: 'drive' | 'github' | 'icloud'): boolean {
  if (type === 'github') return false;
  if (type === 'drive') return !onOwnPhone();
  return !isAndroid() && detectDesktopOS() !== 'linux';
}

/** Why an existing entry can never copy here, or null. */
export function backupEntryNotice(type: 'drive' | 'github' | 'icloud'): 'github-gone' | 'drive-phone' | null {
  if (type === 'github') return 'github-gone';
  if (type === 'drive' && onOwnPhone()) return 'drive-phone';
  return null;
}

/** Status line and notice sentence for such an entry. */
export function backupEntryText(notice: 'github-gone' | 'drive-phone'): { status: string; body: string } {
  if (notice === 'drive-phone') {
    return { status: 'Not available on this phone', body: "Google Drive backup needs a computer. Nothing is copied from this phone. What's already on Google Drive stays there." };
  }
  return onOwnPhone()
    ? { status: 'No longer supported', body: "GitHub backups are no longer supported, so nothing is copied here. What's already on GitHub stays there." }
    : { status: 'No longer supported', body: "GitHub backups are no longer supported on computers, so nothing is copied here. What's already on GitHub stays there." };
}

/** Sign in again for a saved Drive backup: keep its entry (a new one would leave the broken one
 *  failing). Throws, with words shown on the sign-in page, if it is gone. */
export async function reconnectDriveBackend(
  claude: any,
  backend: { id: string; config?: Record<string, string> },
  remoteName: string,
): Promise<void> {
  // Check the live list so a removed backup isn't brought back.
  const live = (await claude.sync.getStatus())?.backends?.some((b: { id: string }) => b.id === backend.id);
  if (!live) throw new Error('That backup was removed, so there is nothing to sign in again.');
  if (remoteName !== (backend.config?.rcloneRemote || 'gdrive')) {
    await claude.sync.updateBackend(backend.id, { config: { rcloneRemote: remoteName } });
  }
}
