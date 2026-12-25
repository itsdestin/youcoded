/**
 * The app's one GitHub credential store and REST helper: the stored app token, else `gh auth token`, else null.
 * The token lives ONLY in per-install userData, never ~/.claude or a sync space (it would upload itself). It is
 * NEVER logged, put in an error, git config or argv, or sent to the renderer or a remote client.
 */

import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { resolveCommand } from './prerequisite-installer';
import { detectGh, type FetchLike, type ExecFn } from './github-auth';
import { canRunPrograms } from './headless/host-bridge';
import { GITHUB_SIGN_IN_EXPIRED } from '../shared/github-messages';

const execFileAsync = promisify(execFile);

/** Thrown errors carry this as `syncErrorCode` so the UI offers "Connect GitHub"; match the code, not prose. */
export const GITHUB_AUTH_ERROR_CODE = 'github-auth';

function notConnectedError(): Error {
  const e: any = new Error('Not connected to GitHub — connect your GitHub account in the Sync settings');
  e.syncErrorCode = GITHUB_AUTH_ERROR_CODE;
  return e;
}
/** Coded refusal for a PUBLIC repo (shared with sync-spaces/repo-visibility.ts). */
const REPO_PUBLIC_ERROR_CODE = 'repo-public';
export function repoPublicError(repoName: string): Error {
  const e: any = new Error(
    `Sync is paused because the GitHub repository "${repoName}" is public, so anyone could read what YouCoded syncs there. ` +
    'Make it private on GitHub (Settings, then Danger Zone), or delete it so YouCoded can create a private one, then try again.',
  );
  e.syncErrorCode = REPO_PUBLIC_ERROR_CODE;
  return e;
}
function authExpiredError(): Error {
  const e: any = new Error(GITHUB_SIGN_IN_EXPIRED);
  e.syncErrorCode = GITHUB_AUTH_ERROR_CODE;
  return e;
}

/** The part of Electron's safeStorage used here. `null` forces the file fallback. */
export interface SafeStorageLike {
  // May be async: on Linux the first wallet call runs in a helper process, since Electron's freezes the app.
  isEncryptionAvailable(): boolean | Promise<boolean>;
  encryptString(plainText: string): Buffer | Promise<Buffer>;
  decryptString(encrypted: Buffer): string | Promise<string>;
  unavailableReason?(): string | undefined;
  /** The phone: refuse to save rather than fall back to an unprotected file. */
  neverPlaintext?: boolean;
}

export interface GithubClientOpts {
  /** Per-install Electron userData dir (see the file header). */
  storageDir: string;
  safeStorage?: SafeStorageLike | null;
  fetchFn?: FetchLike;
  execFn?: ExecFn;
  log?: (m: string) => void;
}

const defaultFetch: FetchLike = (url, init) => fetch(url, init as RequestInit);
const defaultExec: ExecFn = async (cmd, args, opts) => {
  const { stdout, stderr } = await execFileAsync(resolveCommand(cmd), args, { encoding: 'utf8', ...opts });
  return { stdout: String(stdout), stderr: String(stderr) };
};

interface GithubTokenInfo {
  token: string;
  /** 'app' = our stored device-flow token; 'gh' = borrowed live from `gh auth token`. */
  source: 'app' | 'gh';
}

interface GithubClientStatus {
  /** A usable token exists (stored or via gh). */
  connected: boolean;
  source: 'app' | 'gh' | null;
  /** Login handle recorded at connect time (app) — gh's own handle is merged
   *  in by combinedGithubStatus, not here (it needs a gh exec). */
  login?: string;
  /** No OS keychain was available when the token was stored; the UI says so. */
  degradedStorage: boolean;
}

export interface GithubClient {
  setToken(token: string, login?: string): Promise<{ degraded: boolean }>;
  clearToken(): void;
  /** Cached briefly: sync calls this once per git invocation. */
  getToken(): Promise<GithubTokenInfo | null>;
  status(): Promise<GithubClientStatus>;
  /** Creates or adopts a private repo; returns its https clone URL. */
  createPrivateRepo(name: string): Promise<string>;
  /** The CALLER interprets non-2xx (a 422 can mean "already exists"). Throws only for no token (unless
   *  `anonymous`), 401, or a transport failure. */
  api(method: string, apiPath: string, body?: object, opts?: { anonymous?: boolean }): Promise<{ status: number; json: any }>;
  fetchAuthedLogin(): Promise<string>;
}

/** <userData>/github-token.json; `data` is base64 (ciphertext when `encrypted`). */
interface StoredTokenFile { v: 1; encrypted: boolean; data: string; login?: string }

const TOKEN_FILE = 'github-token.json';
const TOKEN_CACHE_MS = 60_000; // sync asks per git call — don't re-read fs / re-exec gh each time

export function createGithubClient(opts: GithubClientOpts): GithubClient {
  const fetchFn = opts.fetchFn ?? defaultFetch;
  const execFn = opts.execFn ?? defaultExec;
  const log = opts.log ?? (() => {});
  const file = path.join(opts.storageDir, TOKEN_FILE);

  let cache: { value: GithubTokenInfo | null; at: number } | null = null;
  // Bumped on connect/disconnect, so an older lookup cannot write a stale answer into the cache.
  let cacheGen = 0;

  function readStored(): StoredTokenFile | null {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  }

  async function storedToken(): Promise<string | null> {
    const s = readStored();
    if (!s || typeof s.data !== 'string') return null;
    try {
      if (s.encrypted) {
        // Unreadable ciphertext (keyring gone, copied file) counts as no token; never throw.
        if (!opts.safeStorage || !(await opts.safeStorage.isEncryptionAvailable())) return null;
        return await opts.safeStorage.decryptString(Buffer.from(s.data, 'base64'));
      }
      return Buffer.from(s.data, 'base64').toString('utf8');
    } catch {
      return null;
    }
  }

  async function ghToken(): Promise<string | null> {
    // An iPhone cannot start programs, so there is no `gh` login to borrow.
    if (!canRunPrograms()) return null;
    try {
      const { stdout } = await execFn('gh', ['auth', 'token'], { timeout: 10_000 });
      const t = stdout.trim();
      return t.length > 0 ? t : null;
    } catch {
      return null; // gh missing or unauthed — both mean "no token from gh"
    }
  }

  async function getToken(): Promise<GithubTokenInfo | null> {
    if (cache && Date.now() - cache.at < TOKEN_CACHE_MS) return cache.value;
    const gen = cacheGen;
    const app = await storedToken();
    const value: GithubTokenInfo | null = app
      ? { token: app, source: 'app' }
      : await ghToken().then((t) => (t ? { token: t, source: 'gh' as const } : null));
    if (gen === cacheGen) cache = { value, at: Date.now() };
    return value;
  }

  async function setToken(token: string, login?: string): Promise<{ degraded: boolean }> {
    const canEncrypt = !!opts.safeStorage && await opts.safeStorage.isEncryptionAvailable();
    if (!canEncrypt && opts.safeStorage?.neverPlaintext) throw new Error(opts.safeStorage.unavailableReason?.());
    const payload: StoredTokenFile = canEncrypt
      ? { v: 1, encrypted: true, data: (await opts.safeStorage!.encryptString(token)).toString('base64'), login }
      : { v: 1, encrypted: false, data: Buffer.from(token, 'utf8').toString('base64'), login };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // Atomic, and 0600 from the first byte. The pid keeps two processes off one .tmp.
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
    fs.renameSync(tmp, file);
    cache = null;
    cacheGen++;
    if (!canEncrypt) {
      log('github-client: OS keychain encryption unavailable — GitHub token stored as a 0600 file without encryption');
    }
    return { degraded: !canEncrypt };
  }

  function clearToken(): void {
    try { fs.rmSync(file, { force: true }); } catch { /* nothing to clear */ }
    cache = null;
    cacheGen++;
  }

  async function status(): Promise<GithubClientStatus> {
    const stored = readStored();
    const info = await getToken();
    return {
      connected: !!info,
      source: info?.source ?? null,
      // gh's login is merged in by combinedGithubStatus.
      login: info?.source === 'app' ? stored?.login : undefined,
      degradedStorage: !!stored && !stored.encrypted,
    };
  }

  async function rest(token: string | null, method: string, apiPath: string, body?: object): Promise<{ status: number; json: any }> {
    let res: Awaited<ReturnType<FetchLike>>;
    try {
      res = await fetchFn(`https://api.github.com${apiPath}`, {
        method,
        headers: {
          ...(token ? { Authorization: `token ${token}` } : {}),
          Accept: 'application/vnd.github+json',
          'User-Agent': 'YouCoded',
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch (err: any) {
      // Never report offline/DNS/timeout as an auth failure.
      throw new Error(`Could not reach GitHub (${String(err?.message ?? err)}) — check your internet connection`);
    }
    const json = await res.json().catch(() => null);
    return { status: res.status, json };
  }

  async function api(method: string, apiPath: string, body?: object, apiOpts?: { anonymous?: boolean }): Promise<{ status: number; json: any }> {
    const info = await getToken();
    if (!info && !apiOpts?.anonymous) throw notConnectedError();
    const out = await rest(info?.token ?? null, method, apiPath, body);
    if (out.status === 401 && info) throw authExpiredError();
    return out;
  }

  async function fetchAuthedLogin(): Promise<string> {
    const user = await api('GET', '/user');
    const login = user.json?.login ? String(user.json.login) : null;
    if (!login) throw new Error(`GitHub could not identify this account (HTTP ${user.status})`);
    return login;
  }

  async function createPrivateRepo(name: string): Promise<string> {
    const info = await getToken();
    if (!info) throw notConnectedError();
    const { token } = info;

    const created = await rest(token, 'POST', '/user/repos', { name, private: true });
    if (created.status === 201 && created.json?.clone_url) return String(created.json.clone_url);
    if (created.status === 401) throw authExpiredError();

    // 422 is usually "name already exists", which is success (a second device re-provisions). Confirm by lookup.
    if (created.status === 422) {
      const user = await rest(token, 'GET', '/user');
      if (user.status === 401) throw authExpiredError();
      const login = user.json?.login ? String(user.json.login) : null;
      if (login) {
        const existing = await rest(token, 'GET', `/repos/${login}/${encodeURIComponent(name)}`);
        if (existing.status === 200 && existing.json?.clone_url) {
          // Adopt only a PRIVATE repo; a missing field is "not proven private".
          if (existing.json.private !== true) throw repoPublicError(name);
          return String(existing.json.clone_url);
        }
      }
    }

    const detail = created.json?.message ? `: ${String(created.json.message)}` : '';
    throw new Error(`GitHub could not create repository "${name}" (HTTP ${created.status})${detail}`);
  }

  return { setToken, clearToken, getToken, status, createPrivateRepo, api, fetchAuthedLogin };
}

/** Login for a freshly minted token, without gh. Throws only Error('network'). */
export async function fetchGithubLogin(token: string, fetchFn: FetchLike = defaultFetch): Promise<string | undefined> {
  let res: Awaited<ReturnType<FetchLike>>;
  try {
    res = await fetchFn('https://api.github.com/user', {
      method: 'GET',
      headers: { Authorization: `token ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'YouCoded' },
    });
  } catch {
    throw new Error('network');
  }
  const json = await res.json().catch(() => null);
  return json?.login ? String(json.login) : undefined;
}

/** The github:status payload. */
export interface CombinedGithubStatus {
  /** Whether the gh CLI is installed. */
  installed: boolean;
  /** Any usable credential: stored app token OR gh login. */
  authed: boolean;
  login?: string;
  source: 'app' | 'gh' | null;
  degradedStorage: boolean;
}

/** Keep {installed, authed, login}; only add fields, for older remote clients. */
export async function combinedGithubStatus(
  detectGhFn: typeof detectGh = detectGh,
  client: GithubClient | null = getGithubClient(),
): Promise<CombinedGithubStatus> {
  const gh = await detectGhFn();
  let cs: GithubClientStatus = { connected: false, source: null, degradedStorage: false };
  if (client) {
    try { cs = await client.status(); } catch { /* status read is best-effort */ }
  }
  return {
    installed: gh.installed,
    authed: gh.authed || cs.connected,
    login: cs.login ?? gh.login,
    source: cs.source ?? (gh.authed ? 'gh' : null),
    degradedStorage: cs.degradedStorage,
  };
}

let singleton: GithubClient | null = null;

/** Register BEFORE startSyncSpaces: provisioning reads it. */
export function setGithubClient(c: GithubClient | null): void {
  singleton = c;
}

export function getGithubClient(): GithubClient | null {
  return singleton;
}
