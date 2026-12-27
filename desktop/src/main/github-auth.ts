/**
 * GitHub device-flow authentication (main process): show a one-time code, poll for approval, then hand the
 * token to `gh auth login --with-token`, so `gh` stays the credential store sync relies on.
 * All I/O is injected with real defaults so tests never hit the network.
 *
 * The access token is NEVER logged, put in an Error message or sent over the remote WebSocket.
 */

import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
import { resolveCommand, detectWinget } from './prerequisite-installer';
import { isTestCopy, REFUSED_INSTALL } from './test-copy';

const execFileAsync = promisify(execFile);

/** The `gh` CLI's own public OAuth client id: the token is a normal `gh` login, with no second OAuth app. */
export const CLIENT_ID = '178c6fc778ccc68e1d6a';

/** gh's own default scope set. Space-separated per the device-flow spec. */
export const SCOPES = 'repo read:org gist workflow';

const DEVICE_CODE_URL = 'https://github.com/login/device/code';
const TOKEN_URL = 'https://github.com/login/oauth/access_token';
const GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code';

/** Runs a command, resolving `{stdout, stderr}` on exit 0 and THROWING otherwise. */
export type ExecFn = (
  cmd: string,
  args: string[],
  opts?: { timeout?: number },
) => Promise<{ stdout: string; stderr: string }>;

/** Minimal subset of `fetch` we depend on — real `fetch` satisfies it structurally. */
export type FetchLike = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<{ ok: boolean; status: number; json(): Promise<any> }>;

/** Minimal subset of a spawned child process — real `ChildProcess` satisfies it. */
export interface SpawnedProcess {
  stdin: { write(chunk: string): unknown; end(): void; on?(event: 'error', cb: (err: Error) => void): unknown } | null;
  on(event: 'close', cb: (code: number | null) => void): void;
  on(event: 'error', cb: (err: Error) => void): void;
  on(event: string, cb: (arg: any) => void): void;
}

export type SpawnFn = (cmd: string, args: string[]) => SpawnedProcess;

type SleepFn = (ms: number) => Promise<void>;

/** Throws on non-zero exit, which is how `detectGh` reads `gh auth status`. */
const defaultExec: ExecFn = async (cmd, args, opts) => {
  const { stdout, stderr } = await execFileAsync(resolveCommand(cmd), args, {
    encoding: 'utf8',
    ...opts,
  });
  return { stdout: String(stdout), stderr: String(stderr) };
};

const defaultFetch: FetchLike = (url, init) => fetch(url, init as RequestInit);

const defaultSpawn: SpawnFn = (cmd, args) =>
  spawn(cmd, args) as unknown as SpawnedProcess;

const defaultSleep: SleepFn = (ms) => new Promise((r) => setTimeout(r, ms));

export interface GhStatus {
  installed: boolean;
  authed: boolean;
  login?: string;
}

/** NEVER throws: every branch resolves to a status. The login handle is best-effort. */
export async function detectGh(execFn: ExecFn = defaultExec): Promise<GhStatus> {
  try {
    await execFn('gh', ['--version']);
  } catch {
    return { installed: false, authed: false };
  }

  let authed = false;
  try {
    await execFn('gh', ['auth', 'status']);
    authed = true;
  } catch {
    authed = false;
  }
  if (!authed) return { installed: true, authed: false };

  // A failure here must not downgrade authed:true.
  let login: string | undefined;
  try {
    const { stdout } = await execFn('gh', ['api', 'user', '-q', '.login']);
    const trimmed = stdout.trim();
    if (trimmed) login = trimmed;
  } catch {
    /* leave login undefined */
  }
  return { installed: true, authed: true, login };
}

export interface DeviceFlow {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  /** Absolute ms epoch when the code expires (now + expires_in*1000). */
  expiresAt: number;
  /** Server-suggested seconds between polls. */
  interval: number;
}

/** Throws `Error('network')` when GitHub can't be reached, `Error('refused')` when it answered without a code. */
export async function startDeviceFlow(
  fetchFn: FetchLike = defaultFetch,
): Promise<DeviceFlow> {
  let res: Awaited<ReturnType<FetchLike>>;
  try {
    res = await fetchFn(DEVICE_CODE_URL, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ client_id: CLIENT_ID, scope: SCOPES }).toString(),
    });
  } catch {
    throw new Error('network');
  }

  let data: any;
  try {
    data = await res.json();
  } catch {
    throw new Error('refused');
  }
  if (!data || !data.device_code) throw new Error('refused');

  return {
    deviceCode: data.device_code,
    userCode: data.user_code,
    verificationUri: data.verification_uri,
    expiresAt: Date.now() + Number(data.expires_in) * 1000,
    interval: Number(data.interval),
  };
}

export interface PollOptions {
  intervalMs: number;
  expiresAt: number;
  fetchFn?: FetchLike;
  sleepFn?: SleepFn;
  signal?: AbortSignal;
}

/** Failed polls in a row before giving up (about half a minute): one dropped request must not throw
 *  away the code the person is typing. */
const MAX_FAILED_POLLS = 6;

/** Poll until the user approves. Rejects with Error 'expired', 'denied', 'network', 'refused', 'cancelled'
 *  or 'github-error:<code>'. */
export async function pollForToken(
  deviceCode: string,
  opts: PollOptions,
): Promise<{ token: string }> {
  const fetchFn = opts.fetchFn ?? defaultFetch;
  const sleepFn = opts.sleepFn ?? defaultSleep;
  let interval = opts.intervalMs;
  let failed = 0;

  for (;;) {
    if (opts.signal?.aborted) throw new Error('cancelled');
    if (Date.now() >= opts.expiresAt) throw new Error('expired');

    // Wait BEFORE polling (GitHub answers early polls with slow_down), racing the abort signal so Cancel is instant.
    await new Promise<void>((resolve, reject) => {
      const sig = opts.signal;
      const onAbort = () => resolve();
      if (sig) sig.addEventListener('abort', onAbort, { once: true });
      sleepFn(interval).then(resolve, reject).finally(() => sig?.removeEventListener('abort', onAbort));
    });

    if (opts.signal?.aborted) throw new Error('cancelled');

    let data: any;
    let answered = false;
    try {
      const res = await fetchFn(TOKEN_URL, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          client_id: CLIENT_ID,
          device_code: deviceCode,
          grant_type: GRANT_TYPE,
        }).toString(),
        signal: opts.signal,
      });
      answered = true;
      data = await res.json();
    } catch {
      // An abort mid-request makes fetch throw: that is a cancel, not a network failure.
      if (opts.signal?.aborted) throw new Error('cancelled');
      data = undefined;
    }
    // No answer, an error page, or JSON that says neither: ask again.
    if (!data?.access_token && typeof data?.error !== 'string') {
      // The connection is to blame only when nothing answered.
      if (++failed >= MAX_FAILED_POLLS) throw new Error(answered ? 'refused' : 'network');
      continue;
    }
    failed = 0;

    if (data.access_token) return { token: data.access_token };

    switch (data.error) {
      case 'authorization_pending':
        continue;
      case 'slow_down':
        // Back off by 5s AND respect any larger interval the server returns.
        interval += 5000;
        if (typeof data.interval === 'number') {
          interval = Math.max(interval, data.interval * 1000);
        }
        continue;
      case 'expired_token':
        throw new Error('expired');
      case 'access_denied':
        throw new Error('denied');
      default:
        throw new Error(`github-error:${String(data.error).replace(/[^\w-]/g, '').slice(0, 40)}`);
    }
  }
}

/** Feeds the token to `gh auth login --with-token`. stdin MUST be closed or gh waits for EOF forever.
 *  Never add the token to an error string. */
export function completeLogin(
  token: string,
  spawnFn: SpawnFn = defaultSpawn,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let child: SpawnedProcess;
    try {
      child = spawnFn(resolveCommand('gh'), ['auth', 'login', '--with-token']);
    } catch {
      reject(new Error('Failed to start gh auth login'));
      return;
    }

    child.on('error', () => reject(new Error('gh auth login failed to start')));
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`gh auth login exited with code ${code ?? 'unknown'}`));
    });

    // If gh exits early, stdin emits an async EPIPE the try/catch cannot see; unhandled it crashes the app.
    child.stdin?.on?.('error', () => reject(new Error('Failed to send credential to gh')));
    try {
      child.stdin?.write(token + '\n');
      child.stdin?.end();
    } catch {
      reject(new Error('Failed to send credential to gh'));
    }
  });
}

export interface InstallGhResult {
  ok: boolean;
  /** Windows: gh installed but PATH hasn't propagated — user must restart. */
  restartRequired?: boolean;
  error?: string;
  /** Non-Windows: the copy-paste command the user should run themselves. */
  manual?: string;
}

/**
 * Windows: winget (which can be absent); if gh is still not found, only a restart picks up the new PATH.
 * macOS/Linux: a user-local install, with a manual command only when that fails.
 */
export async function installGh(
  execFn: ExecFn = defaultExec,
  detectWingetFn: () => Promise<{ installed: boolean; error?: string }> = detectWinget,
  platform: NodeJS.Platform = process.platform,
  // The real default downloads a release archive: tests must substitute it.
  installUserLocalFn: () => Promise<{ success: boolean; error?: string }> = async () => {
    const { installGhUserLocal } = await import('./prerequisite-installer');
    return installGhUserLocal();
  },
): Promise<InstallGhResult> {
  if (isTestCopy()) return { ok: false, error: REFUSED_INSTALL };
  if (platform === 'win32') {
    const winget = await detectWingetFn();
    if (!winget.installed) {
      return { ok: false, error: winget.error };
    }
    try {
      await execFn(
        'winget',
        [
          'install',
          '--id',
          'GitHub.cli',
          '-e',
          '--silent',
          '--accept-package-agreements',
          '--accept-source-agreements',
        ],
        { timeout: 300000 },
      );
    } catch (err) {
      return { ok: false, error: `winget failed to install GitHub CLI: ${String(err)}` };
    }

    const check = await detectGh(execFn);
    if (!check.installed) {
      return {
        ok: false,
        restartRequired: true,
        error:
          "GitHub CLI was installed but its location has not been added to this app's PATH yet. " +
          'Quit and reopen YouCoded, then try again.',
      };
    }
    return { ok: true };
  }

  // No sudo or Homebrew: a stock macOS has neither `gh` nor `brew`.
  if (platform === 'darwin' || platform === 'linux') {
    const result = await installUserLocalFn();
    if (result.success) return { ok: true };
    return {
      ok: false,
      error: result.error,
      manual: platform === 'darwin' ? 'brew install gh' : 'See https://github.com/cli/cli#installation',
    };
  }
  return { ok: false, manual: 'See https://github.com/cli/cli#installation' };
}
