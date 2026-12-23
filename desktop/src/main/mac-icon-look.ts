// Which "Icon & widget style" a macOS 26 user picked, for chooseDockIcon. The setting is undocumented by Apple:
// an unrecognised value reads as 'unknown', which leaves the Dock alone.
import { app, systemPreferences } from 'electron';
import type { MacIconLook } from './app-icon';

// macOS 26 writes "RegularDark", "ClearLight" or "TintedLight" here, and REMOVES it for Default.
const LOOK_KEY = 'AppleIconAppearanceTheme';

export function parseMacIconLook(raw: unknown): MacIconLook {
  // Missing is Default (Electron returns '' for it).
  if (raw === undefined || raw === null || raw === '') return 'default';
  if (typeof raw !== 'string') return 'unknown';
  const v = raw.toLowerCase();
  if (v.includes('tint')) return 'tinted';
  if (v.includes('clear')) return 'clear';
  if (v.includes('dark')) return 'dark';
  if (v.includes('regular') || v.includes('default') || v.includes('light')) return 'default';
  return 'unknown';
}

export function readMacIconLook(): MacIconLook {
  if (process.platform !== 'darwin') return 'unknown';
  try {
    return parseMacIconLook(systemPreferences.getUserDefault(LOOK_KEY, 'string'));
  } catch {
    return 'unknown';
  }
}

/** Re-read on focus: the user changes it in System Settings and comes back. */
export function watchMacIconLook(onChange: () => void): void {
  if (process.platform !== 'darwin') return;
  let last = readMacIconLook();
  app.on('browser-window-focus', () => {
    const now = readMacIconLook();
    if (now !== last) { last = now; onChange(); }
  });
}
