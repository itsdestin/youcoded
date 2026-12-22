import { APP_VERSION } from '../../../app-version';

// Workbench fake: page switches for the update and announcement notices.

/** `?update=none` up to date; `=available` an update; `=ready` downloaded and waiting for a restart;
 * `=ready-password` where installing asks for a password. */
export function updateStatusSwitch(): {
  current: string; latest: string; update_available: boolean; download_url: string;
  downloaded?: boolean; needs_password?: boolean; installs_on_quit?: boolean;
} | null {
  const mode = typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('update');
  if (mode === 'ready' || mode === 'ready-password') return {
    current: '1.3.2',
    latest: '1.4.0',
    update_available: true,
    download_url: 'https://github.com/itsdestin/youcoded/releases/tag/v1.4.0',
    downloaded: true,
    needs_password: mode === 'ready-password',
    installs_on_quit: mode === 'ready',
  };
  if (mode === 'none') return {
    current: APP_VERSION,
    latest: APP_VERSION,
    update_available: false,
    download_url: `https://github.com/itsdestin/youcoded/releases/tag/v${APP_VERSION}`,
  };
  if (mode !== 'available') return null;
  return {
    current: '1.2.4',
    latest: '1.3.0',
    update_available: true,
    download_url: 'https://github.com/itsdestin/youcoded/releases/tag/v1.3.0',
  };
}

/** `?announcement=1`: a real announcement, to open its dialog. */
export function announcementSwitch(): { message: string; fetched_at: string; expires?: string } | null {
  if (typeof location === 'undefined' || new URLSearchParams(location.search).get('announcement') !== '1') return null;
  return { message: 'YouCoded 1.3.0 is out — new themes, faster sync, and the games arcade.', fetched_at: new Date().toISOString() };
}
