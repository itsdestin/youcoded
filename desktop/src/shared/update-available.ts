// The ONE answer to "has this installed item changed?", used by the Updates screen and by main.
import { isNewerVersion } from './version-compare';

export interface InstalledStamp {
  version?: string;
  commit?: string;
  tree?: string;
}

export interface ListedItem {
  version?: string;
  sourceType?: string;
  sourceMarketplace?: string;
  catalog?: { sourceCommit?: string; sourceTree?: string };
}

export function hasUpdate(listed: ListedItem, installed: InstalledStamp): boolean {
  const tree = listed.catalog?.sourceTree;
  // The folder's own git tree hash: moves exactly when this plugin's files do.
  if (tree && installed.tree) return tree !== installed.tree;
  const commit = listed.catalog?.sourceCommit;
  if (commit && installed.commit) return commit !== installed.commit;
  // WHY: for another author's plugin the listed "version" is a counter the marketplace invents, on a
  // different scale from the plugin's own. Never compare it; an install with no recorded commit is
  // offered the listed files once, which records one.
  if (isThirdParty(listed)) return !!commit;
  return isNewerVersion(installed.version, listed.version);
}

function isThirdParty(listed: ListedItem): boolean {
  if (listed.sourceType === 'url' || listed.sourceType === 'git-subdir') return true;
  return listed.sourceType === 'local' && !!listed.sourceMarketplace && listed.sourceMarketplace !== 'youcoded';
}

/** Why a part was not added to a bundle whose newest version asks for more: the Update button asks first. */
export const UPDATE_FIRST_MESSAGE = 'The newest version of this bundle asks to do something new. Update the bundle first, then add this.';

/** One installed item with a newer version listed. `changed` and `abilities` mean: ask before updating. */
export interface ItemUpdate {
  id: string;
  name: string;
  kind: 'skill' | 'theme';
  // The person's own changes are in the folder; an update keeps them as a copy.
  changed?: boolean;
  // What the new version can do that the installed one was not recorded as doing.
  abilities?: string[];
  // Not an update: an installed item now marked Caution. A warning only; nothing is switched off.
  caution?: boolean;
}

/** What a listing can do, one line each. 'adds' is just a count of skills, not an ability. */
export function abilityList(capabilities: Array<{ kind: string; label: string; detail?: string }> | undefined): string[] {
  return (capabilities ?? []).filter((c) => c.kind !== 'adds').map((c) => (c.detail ? `${c.label} (${c.detail})` : c.label));
}
