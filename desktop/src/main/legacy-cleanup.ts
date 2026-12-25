import fs from 'fs';
import os from 'os';
import path from 'path';

/**
 * Removes the old youcoded-core clone at launch (its hooks now ship in the app); reconcileHooks()
 * then prunes its settings.json entries. Non-fatal: a failure just retries next launch.
 */

export interface LegacyCleanupResult {
  removed: boolean;
  path?: string;
  error?: string;
}

export function cleanupLegacyYoucodedCore(): LegacyCleanupResult {
  const legacyPath = path.join(os.homedir(), '.claude', 'plugins', 'youcoded-core');

  if (!fs.existsSync(legacyPath)) {
    return { removed: false };
  }

  try {
    fs.rmSync(legacyPath, { recursive: true, force: true });
    return { removed: true, path: legacyPath };
  } catch (e) {
    return { removed: false, path: legacyPath, error: String(e) };
  }
}
