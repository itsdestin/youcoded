// "Keep this computer awake for N hours" (remote access settings).
import { powerSaveBlocker } from 'electron';
import type { RemoteConfig } from './remote-config';

export function createKeepAwake(remoteConfig?: RemoteConfig) {
  let blockerId: number | null = null;
  let timeout: ReturnType<typeof setTimeout> | null = null;
  const release = () => {
    if (blockerId !== null) { powerSaveBlocker.stop(blockerId); blockerId = null; }
  };
  return function applyKeepAwake(hours: number): void {
    release();
    if (timeout) { clearTimeout(timeout); timeout = null; }
    if (hours <= 0) return;
    blockerId = powerSaveBlocker.start('prevent-app-suspension');
    timeout = setTimeout(() => {
      release();
      if (remoteConfig) { remoteConfig.keepAwakeHours = 0; remoteConfig.save(); } // the setting reads Off again
    }, hours * 60 * 60 * 1000);
  };
}
