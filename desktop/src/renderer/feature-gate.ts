// "Does this feature work where I am?" from shared/device-table.ts; the only reader of that table for screens.
import { DEVICE_TABLE, type Door } from '../shared/device-table';
import { getPlatform, isRemoteMode } from './platform';

/** Read at call time. Remote wins: a browser or paired phone has no backend of its own. */
function currentDoor(): Door {
  if (isRemoteMode()) return 'remote';
  return getPlatform() === 'android' ? 'phoneApp' : 'computer';
}

/** False for an unknown id. */
export function featureWorks(id: string): boolean {
  return DEVICE_TABLE.find((row) => row.id === id)?.doors[currentDoor()] === 'works';
}
