/** Pure mapping of rclone/git/iCloud stderr to a SyncWarning. A specific code only on a confident substring match, else UNKNOWN. */

import type { SyncWarning, BackendType, BackendInstance } from './sync-state';

interface Pattern {
  code: string;
  level: 'danger' | 'warn';
  match: (stderr: string) => boolean;
  title: (backendType: BackendType, instance: BackendInstance) => string;
  body: (backendType: BackendType, instance: BackendInstance) => string;
  fixAction: (instance: BackendInstance) => SyncWarning['fixAction'];
}

// Prepended to stderr when Node's own `timeout:` killed the child: its stderr is then empty.
export const TIMEOUT_SENTINEL = '[timeout-killed]';

// Checked first for every backend. Order matters: more specific patterns first.
// These labels become Backup & sync's buttons: every retry button reads exactly "Try again".
const UNIVERSAL_PATTERNS: Pattern[] = [
  {
    code: 'TIMEOUT',
    level: 'warn',
    match: (s) => s.includes(TIMEOUT_SENTINEL),
    title: (bt) => `${backendLabel(bt)} backup timed out`,
    body: (bt) =>
      `A ${backendLabel(bt)} upload didn't finish in time. This usually means a large file or slow connection. We'll try again on the next sync.`,
    fixAction: (inst) => ({
      label: 'Try again',
      kind: 'retry',
      payload: { backendId: inst.id },
    }),
  },
  {
    // This device's disk (a full Drive is QUOTA_EXCEEDED).
    code: 'LOCAL_DISK_FULL',
    level: 'danger',
    match: (s) =>
      s.includes('no space left on device') ||
      s.includes('There is not enough space on the disk') ||
      s.includes('ENOSPC'),
    title: () => 'Local disk is full',
    body: () =>
      "Sync can't continue because this device's disk is full. Free up space and we'll try again on the next sync.",
    fixAction: (inst) => ({
      label: 'Try again',
      kind: 'retry',
      payload: { backendId: inst.id },
    }),
  },
];

// Order matters: first match wins. Long substrings, to avoid misclassification.
const RCLONE_PATTERNS: Pattern[] = [
  {
    code: 'CONFIG_MISSING',
    level: 'danger',
    match: (s) => s.includes("didn't find section in config file"),
    title: () => "Google Drive isn't connected",
    body: () =>
      "The saved Google Drive connection is missing. Reconnect to resume backups.",
    fixAction: (inst) => ({
      label: 'Reconnect Google Drive',
      kind: 'open-sync-setup',
      payload: { backendId: inst.id },
    }),
  },
  {
    code: 'AUTH_EXPIRED',
    level: 'danger',
    match: (s) =>
      s.includes('invalid_grant') ||
      s.includes('token has been expired or revoked') ||
      s.includes('401 Unauthorized'),
    title: () => 'Google Drive sign-in expired',
    body: () =>
      'Your Google Drive access expired. Sign in again to resume backups.',
    fixAction: (inst) => ({
      label: 'Sign in again',
      kind: 'open-sync-setup',
      payload: { backendId: inst.id },
    }),
  },
  {
    code: 'QUOTA_EXCEEDED',
    level: 'danger',
    match: (s) =>
      s.includes('storageQuotaExceeded') || s.includes('quotaExceeded'),
    title: () => 'Google Drive is full',
    body: () =>
      "Google Drive is out of space. Free up space or upgrade your storage plan.",
    fixAction: () => ({
      label: 'Open Drive storage',
      kind: 'open-external',
      payload: { url: 'https://one.google.com/storage' },
    }),
  },
  {
    code: 'NETWORK',
    level: 'warn',
    match: (s) =>
      s.includes('dial tcp') ||
      s.includes('no such host') ||
      s.includes('i/o timeout') ||
      s.includes('connection refused'),
    title: () => "Can't reach Google Drive",
    body: () =>
      "Couldn't connect to Google Drive. We'll try again on the next sync.",
    fixAction: (inst) => ({
      label: 'Try again',
      kind: 'retry',
      payload: { backendId: inst.id },
    }),
  },
  {
    // API rate limit (a 403 with a reason string), not storage full or ACL.
    code: 'RATE_LIMITED',
    level: 'warn',
    match: (s) =>
      s.includes('rateLimitExceeded') ||
      s.includes('userRateLimitExceeded') ||
      s.includes('Too Many Requests') ||
      s.includes('429 Too Many'),
    title: () => 'Google Drive asked us to slow down',
    body: () =>
      "Google is asking us to slow down on Drive uploads. We'll wait and try again on the next sync.",
    fixAction: (inst) => ({
      label: 'Try again',
      kind: 'retry',
      payload: { backendId: inst.id },
    }),
  },
  {
    // Signed in but not allowed to write at the destination.
    code: 'PERMISSION_DENIED',
    level: 'danger',
    match: (s) =>
      s.includes('insufficientFilePermissions') ||
      s.includes('does not have sufficient permissions') ||
      s.includes('cannotModifyViewersCanCopyContent'),
    title: () => "Google Drive denied write access",
    body: () =>
      "Drive accepted the sign-in but blocked the write. The destination folder may be read-only or owned by another account.",
    fixAction: (inst) => ({
      label: 'Open sync settings',
      kind: 'open-sync-setup',
      payload: { backendId: inst.id },
    }),
  },
];

// Spawn ENOENT happens before rclone writes any stderr.
const RCLONE_MISSING: Pattern = {
  code: 'RCLONE_MISSING',
  level: 'danger',
  match: (s) => s.includes('ENOENT'),
  title: () => "rclone isn't installed",
  body: () =>
    "Google Drive sync needs a free program called rclone, which isn't installed. Install it to enable backups.",
  // Setup offers "Install now" and then signs in again: no developer website.
  fixAction: (instance) => ({
    label: 'Install rclone',
    kind: 'open-sync-setup',
    payload: { backendId: instance.id },
  }),
};

const UNKNOWN: Pattern = {
  code: 'UNKNOWN',
  level: 'danger',
  match: () => true,
  title: (bt) => `${backendLabel(bt)} backup failed`,
  body: (bt) =>
    `Backups to ${backendLabel(bt)} are failing. See details in the sync panel.`,
  fixAction: (inst) => ({
    label: 'Try again',
    kind: 'retry',
    payload: { backendId: inst.id },
  }),
};

function backendLabel(t: BackendType): string {
  return t === 'drive' ? 'Google Drive' : t === 'github' ? 'GitHub' : 'iCloud';
}

/** Bound log and file size. */
export function truncateStderr(stderr: string): string {
  if (stderr.length <= 500) return stderr;
  return stderr.slice(0, 500) + '… (truncated)';
}

/** Stderr from a failed exec. A timeout kill leaves none, so a sentinel is added for the classifier. */
export function extractStderr(e: any, timeoutMs: number): string {
  if (e?.killed && e?.signal) {
    return `${TIMEOUT_SENTINEL} child killed by ${e.signal} after ${timeoutMs}ms\n${e.stderr || ''}`;
  }
  return e?.stderr || e?.message || '';
}

/** Classify a push failure. Pure. */
export function classifyPushError(
  stderr: string,
  backendType: BackendType,
  instance: BackendInstance,
): SyncWarning {
  // iCloud has no specific patterns.
  const backendSpecific = backendType === 'drive' ? [RCLONE_MISSING, ...RCLONE_PATTERNS] : [];
  const patterns = [...UNIVERSAL_PATTERNS, ...backendSpecific];
  const picked = patterns.find((p) => p.match(stderr)) || UNKNOWN;

  return {
    code: picked.code,
    level: picked.level,
    backendId: instance.id,
    title: picked.title(backendType, instance),
    body: picked.body(backendType, instance),
    fixAction: picked.fixAction(instance),
    dismissible: false,
    stderr: picked.code === 'UNKNOWN' ? truncateStderr(stderr) : undefined,
    createdEpoch: Math.floor(Date.now() / 1000),
  };
}

// --- Git failure primitives, consumed by git-transport.ts ---
// Failure is the default there: benign cases are an explicit allowlist, so a corrupted repo cannot report "synced".

/** Marker for a corrupt hidden sync repo; triggers repair(). Never string-match prose. */
export const REPO_CORRUPT_ERROR_CODE = 'repo-corrupt';

/** Marker for a FAILED repair attempt; shared by engine and renderer. */
export const REPO_REPAIR_FAILED_ERROR_CODE = 'repo-repair-failed';

// What git prints after power loss truncates objects, refs or the index. Not a generic /corrupt/: advice text uses the word.
const CORRUPTION_PATTERNS: RegExp[] = [
  /object file .* is empty/i,
  /bad object/i,
  /unable to read/i,
  /index file corrupt/i,
  /index file smaller than expected/i,
  /not a git repository/i,
  /unknown object type/i,
  /bad ref/i,
  /loose object .* is corrupt/i,
  /missing (blob|tree|commit|object)/i,
];

/** The first stderr line evidencing corruption (the line, so errors can show the real detail), or null. */
export function matchGitCorruption(stderr: string): string | null {
  if (!stderr) return null;
  for (const line of stderr.split('\n')) {
    // `remote:` lines describe the SERVER repo; repairing a healthy local repo for them would discard local history.
    if (/^remote:/i.test(line)) continue;
    // Space root deleted or drive unmounted, not damage: repair() would recreate the path and repopulate the WRONG place.
    if (/unable to read current working directory/i.test(line)) continue;
    if (CORRUPTION_PATTERNS.some(p => p.test(line))) return line.trim();
  }
  return null;
}

// Silent-offline allowlist: offline never alarms. "couldn't find remote ref" is a new EMPTY remote before its first push.
const NETWORK_PATTERNS: RegExp[] = [
  /could not resolve host/i,
  /unable to access/i,
  /connection timed out/i,
  /connection refused/i,
  /network is unreachable/i,
  /could not read from remote repository/i,
  /couldn't find remote ref/i,
  /operation timed out/i,
];

/** Network/offline, or an empty remote: kept silent by design. */
export function isNetworkFailureStderr(stderr: string): boolean {
  return NETWORK_PATTERNS.some(p => p.test(stderr || ''));
}

/** Last `max` chars of stderr: git puts the fatal line at the END. */
export function stderrTail(stderr: string, max = 300): string {
  const s = (stderr || '').trim();
  return s.length <= max ? s : s.slice(s.length - max);
}
