/**
 * IPC handlers behind the Sync setup wizard (detect, install, sign in, create repo). No generic shell exec:
 * each runs one predetermined command with input validation and a timeout.
 */

import { isTestCopy, REFUSED_INSTALL } from './test-copy';
import { execFile } from 'child_process';
import { promisify } from 'util';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { scrubAppOnlyEnv } from './child-env';
import { isRunningOnPhone } from './backup-platform';

const execFileAsync = promisify(execFile);

// --- Timeouts ---
const DETECT_TIMEOUT = 15_000;       // 15s for detection (which, listremotes, auth status)
const INSTALL_TIMEOUT = 300_000;     // 5m for tool installation
const AUTH_TIMEOUT = 300_000;        // 5m for OAuth (covers slow 2FA and device-code flows)
const REPO_TIMEOUT = 30_000;         // 30s for repo creation

// --- Helpers ---

/** Safely run a command and return { code, stdout, stderr }. Never throws. */
async function safeExec(
  cmd: string,
  args: string[],
  opts?: { timeout?: number; cwd?: string; env?: Record<string, string> }
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      timeout: opts?.timeout ?? DETECT_TIMEOUT,
      cwd: opts?.cwd,
      env: scrubAppOnlyEnv({ ...process.env, ...(opts?.env || {}) }),
    });
    return { code: 0, stdout: stdout?.toString() || '', stderr: stderr?.toString() || '' };
  } catch (e: any) {
    return {
      code: e.code ?? 1,
      stdout: e.stdout?.toString() || '',
      stderr: e.stderr?.toString() || e.message || '',
    };
  }
}

/** One Google sign-in: killed when `signal` fires, and settles only after rclone has really exited. */
function signInExec(args: string[], signal: AbortSignal): Promise<{ code: number; stderr: string }> {
  if (signal.aborted) return Promise.resolve({ code: 1, stderr: '' });
  return new Promise((resolve) => {
    // Not execFile's own `signal` option: that reports back before the process is gone, and the old one
    // still holds rclone's sign-in port.
    const child = execFile('rclone', args, { timeout: AUTH_TIMEOUT }, (err, _stdout, stderr) => {
      signal.removeEventListener('abort', kill);
      resolve({ code: err ? 1 : 0, stderr: stderr?.toString() || err?.message || '' });
    });
    const kill = () => { child.kill(); };
    signal.addEventListener('abort', kill, { once: true });
  });
}

/** Find a binary in PATH. Returns the full path or null. */
async function findBinary(name: string): Promise<string | null> {
  // Use 'where' on Windows, 'which' elsewhere
  const finder = process.platform === 'win32' ? 'where' : 'which';
  const result = await safeExec(finder, [name]);
  if (result.code === 0 && result.stdout.trim()) {
    return result.stdout.trim().split('\n')[0].trim();
  }
  return null;
}

// --- Public API ---

/**
 * Check what's installed/configured for a given backend type.
 * Detection only — no side effects.
 */
export async function checkSyncPrereqs(backend: 'drive' | 'github' | 'icloud'): Promise<{
  rcloneInstalled: boolean;
  gdriveConfigured: boolean;
  gdriveRemoteName: string | null;
  ghInstalled: boolean;
  ghAuthenticated: boolean;
  ghUsername: string | null;
  icloudPath: string | null;
}> {
  const result = {
    rcloneInstalled: false,
    gdriveConfigured: false,
    gdriveRemoteName: null as string | null,
    ghInstalled: false,
    ghAuthenticated: false,
    ghUsername: null as string | null,
    icloudPath: null as string | null,
  };

  if (backend === 'drive') {
    // Check rclone is installed
    result.rcloneInstalled = (await findBinary('rclone')) !== null;

    // Check if a Google Drive remote exists in rclone config
    if (result.rcloneInstalled) {
      const remote = await checkGdriveRemote();
      result.gdriveConfigured = remote.configured;
      result.gdriveRemoteName = remote.remoteName;
    }
  }

  if (backend === 'github') {
    // Check gh is installed
    const ghPath = await findBinary('gh');
    result.ghInstalled = ghPath !== null;

    // Check if gh is authenticated
    if (result.ghInstalled) {
      const authResult = await safeExec('gh', ['auth', 'status']);
      // gh auth status exits 0 when authenticated, 1 when not
      result.ghAuthenticated = authResult.code === 0;

      if (result.ghAuthenticated) {
        const userResult = await safeExec('gh', ['api', 'user', '--jq', '.login']);
        if (userResult.code === 0 && userResult.stdout.trim()) {
          result.ghUsername = userResult.stdout.trim();
        }
      }
    }
  }

  if (backend === 'icloud') {
    // Auto-detect iCloud Drive path by scanning known locations
    const candidates = [
      path.join(os.homedir(), 'Library', 'Mobile Documents', 'com~apple~CloudDocs'),
      path.join(os.homedir(), 'iCloudDrive'),
      path.join(os.homedir(), 'Apple', 'CloudDocs'),
    ];
    for (const candidate of candidates) {
      try {
        const stat = fs.statSync(candidate);
        if (stat.isDirectory()) {
          // Return the YouCoded subfolder path (create if parent exists)
          result.icloudPath = path.join(candidate, 'YouCoded');
          break;
        }
      } catch { /* not found, try next */ }
    }
  }

  return result;
}

/**
 * Install rclone. Refused on a phone.
 */
export async function installRclone(): Promise<{ success: boolean; error?: string; details?: string }> {
  // Google Drive backup does not exist on a phone; refuse before anything runs.
  if (isRunningOnPhone()) return { success: false, error: "Google Drive backup isn't available on this phone." };
  if (isTestCopy()) return { success: false, error: REFUSED_INSTALL };
  const installer = await import('./prerequisite-installer');

  // Not the distro script (needs sudo, and there is no terminal for its password) or Homebrew (a stock Mac has none).
  if (process.platform !== 'win32') return installer.installRcloneUserLocal();

  // winget can be absent (Server/LTSC/policy): probe first for a clear message.
  const wingetCheck = await installer.detectWinget();
  if (!wingetCheck.installed) {
    return { success: false, error: wingetCheck.error };
  }
  const result = await safeExec(
    'winget',
    ['install', '--id', 'Rclone.Rclone', '--accept-source-agreements', '--accept-package-agreements'],
    { timeout: INSTALL_TIMEOUT },
  );
  // winget changes PATH in the registry; this process still has the old one. Looked for even after a failure:
  // "already installed" is reported as one.
  installer.refreshPath();
  if (await findBinary('rclone')) return { success: true };
  return result.code !== 0
    ? { success: false, error: "Couldn't install the Google Drive tool.", details: result.stderr || result.stdout }
    : { success: false, error: 'Installed but not found in PATH — try restarting the app' };
}

/** A Drive connection that can upload. A sign-in given up part-way leaves the section with no credentials. */
async function driveRemoteSignedIn(name: string): Promise<boolean> {
  const shown = await safeExec('rclone', ['config', 'show', name]);
  return shown.code === 0
    && /^type = drive\s*$/m.test(shown.stdout)
    && /^(?:(?:token|service_account_file|service_account_credentials)[ \t]*=[ \t]*\S|env_auth[ \t]*=[ \t]*true)/m.test(shown.stdout);
}

/**
 * Whether any signed-in rclone "drive" remote exists.
 */
export async function checkGdriveRemote(): Promise<{
  configured: boolean;
  remoteName: string | null;
}> {
  const listResult = await safeExec('rclone', ['listremotes']);
  if (listResult.code !== 0) return { configured: false, remoteName: null };

  const remotes = listResult.stdout.split('\n').map(r => r.trim().replace(/:$/, '')).filter(Boolean);
  for (const remote of remotes) {
    if (await driveRemoteSignedIn(remote)) return { configured: true, remoteName: remote };
  }
  return { configured: false, remoteName: null };
}

type GdriveAuthResult = { success: boolean; remoteName: string; error?: string; details?: string };

const SIGN_IN_UNFINISHED = "Google sign-in wasn't finished.";

let gdriveSignIn: { abort: AbortController; done: Promise<unknown> } | null = null;

/**
 * rclone's Google Drive OAuth flow (opens the browser; resolves on sign-in or timeout). A new call stops the
 * one still waiting: rclone's sign-in listens on one fixed port, so two can never run together.
 */
export async function authGdrive(existingRemote?: string): Promise<GdriveAuthResult> {
  // The name becomes a command argument: only a plain connection name is accepted.
  if (existingRemote !== undefined && !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(existingRemote)) {
    return { success: false, remoteName: existingRemote, error: 'Google sign-in failed' };
  }
  const previous = gdriveSignIn;
  previous?.abort.abort();
  const abort = new AbortController();
  // Chained so the old attempt's `config delete` is over before this one picks a name.
  // benign: the previous attempt's own caller already has its failure.
  const done = Promise.resolve(previous?.done).catch(() => {}).then(() => runGdriveSignIn(existingRemote, abort.signal));
  gdriveSignIn = { abort, done };
  return done;
}

async function runGdriveSignIn(existingRemote: string | undefined, signal: AbortSignal): Promise<GdriveAuthResult> {
  // Pick a remote name that doesn't conflict with existing ones
  const listResult = await safeExec('rclone', ['listremotes']);
  // Without the list there is no telling which names are taken: `config create` would overwrite a working
  // connection, and the failed-sign-in cleanup below would then delete it.
  if (listResult.code !== 0) {
    return { success: false, remoteName: existingRemote ?? '', error: "Couldn't read your Google Drive connections.", details: listResult.stderr };
  }
  const existingRemotes = listResult.stdout.split('\n').map(r => r.trim().replace(/:$/, '')).filter(Boolean);

  // Repairing an existing connection: sign it in again in place, or "Sign in again" would add a second account.
  // `config update` swaps the token only when sign-in finishes, so cancelling changes nothing.
  // Not `config reconnect`: without a terminal it stops at a yes/no prompt.
  if (existingRemote !== undefined) {
    const exists = existingRemotes.includes(existingRemote);
    const args = exists ? ['config', 'update', existingRemote] : ['config', 'create', existingRemote, 'drive'];
    const result = await signInExec(args, signal);
    if (result.code !== 0) {
      // A connection just created and never signed in is removed.
      if (!exists) await safeExec('rclone', ['config', 'delete', existingRemote]);
      return { success: false, remoteName: existingRemote, error: SIGN_IN_UNFINISHED, details: result.stderr };
    }
    return { success: true, remoteName: existingRemote };
  }

  let remoteName = 'gdrive';
  let counter = 2;
  while (existingRemotes.includes(remoteName)) {
    remoteName = `gdrive${counter}`;
    counter++;
  }

  // Create the rclone remote — this opens the browser for OAuth
  const result = await signInExec(['config', 'create', remoteName, 'drive'], signal);

  if (result.code !== 0) {
    // rclone writes the section BEFORE sign-in; left behind it reads as a connected account.
    await safeExec('rclone', ['config', 'delete', remoteName]);
    return { success: false, remoteName, error: SIGN_IN_UNFINISHED, details: result.stderr };
  }

  // Check the connection just made, by name: with a second account, "any Drive connection" is the first one.
  if (!(await driveRemoteSignedIn(remoteName))) {
    await safeExec('rclone', ['config', 'delete', remoteName]);
    return { success: false, remoteName, error: 'Sign-in seemed to work but the connection was not saved' };
  }

  return { success: true, remoteName };
}

/**
 * Run GitHub's interactive OAuth flow via gh CLI.
 * Opens the default browser for the user to sign in and authorize.
 */
export async function authGithub(): Promise<{
  success: boolean;
  username: string | null;
  error?: string;
  details?: string;
}> {
  // --web opens the browser for device auth
  const result = await safeExec('gh', [
    'auth', 'login',
    '--hostname', 'github.com',
    '--git-protocol', 'https',
    '--web',
  ], { timeout: AUTH_TIMEOUT });

  if (result.code !== 0) {
    return { success: false, username: null, error: "GitHub sign-in wasn't finished.", details: result.stderr };
  }

  // Get the username
  const userResult = await safeExec('gh', ['api', 'user', '--jq', '.login']);
  const username = userResult.code === 0 ? userResult.stdout.trim() || null : null;

  return { success: true, username };
}

/**
 * Create a private GitHub repo for sync via gh CLI.
 * Validates the repo name before executing.
 */
export async function createGithubRepo(repoName: string): Promise<{
  success: boolean;
  repoUrl: string | null;
  error?: string;
}> {
  // Validate repo name — only alphanumeric, dots, dashes, underscores
  if (!/^[a-zA-Z0-9._-]+$/.test(repoName) || repoName.length > 100) {
    return { success: false, repoUrl: null, error: 'Invalid repository name' };
  }

  // Get the authenticated username first
  const userResult = await safeExec('gh', ['api', 'user', '--jq', '.login']);
  if (userResult.code !== 0 || !userResult.stdout.trim()) {
    return { success: false, repoUrl: null, error: 'Not signed in to GitHub' };
  }
  const username = userResult.stdout.trim();

  // Create the repo (private, no local clone)
  const result = await safeExec('gh', [
    'repo', 'create',
    `${username}/${repoName}`,
    '--private',
    '--description', 'Personal Claude data backup (managed by YouCoded)',
  ], { timeout: REPO_TIMEOUT });

  if (result.code !== 0) {
    // Check for "already exists" error — that's OK, use it
    if (result.stderr.includes('already exists')) {
      // Adopt an existing repo only if PRIVATE: synced conversations must never go somewhere public.
      const vis = await safeExec('gh', ['api', `repos/${username}/${repoName}`, '--jq', '.private']);
      if (vis.code !== 0 || vis.stdout.trim() !== 'true') {
        return { success: false, repoUrl: null, error: `The GitHub repository "${repoName}" already exists and is not private, so YouCoded will not sync into it. Make it private on GitHub (or delete it) and try again.` };
      }
      return { success: true, repoUrl: `https://github.com/${username}/${repoName}` };
    }
    return { success: false, repoUrl: null, error: result.stderr || 'Failed to create repository' };
  }

  return { success: true, repoUrl: `https://github.com/${username}/${repoName}` };
}
