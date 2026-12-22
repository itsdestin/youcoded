import * as fs from 'fs';
import * as path from 'path';

// One-time switch-off of the protection overrides: no screen shows or undoes them, and a permission the user
// cannot see must not stay on. A module taking a path, so it can be tested (tests cannot import main.ts).

export type OverrideMigration = 'migrated' | 'already-done' | 'skipped';

/** Written once, so a second run never overrules a later deliberate choice. */
export const CLEARED_MARKER = 'permissionOverridesClearedAt';

/** 'skipped' = no file, or it could not be read or written. Never throws: this runs at startup. */
export function migratePermissionOverrides(defaultsPath: string): OverrideMigration {
  let parsed: Record<string, any>;
  try {
    parsed = JSON.parse(fs.readFileSync(defaultsPath, 'utf-8'));
  } catch {
    return 'skipped'; // no file yet, or unreadable
  }
  if (!parsed || typeof parsed !== 'object') return 'skipped';
  if (parsed[CLEARED_MARKER]) return 'already-done';

  const current = parsed.permissionOverrides;
  const cleared: Record<string, boolean> = {};
  if (current && typeof current === 'object') {
    for (const key of Object.keys(current)) cleared[key] = false;
  }

  const next = { ...parsed, permissionOverrides: cleared, [CLEARED_MARKER]: new Date().toISOString() };
  try {
    fs.mkdirSync(path.dirname(defaultsPath), { recursive: true });
    fs.writeFileSync(defaultsPath, JSON.stringify(next, null, 2));
  } catch {
    return 'skipped';
  }
  return 'migrated';
}
