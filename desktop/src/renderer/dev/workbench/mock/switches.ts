import { APP_VERSION } from '../../../app-version';

// Workbench fake: page switches for the update and announcement notices.

/** `?update=none` — up to date (the chip still shows). `?update=available` — the status pill's update, which no scenario otherwise sends.
 *  `?update=ready` (#183): the update already downloaded in the background and waiting for a
 *  restart; `?update=ready-password` the same on a computer where installing asks for a
 *  password (a Linux package, or a Mac account that is not an administrator). */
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
  // ?update=none: up to date, so the chip opens the full release notes (no Update button).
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

/** `?announcement=1` — a real, unexpired announcement, so `chat/announcement` can
 *  open StatusBar's own Announcement <Dialog> (statusData otherwise always sends
 *  `announcement: null`, matching the fetch-not-run default). */
export function announcementSwitch(): { message: string; fetched_at: string; expires?: string } | null {
  if (typeof location === 'undefined' || new URLSearchParams(location.search).get('announcement') !== '1') return null;
  return { message: 'YouCoded 1.3.0 is out — new themes, faster sync, and the games arcade.', fetched_at: new Date().toISOString() };
}
