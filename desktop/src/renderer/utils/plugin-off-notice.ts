// The notice that YouCoded turned a plugin off. Shared with dev/workbench/ToastPractice.
import { announce } from './announce';

const PLUGIN_TURNED_OFF_MESSAGE = 'We turned off a plugin that was found to be unsafe.';
export const OPEN_LIBRARY_EVENT = 'youcoded:open-library';

export function announcePluginTurnedOff(durationMs = 10_000): void {
  // Stays until closed: something done behind the person's back (`durationMs` has no effect with `untilClosed`; callers still pass it).
  announce(PLUGIN_TURNED_OFF_MESSAGE, { durationMs, untilClosed: true, action: {
    label: 'Show',
    onClick: () => window.dispatchEvent(new Event(OPEN_LIBRARY_EVENT)),
  } });
}
