import { shareSetting } from '../../state/shared-settings';
// Dot-named files and folders are hidden in a project's Files tab, as a file browser does; the
// filter menu's "Show hidden files" brings them back.

/** True when a project-relative path is, or sits inside, a dot-named file or folder. */
export function isHiddenPath(relPath: string): boolean {
  return relPath.replace(/\\/g, '/').split('/').some((seg) => seg.length > 1 && seg.startsWith('.') && seg !== '..');
}

// Remembered for the whole app on this device. Wrapped: some Android WebViews throw on storage.
const SHOW_HIDDEN_KEY = 'youcoded.projectView.showHidden';

export function readStoredShowHidden(): boolean {
  try { return localStorage.getItem(SHOW_HIDDEN_KEY) === '1'; } catch { return false; }
}

export function storeShowHidden(show: boolean): void {
  try { if (show) localStorage.setItem(SHOW_HIDDEN_KEY, '1'); else localStorage.removeItem(SHOW_HIDDEN_KEY); shareSetting(SHOW_HIDDEN_KEY); } catch { /* storage blocked */ }
}
