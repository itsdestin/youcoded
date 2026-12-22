// The one-time notice that a damaged Claude Code settings file was replaced. Says nothing about a cause. Approved wording;
// shared with dev/workbench/ToastPractice.
import { announce } from './announce';
import { isAndroid, isRemoteMode } from '../platform';

export const SETTINGS_REPAIR_MESSAGE = "Your Claude Code settings couldn't be read, so YouCoded reset them. Your old settings are saved in a file.";
const SHOW_BUTTON = 'Show file';

/** Long: the file changed behind the person's back. */
export function announceSettingsRepaired(backupPath: string, durationMs = 30_000): void {
  // No button on a phone: the file is on the computer.
  const canShow = !isAndroid() && !isRemoteMode();
  announce(SETTINGS_REPAIR_MESSAGE, { durationMs, untilClosed: true, action: canShow ? {
    label: SHOW_BUTTON,
    onClick: () => { void window.claude?.shell?.showItemInFolder?.(backupPath); },
  } : undefined });  // stays until closed
}
