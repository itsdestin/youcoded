import { describe, it, expect } from 'vitest';
import {
  classifyPushError,
  extractStderr,
  truncateStderr,
  TIMEOUT_SENTINEL,
  matchGitCorruption,
  isNetworkFailureStderr,
  stderrTail,
  REPO_CORRUPT_ERROR_CODE,
} from '../src/main/sync-error-classifier';
import type { BackendInstance } from '../src/main/sync-state';

const driveInstance: BackendInstance = {
  id: 'drive-personal',
  type: 'drive',
  label: 'Personal Drive',
  syncEnabled: true,
  config: { DRIVE_ROOT: 'Claude', rcloneRemote: 'gdrive' },
};

describe('classifyPushError', () => {
  it('returns CONFIG_MISSING when rclone reports missing section', () => {
    const stderr = `2026/04/17 14:59:50 CRITICAL: Failed to create file system for "gdrive:": didn't find section in config file ("gdrive")`;
    const w = classifyPushError(stderr, 'drive', driveInstance);
    expect(w.code).toBe('CONFIG_MISSING');
    expect(w.level).toBe('danger');
    expect(w.backendId).toBe('drive-personal');
    expect(w.fixAction?.kind).toBe('open-sync-setup');
    expect(w.dismissible).toBe(false);
    expect(w.stderr).toBeUndefined();
  });

  it('returns AUTH_EXPIRED for invalid_grant stderr', () => {
    const stderr = 'oauth2: "invalid_grant" "Token has been expired or revoked."';
    const w = classifyPushError(stderr, 'drive', driveInstance);
    expect(w.code).toBe('AUTH_EXPIRED');
  });

  it('returns QUOTA_EXCEEDED for storageQuotaExceeded stderr', () => {
    const stderr = 'googleapi: Error 403: storageQuotaExceeded';
    const w = classifyPushError(stderr, 'drive', driveInstance);
    expect(w.code).toBe('QUOTA_EXCEEDED');
    expect(w.fixAction?.kind).toBe('open-external');
  });

  it('returns NETWORK (warn level) for dial tcp stderr', () => {
    const stderr = 'dial tcp: lookup www.googleapis.com: no such host';
    const w = classifyPushError(stderr, 'drive', driveInstance);
    expect(w.code).toBe('NETWORK');
    expect(w.level).toBe('warn');
    expect(w.fixAction?.kind).toBe('retry');
  });

  it('returns RCLONE_MISSING when stderr contains ENOENT', () => {
    const w = classifyPushError('spawn rclone ENOENT', 'drive', driveInstance);
    expect(w.code).toBe('RCLONE_MISSING');
    expect(w.fixAction?.kind).toBe('open-external');
  });

  it('returns UNKNOWN for unrecognized stderr and preserves truncated stderr', () => {
    const stderr = 'some future rclone error we have never seen';
    const w = classifyPushError(stderr, 'drive', driveInstance);
    expect(w.code).toBe('UNKNOWN');
    expect(w.stderr).toBe(stderr);
  });

  it('UNKNOWN preserves stderr truncated to 500 chars', () => {
    const long = 'x'.repeat(600);
    const w = classifyPushError(long, 'drive', driveInstance);
    expect(w.stderr?.length).toBeLessThan(520);
    expect(w.stderr?.endsWith('(truncated)')).toBe(true);
  });

  it('github backend falls through to UNKNOWN for stderr matching no GitHub pattern', () => {
    const ghInstance: BackendInstance = { ...driveInstance, id: 'gh-personal', type: 'github' };
    // Some hypothetical future git error string — not matched by any current pattern.
    const w = classifyPushError('git: undocumented internal failure xyzzy', 'github', ghInstance);
    expect(w.code).toBe('UNKNOWN');
    expect(w.title).toBe('GitHub backup failed');
  });

  it('returns TIMEOUT (warn) when stderr contains the timeout sentinel', () => {
    const stderr = `${TIMEOUT_SENTINEL} child killed by SIGTERM after 600000ms\n`;
    const w = classifyPushError(stderr, 'drive', driveInstance);
    expect(w.code).toBe('TIMEOUT');
    expect(w.level).toBe('warn');
    expect(w.title).toBe('Google Drive backup timed out');
    expect(w.fixAction?.kind).toBe('retry');
  });

  it('TIMEOUT also classifies for github backends (universal pattern)', () => {
    const ghInstance: BackendInstance = { ...driveInstance, id: 'gh-personal', type: 'github' };
    const stderr = `${TIMEOUT_SENTINEL} child killed by SIGTERM after 300000ms\n`;
    const w = classifyPushError(stderr, 'github', ghInstance);
    expect(w.code).toBe('TIMEOUT');
    expect(w.title).toBe('GitHub backup timed out');
  });

  // ---- Universal: LOCAL_DISK_FULL ----

  it('returns LOCAL_DISK_FULL on Linux ENOSPC stderr', () => {
    const w = classifyPushError('write /home/u/.cache/x: no space left on device', 'drive', driveInstance);
    expect(w.code).toBe('LOCAL_DISK_FULL');
    expect(w.level).toBe('danger');
  });

  it('returns LOCAL_DISK_FULL on Windows disk-full stderr (also for github)', () => {
    const ghInstance: BackendInstance = { ...driveInstance, id: 'gh-personal', type: 'github' };
    const w = classifyPushError('There is not enough space on the disk.', 'github', ghInstance);
    expect(w.code).toBe('LOCAL_DISK_FULL');
  });

  // ---- Drive: RATE_LIMITED ----

  it('returns RATE_LIMITED for userRateLimitExceeded stderr', () => {
    const stderr = 'googleapi: Error 403: User Rate Limit Exceeded, userRateLimitExceeded';
    const w = classifyPushError(stderr, 'drive', driveInstance);
    expect(w.code).toBe('RATE_LIMITED');
    expect(w.level).toBe('warn');
  });

  it('RATE_LIMITED does not collide with QUOTA_EXCEEDED (both are 403)', () => {
    const quotaStderr = 'googleapi: Error 403: The user has exceeded their Drive storage quota, storageQuotaExceeded';
    const rateStderr = 'googleapi: Error 403: User Rate Limit Exceeded, userRateLimitExceeded';
    expect(classifyPushError(quotaStderr, 'drive', driveInstance).code).toBe('QUOTA_EXCEEDED');
    expect(classifyPushError(rateStderr, 'drive', driveInstance).code).toBe('RATE_LIMITED');
  });

  // ---- Drive: PERMISSION_DENIED ----

  it('returns PERMISSION_DENIED for insufficientFilePermissions stderr', () => {
    const stderr = 'googleapi: Error 403: The user does not have sufficient permissions for file, insufficientFilePermissions';
    const w = classifyPushError(stderr, 'drive', driveInstance);
    expect(w.code).toBe('PERMISSION_DENIED');
    expect(w.level).toBe('danger');
  });

  // ---- GitHub patterns ----

  const ghInstance: BackendInstance = { ...driveInstance, id: 'gh-personal', type: 'github' };

  it('returns GITHUB_AUTH for fatal: Authentication failed', () => {
    const stderr = 'fatal: Authentication failed for https://github.com/user/repo';
    const w = classifyPushError(stderr, 'github', ghInstance);
    expect(w.code).toBe('GITHUB_AUTH');
    expect(w.fixAction?.kind).toBe('open-sync-setup');
  });

  it('returns GITHUB_AUTH for SSH publickey rejection', () => {
    const stderr = 'git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.';
    const w = classifyPushError(stderr, 'github', ghInstance);
    expect(w.code).toBe('GITHUB_AUTH');
  });

  it('returns GITHUB_REPO_NOT_FOUND for missing repo', () => {
    const stderr = 'remote: Repository not found.\nfatal: repository not accessible';
    const w = classifyPushError(stderr, 'github', ghInstance);
    expect(w.code).toBe('GITHUB_REPO_NOT_FOUND');
  });

  it('returns GITHUB_LARGE_FILE for GH001', () => {
    const stderr = 'remote: error: GH001: Large files detected. You may want to try Git Large File Storage';
    const w = classifyPushError(stderr, 'github', ghInstance);
    expect(w.code).toBe('GITHUB_LARGE_FILE');
  });

  it('returns GITHUB_PUSH_REJECTED for non-fast-forward', () => {
    const stderr = ' ! [rejected]        main -> main (non-fast-forward)\nUpdates were rejected because the tip of your current branch is behind';
    const w = classifyPushError(stderr, 'github', ghInstance);
    expect(w.code).toBe('GITHUB_PUSH_REJECTED');
    expect(w.level).toBe('warn');
  });

  it('returns GITHUB_NETWORK for resolve-host failures', () => {
    const stderr = 'fatal: unable to access https://github.com/x/y.git: Could not resolve host: github.com';
    const w = classifyPushError(stderr, 'github', ghInstance);
    expect(w.code).toBe('GITHUB_NETWORK');
    expect(w.level).toBe('warn');
  });

  it('SSH connection timeout falls to GITHUB_NETWORK, not GITHUB_REPO_NOT_FOUND', () => {
    // Real git stderr for an SSH transport timeout includes "Could not read
    // from remote repository." as a secondary line. REPO_NOT_FOUND must NOT
    // catch this — it's a transport issue, not a missing repo. Regression
    // guard for the deleted match line in GITHUB_REPO_NOT_FOUND.
    const stderr = 'ssh: connect to host github.com port 22: Connection timed out\nfatal: Could not read from remote repository.';
    const w = classifyPushError(stderr, 'github', ghInstance);
    expect(w.code).toBe('GITHUB_NETWORK');
  });

  it('"Could not read from remote repository" alone does NOT match REPO_NOT_FOUND', () => {
    // A bare "Could not read from remote repository" with no other markers is
    // ambiguous — most likely a transport blip. It should fall through to
    // UNKNOWN rather than misleadingly tell the user the repo is missing.
    const stderr = 'fatal: Could not read from remote repository.';
    const w = classifyPushError(stderr, 'github', ghInstance);
    expect(w.code).toBe('UNKNOWN');
  });

  it('GitHub patterns do not leak into drive classification', () => {
    const stderr = 'fatal: Authentication failed for https://github.com/user/repo';
    const w = classifyPushError(stderr, 'drive', driveInstance);
    // Drive classifier must not match github auth strings — falls through to UNKNOWN.
    expect(w.code).toBe('UNKNOWN');
  });
});

describe('extractStderr', () => {
  it('returns sentinel + stderr when child was killed by signal', () => {
    const out = extractStderr({ killed: true, signal: 'SIGTERM', stderr: '' }, 60000);
    expect(out).toContain(TIMEOUT_SENTINEL);
    expect(out).toContain('SIGTERM');
    expect(out).toContain('60000ms');
  });

  it('preserves any partial stderr the child managed to write before kill', () => {
    const out = extractStderr({ killed: true, signal: 'SIGTERM', stderr: 'partial output' }, 60000);
    expect(out).toContain(TIMEOUT_SENTINEL);
    expect(out).toContain('partial output');
  });

  it('returns plain stderr when child exited non-zero (not timed out)', () => {
    const out = extractStderr({ stderr: 'real rclone error' }, 60000);
    expect(out).toBe('real rclone error');
    expect(out).not.toContain(TIMEOUT_SENTINEL);
  });

  it('falls back to message when neither killed nor stderr is set', () => {
    const out = extractStderr({ message: 'Command failed: rclone copy' }, 60000);
    expect(out).toBe('Command failed: rclone copy');
  });
});

describe('truncateStderr', () => {
  it('returns input unchanged when under 500 chars', () => {
    expect(truncateStderr('hello')).toBe('hello');
  });
  it('truncates input over 500 chars with suffix', () => {
    const out = truncateStderr('a'.repeat(501));
    expect(out.length).toBeLessThan(520);
    expect(out.endsWith('(truncated)')).toBe(true);
  });
});

describe('classifyGitFailure primitives', () => {
  it('recognizes the crash-corruption signatures', () => {
    // Real stderr captured from the 2026-07-27 Z13 incident.
    expect(matchGitCorruption('error: object file .git/objects/32/5153…bf8b94c is empty\nfatal: bad object HEAD')).toContain('is empty');
    expect(matchGitCorruption('fatal: bad object refs/heads/main')).toContain('bad object');
    expect(matchGitCorruption('error: unable to read 3251535497a31d0436ae0f81533468121bf8b94c')).toContain('unable to read');
    expect(matchGitCorruption('fatal: index file corrupt')).toContain('index file corrupt');
    expect(matchGitCorruption('fatal: not a git repository: /x/.youcoded/sync.git')).toContain('not a git repository');
    expect(matchGitCorruption('error: Unknown object type for 12ac40…')).toContain('Unknown object type');
    expect(matchGitCorruption('fatal: bad ref for refs/heads/main')).toContain('bad ref');
    expect(matchGitCorruption('error: loose object 99d1… is corrupt')).toContain('corrupt');
  });

  it('does NOT flag benign / unrelated failures as corruption', () => {
    // First push: origin/main doesn't exist yet — the ahead-probe's expected failure.
    expect(matchGitCorruption('fatal: Invalid revision range origin/main..main')).toBeNull();
    expect(matchGitCorruption("fatal: couldn't find remote ref main")).toBeNull();
    expect(matchGitCorruption('nothing to commit, working tree clean')).toBeNull();
    expect(matchGitCorruption("fatal: unable to access 'https://github.com/x/y.git/': Could not resolve host: github.com")).toBeNull();
    expect(matchGitCorruption('')).toBeNull();
  });

  it('does NOT flag remote-authored corruption-shaped lines as LOCAL repo damage', () => {
    // The server writes `remote:`-prefixed lines verbatim into our stderr on
    // fetch/push. A misconfigured or corrupt SERVER-side repo must never
    // trigger THIS device's repair() — that would reset a perfectly healthy
    // local `main` to origin/main and discard readable local commits over a
    // problem that isn't local at all.
    expect(matchGitCorruption('remote: error: unable to read object 123')).toBeNull();
    expect(matchGitCorruption('remote: fatal: bad object HEAD')).toBeNull();
    // Same text, un-prefixed (i.e. actually ours), must still match.
    expect(matchGitCorruption('error: unable to read object 123')).toContain('unable to read');
    expect(matchGitCorruption('fatal: bad object HEAD')).toContain('bad object');
  });

  it('does NOT flag a missing/unmounted space root (cwd-read fatal) as repo corruption', () => {
    // "unable to read current working directory" is git failing to resolve
    // its OWN cwd (the space root was deleted or an external drive was
    // unmounted mid-cycle) — not an object/ref integrity problem. It happens
    // to contain the substring "unable to read" too. Misclassifying it would
    // call repair(), whose Tier 2 fallback recreates <root>/.youcoded via a
    // recursive mkdir — silently rebuilding the deleted/unmounted mount point
    // as a plain local directory and then repopulating it from the remote at
    // the WRONG path.
    expect(matchGitCorruption('fatal: unable to read current working directory: No such file or directory')).toBeNull();
    // The object-integrity "unable to read" must still match.
    expect(matchGitCorruption('error: unable to read 3251535497a31d0436ae0f81533468121bf8b94c')).toContain('unable to read');
  });

  it('recognizes network failures (the silent-offline allowlist)', () => {
    expect(isNetworkFailureStderr('fatal: unable to access …: Could not resolve host: github.com')).toBe(true);
    expect(isNetworkFailureStderr('fatal: unable to access …: Connection timed out')).toBe(true);
    expect(isNetworkFailureStderr('ssh: connect to host github.com port 22: Network is unreachable')).toBe(true);
    expect(isNetworkFailureStderr("fatal: couldn't find remote ref main")).toBe(true); // empty remote: first device, pre-first-push
    expect(isNetworkFailureStderr('fatal: bad object HEAD')).toBe(false);
    expect(isNetworkFailureStderr('remote: Repository not found.')).toBe(false);
  });

  it('stderrTail keeps the end of long stderr (where git puts the fatal line)', () => {
    const s = 'error: line1\n'.repeat(200) + 'fatal: the actual cause';
    expect(stderrTail(s)).toContain('fatal: the actual cause');
    expect(stderrTail(s).length).toBeLessThanOrEqual(300);
    expect(stderrTail('short')).toBe('short');
    expect(REPO_CORRUPT_ERROR_CODE).toBe('repo-corrupt');
  });
});
