// "Keep this computer awake for N hours" (remote access settings).
import { powerSaveBlocker } from 'electron';
import type { RemoteConfig } from './remote-config';
import { log } from './logger';

const HOUR = 60 * 60 * 1000;
const CLOCK_CHECK_MS = 60 * 1000;

function trySave(remoteConfig: RemoteConfig): void {
  // Runs from a timer and at launch: a full disk here must not take the app down.
  try { remoteConfig.save(); }
  catch (err) { log('WARN', 'keep-awake', 'could not save the keep-awake setting', { error: String(err) }); }
}

export function createKeepAwake(remoteConfig?: RemoteConfig) {
  let blockerId: number | null = null;
  let timeout: ReturnType<typeof setTimeout> | null = null;
  const release = () => {
    if (blockerId !== null) { powerSaveBlocker.stop(blockerId); blockerId = null; }
  };
  /** `until` is when it ends; choosing a duration leaves it out. The caller saves. */
  return function applyKeepAwake(hours: number, until = Date.now() + hours * HOUR): void {
    release();
    if (timeout) { clearTimeout(timeout); timeout = null; }
    const on = hours > 0 && until > Date.now();
    if (remoteConfig) remoteConfig.keepAwakeUntil = on ? until : 0;
    if (!on) return;
    blockerId = powerSaveBlocker.start('prevent-app-suspension');
    // WHY in steps against the clock: a timer does not count time asleep, so one long timer held the computer
    // awake hours past the end after a sleep.
    const check = (): void => {
      const left = until - Date.now();
      if (left > 0) { timeout = setTimeout(check, Math.min(left, CLOCK_CHECK_MS)); return; }
      release();
      if (remoteConfig) { remoteConfig.keepAwakeHours = 0; remoteConfig.keepAwakeUntil = 0; trySave(remoteConfig); } // the setting reads Off again
    };
    check();
  };
}

/** At launch: hold for what is left of the chosen time, or read Off once it has passed. */
export function resumeKeepAwake(remoteConfig: RemoteConfig, apply: ReturnType<typeof createKeepAwake>): void {
  const { keepAwakeHours: hours, keepAwakeUntil: until } = remoteConfig;
  if (!(hours > 0)) return;
  if (until && until <= Date.now()) {
    remoteConfig.keepAwakeHours = 0;
    remoteConfig.keepAwakeUntil = 0;
    trySave(remoteConfig);
    return;
  }
  apply(hours, until || undefined);
  if (!until) trySave(remoteConfig); // saved before end times were stored
}
