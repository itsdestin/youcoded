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
