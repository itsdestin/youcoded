import { BUNDLED_PLUGIN_PINS, type BundledPluginPin } from '../shared/bundled-plugin-pins';
import { isNewerVersion } from '../shared/version-compare';

// Security: built-in plugins install from the exact commit this release was built with
// (shared/bundled-plugin-pins.ts), never "newest on GitHub". Pure decisions; plugin-installer.ts does git.

/** File written inside an installed built-in plugin recording which pinned commit it came from. */
export const PIN_MARKER_FILE = '.youcoded-pinned-commit';

export function getBundledPin(id: string): BundledPluginPin | undefined {
  return Object.prototype.hasOwnProperty.call(BUNDLED_PLUGIN_PINS, id) ? BUNDLED_PLUGIN_PINS[id] : undefined;
}

export type BundledSyncPlan = 'upgrade' | 'keep-newer' | 'unchanged';

/**
 * What to do with an installed built-in plugin at launch. A newer installed version is kept
 * (downgrading would surprise, and reinstalling every launch would loop). Same version without a
 * matching marker reinstalls once. Non-numeric versions compare as newer, so the pin wins.
 */
export function planBundledSync(args: {
  installedVersion: string | null;
  installedMarker: string | null;
  pin: Pick<BundledPluginPin, 'commit'>;
  pinnedVersion: string | null;
}): BundledSyncPlan {
  const { installedVersion, installedMarker, pin, pinnedVersion } = args;
  if (isNewerVersion(installedVersion ?? undefined, pinnedVersion ?? undefined)) return 'upgrade';
  if (installedVersion && pinnedVersion && installedVersion !== pinnedVersion) return 'keep-newer';
  return installedMarker === pin.commit ? 'unchanged' : 'upgrade';
}
