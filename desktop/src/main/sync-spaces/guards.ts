// Pure helpers for sync-spaces. NO fs/os imports, so they unit-test without mocks.

import { PROVIDER_CAPS } from '../../shared/session-capabilities';

// Why: a name created on macOS/Linux must not break a Windows device later.
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const INVALID_CHARS = /[<>:"|?*\x00-\x1f/\\]/;

/** Returns an error message, or null when the name is safe on every platform. */
export function validateSyncName(name: string): string | null {
  if (!name || name === '.' || name === '..') return 'Name is empty or invalid';
  if (WINDOWS_RESERVED.test(name)) return `"${name}" is a reserved name on Windows`;
  if (INVALID_CHARS.test(name)) return 'Name contains a character not allowed on all platforms (< > : " | ? * / \\)';
  if (/[. ]$/.test(name)) return 'Name cannot end with a dot or space (Windows restriction)';
  if (name.length > 100) return 'Name is too long (max 100 characters)';
  return null;
}

// Secrets. ENFORCED at staging (stageAll), not just ignored: a project's own `!.env` beats
// info/exclude.
const NEVER_SYNC: string[] = [
  '.env', '.env.*', '*.pem', '*.key', 'id_rsa*', 'id_ed25519*', '*.credentials.json',
];

// Default ignores: build junk + secrets, written to each hidden repo's info/exclude.
export const DEFAULT_IGNORES: string[] = [
  // Leases/ are heartbeats rewritten every 30s; versioning them bloats history until real
  // syncs starve. Guards legacy dirs and stray writers.
  // WHY by the app's own file shape at its own place and not the folder's name: a person's own "Leases" folder (rental papers) must sync.
  `/Leases/${[8, 4, 4, 4, 12].map((n) => '[0-9a-f]'.repeat(n)).join('-')}*`,
  'node_modules/', '.git/', '.youcoded/', 'dist/', 'build/', 'out/', 'target/',
  '.venv/', 'venv/', '__pycache__/', '.pytest_cache/', '.gradle/',
  '.DS_Store', 'Thumbs.db', 'desktop.ini',
  // Temp left by a crashed "+ Add file" import inside the project (artifacts/import-file.ts).
  '.youcoded-import-*.part',
  // A page update's temp folder (pages sharing, page-swap.ts): half-written files of a swap that has not finished
  // must never travel to another computer, where they would look like part of the page.
  '.swap-*/',
  ...NEVER_SYNC,
];

/**
 * Personal folders that stay on this computer: all records of a provider whose conversations
 * are not copied between computers (not even names). Only providers with a conversation file.
 * gitignore syntax, anchored to the space root by the inner "/".
 */
export const PERSONAL_KEPT_HERE: string[] = (Object.keys(PROVIDER_CAPS) as Array<keyof typeof PROVIDER_CAPS>)
  .filter((p) => !PROVIDER_CAPS[p].syncsTranscript && PROVIDER_CAPS[p].hasTranscriptFile)
  .flatMap((p) => [`Conversations/${p}/`, `ConversationNames/${p}/`, `Handoffs/${p}/`]);

/** True for a Personal-space path inside one of those folders (or the folder itself). Forward or back slashes. */
export function isPersonalKeptHere(relPath: string): boolean {
  const rel = relPath.replace(/\\/g, '/');
  return PERSONAL_KEPT_HERE.some((dir) => rel === dir.slice(0, -1) || rel.startsWith(dir));
}

/** Folder names DEFAULT_IGNORES skips anywhere. The watcher's synchronous `ignored` check
 *  cannot ask git, so these catch a new venv or build folder at once. Derived, so no drift. */
export const DEFAULT_IGNORED_DIR_NAMES: ReadonlySet<string> = new Set(
  DEFAULT_IGNORES.filter(p => p.endsWith('/') && !p.includes('*')).map(p => p.slice(0, -1)),
);

/** DEFAULT_IGNORES for non-git consumers (iCloud backup): 'name/' matches a folder segment,
 *  '*' globs match the basename. Backups must scrub at least what sync scrubs. */
export function isIgnoredPath(relPath: string, isDirectory = true): boolean {
  return matchesAny(relPath, DEFAULT_IGNORES, isDirectory);
}

// "name (from Laptop, <date>).ext" → "name.ext" (see conflictCopyName).
const CONFLICT_SUFFIX = / \(from .+, \d{4}-\d{2}-\d{2}\)/;

/** True for a secret that must never leave this device, including a "(from …)" copy of one. */
export function isNeverSyncPath(relPath: string): boolean {
  return matchesAny(relPath, NEVER_SYNC) || matchesAny(relPath.replace(CONFLICT_SUFFIX, ''), NEVER_SYNC);
}

function matchesAny(relPath: string, patterns: string[], isDirectory = true): boolean {
  const segments = relPath.split(/[\\/]/).filter(Boolean);
  const base = segments[segments.length - 1] ?? '';
  for (const pattern of patterns) {
    if (pattern.startsWith('/')) {
      // one place from the top of the folder, as git reads it: `[..]` as written, `*` within one name
      if (new RegExp(`^${pattern.slice(1).split('*').join('[^/]*')}$`).test(segments.join('/'))) return true;
    } else if (pattern.endsWith('/')) {
      const dir = pattern.slice(0, -1);
      // Trailing slash means folders only: a plain FILE named 'build' still syncs.
      // WHY the glob branch: '.swap-*/' (a page update's temp folder) names a family of folders, not one.
      if (dir.includes('*')) {
        const re = new RegExp(`^${dir.split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
        if (segments.some(seg => re.test(seg))) return true;
      } else if (segments.slice(0, -1).includes(dir) || (isDirectory && base === dir)) return true;
    } else if (pattern.includes('*')) {
      const re = new RegExp(`^${pattern.split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
      if (re.test(base)) return true;
    } else if (base === pattern) {
      return true;
    }
  }
  return false;
}

/** Files over this cap don't live-sync (the daily backup covers them). */
export const MAX_SYNC_FILE_BYTES = 50 * 1024 * 1024;

// Import refuses folders with more files than this (ignored ones not counted). Later growth
// is handled by the engine's WATCH_BUDGET.
export const MAX_IMPORT_FILE_COUNT = 20_000;

/** "notes (from Laptop, <date>).md": the visible conflict copy. */
export function conflictCopyName(relPath: string, deviceName: string, when: Date): string {
  const date = when.toISOString().slice(0, 10);
  const dot = relPath.lastIndexOf('.');
  const slash = Math.max(relPath.lastIndexOf('/'), relPath.lastIndexOf('\\'));
  // WHY: a device name is free text ("Sam/Max: \"iMac\""), and a file name must be one every system can save
  const suffix = ` (from ${deviceName.replace(/[\\/:*?"<>|\x00-\x1f]+/g, '-')}, ${date})`;
  if (dot > slash + 1) return `${relPath.slice(0, dot)}${suffix}${relPath.slice(dot)}`;
  return `${relPath}${suffix}`;
}
