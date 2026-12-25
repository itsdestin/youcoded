/**
 * Sign in with ChatGPT (main process): sign-in state, the browser round, the encrypted token pair and its
 * renewal, usage and model caches, and the credential-bearing `fetch`. Pure parts: chatgpt-oauth.ts.
 *
 * On disk, all in userData (never ~/.youcoded, which syncs and could not be decrypted elsewhere):
 * tokens in native-secrets.json, account row in chatgpt-account.json (written only by `mutate()`).
 *
 * TOKEN HYGIENE: a token is never logged, put in an Error, or written anywhere but the store.
 */

import { callbackPage } from './callback-page';
import { currentChatGptRequest } from './chatgpt-request-diagnostics';
import * as fs from 'fs';
import { listenLoopback } from './loopback-listener';
import * as path from 'path';
import { randomBytes as nodeRandomBytes, randomUUID } from 'crypto';
import { SECRET_STORAGE_UNAVAILABLE_MESSAGE } from './secret-storage-errors';
import type { CatalogModel } from '../../shared/provider-types';
import type { ChatGptAccountStatus, ChatGptUsage, ChatGptUsageWindow } from '../../shared/chatgpt-types';
import type { ChatGptUsageExtras } from '../../shared/usage-types';
import { mutateFileUnderLock } from '../artifacts/cas-write';
import type { SecretsStore } from './secrets-store';
import {
  CHATGPT_OFFICIAL_MODELS_URL,
  CHATGPT_OFFICIAL_REVOKE_URL,
  CHATGPT_OFFICIAL_TOKEN_URL,
  CHATGPT_PLAN_USAGE_SCOPE,
  CHATGPT_SIGN_IN_AGAIN_MESSAGE,
  CHATGPT_SIGN_IN_REQUIRED_MESSAGE,
  CHATGPT_TOKEN_URL,
  CHATGPT_USAGE_URL,
  FIVE_HOUR_MINUTES,
  SEVEN_DAY_MINUTES,
  accountFromTokens,
  blockedError,
  buildAuthorizeUrl,
  buildOfficialAuthorizeUrl,
  chatGptModelsUrl,
  classifyErrorBody,
  exchangeBody,
  expiredError,
  generatePkce,
  generateState,
  limitError,
  officialAccountFromIdToken,
  officialExchangeBody,
  officialRefreshBody,
  officialRevokeBody,
  parseModelsManifest,
  parseUsageBody,
  parseUsageHeaders,
  refreshBody,
  toChatGptUsage,
  tokenExpiresAt,
  type ChatGptRoute,
  type ClassifiedError,
  type ParsedUsage,
  type RandomBytesFn,
} from './chatgpt-oauth';

// ---------------------------------------------------------------------------
// Constants and the sentences the user can see
// ---------------------------------------------------------------------------

export const CHATGPT_ACCOUNT_FILE = 'chatgpt-account.json';
/** Official route: host id, client id and callback port. Apart from the account file so it survives sign-out
 *  and a new sign-in does not add another "YouCoded" entry at OpenAI. No secret. */
export const CHATGPT_REGISTRATION_FILE = 'chatgpt-registration.json';
/** Fixed by the redirect URI registered for the Codex client id; the official route picks a free port. */
const CHATGPT_CALLBACK_PORT = 1455;
const CHATGPT_CALLBACK_HOST = '127.0.0.1';
const CHATGPT_CALLBACK_PATH = '/auth/callback';

/** The card's default (it has Cancel); the wizard passes 5 minutes. */
export const DEFAULT_SIGN_IN_TIMEOUT_MS = 10 * 60 * 1000;
/** How long the timed-out listener keeps answering its fixed page. */
export const LINGER_MS = 60 * 1000;
/** Renew the access token when fewer than this remain. */
const REFRESH_MARGIN_MS = 5 * 60 * 1000;
/** Usage poll interval … */
export const USAGE_POLL_MS = 5 * 60 * 1000;
/** … and at most once a minute when replies keep arriving. */
export const USAGE_DEBOUNCE_MS = 60 * 1000;
/** The model list is refreshed at most hourly … */
const MODELS_MAX_AGE_MS = 60 * 60 * 1000;
/** … and a FAILED refresh is not retried for five minutes (dead network). */
export const MODELS_RETRY_MS = 5 * 60 * 1000;
/** Bump when a saved model row gains a field the app relies on: older lists count as stale at once. */
export const MODELS_FORMAT = 2;
/** Caps the code exchange and refresh, so a stalled connection cannot hang the card or a turn. */
const TOKEN_REQUEST_TIMEOUT_MS = 30 * 1000;
/** Mirrors SecretsStore.mutate: five attempts of up to ~3 s each. */
const LOCK_MAX_RETRIES = 5;

export const CHATGPT_PORT_IN_USE_MESSAGE =
  'Port 1455 is already in use on this computer, so YouCoded cannot receive the sign-in. ' +
  'Close the other program using it (often the Codex CLI) and try again.';
export const CHATGPT_KEYCHAIN_UNAVAILABLE_MESSAGE = SECRET_STORAGE_UNAVAILABLE_MESSAGE;
export const CHATGPT_LOCK_HELD_MESSAGE =
  "Could not update the ChatGPT sign-in — another YouCoded process is holding the account file's lock. Try again in a moment.";

/** Fixed text: the callback's query string is attacker-influenced, so nothing from it is echoed. */
export const CALLBACK_PAGE_DONE = 'You can close this tab and return to YouCoded.';
export const CALLBACK_PAGE_FAILED = 'Sign-in did not complete. You can close this tab and try again in YouCoded.';
export const CALLBACK_PAGE_TIMED_OUT = 'This sign-in timed out — go back to YouCoded and try again.';

// ---------------------------------------------------------------------------
// Shapes
// ---------------------------------------------------------------------------

/** chatgpt-account.json. `usage` and `models` are caches for instant and offline drawing. */
export interface ChatGptAccountFile {
  v: 1;
  secretRef: string;
  accountId: string;
  email: string;
  plan: string;
  blocked?: { reason: string; at: string };
  usage?: ChatGptUsage & { at: string };
  /** Extra credits and per-model limits from the last usage poll (usage view). */
  usageExtras?: ChatGptUsageExtras;
  models?: { rows: CatalogModel[]; at: string; format?: number };
  // Durable identity for OpenAI continuation state, new on every sign-in (`generation` restarts per
  // process). Optional: older rows lack it.
  credentialEpoch?: string;
  /** Route these tokens belong to; absent = 'codex'. A row on the other route is never sent anywhere. */
  route?: ChatGptRoute;
  /** Official route: the client id OpenAI issued this sign-in. Refresh and
   *  revocation must name it. */
  clientId?: string;
}

interface RegistrationFile { hostId: string; clientId?: string; port?: number }

/** What the secrets store holds under `secretRef`, as JSON. */
interface TokenBlob {
  access_token: string;
  refresh_token: string;
  id_token?: string;
  /** ms epoch. */
  expires_at: number;
}

export type SignInOutcome = 'signed-in' | 'cancelled' | 'timed-out' | { error: string };

/** The slice of `http.IncomingMessage` / `http.ServerResponse` the callback
 *  handler touches, so a test may hand in a fake server as well as a real one. */
export interface CallbackRequest { method?: string; url?: string }
export interface CallbackResponse {
  writeHead(status: number, headers: Record<string, string>): unknown;
  end(body?: string): unknown;
}
type CallbackHandler = (req: CallbackRequest, res: CallbackResponse) => void;

/** The slice of `http.Server` this module drives. */
export interface CallbackServerLike {
  close(cb?: (err?: Error) => void): unknown;
  closeAllConnections(): void;
  address(): { port: number } | string | null;
}

/** Binds a listener; rejects with the bind error. Injected so tests can use an ephemeral port. */
export type ListenFn = (port: number, host: string, handler: CallbackHandler) => Promise<CallbackServerLike>;

export interface TimerHandle { unref?: () => unknown }
export interface TimerFns {
  setTimeout(fn: () => void, ms: number): TimerHandle;
  clearTimeout(t: TimerHandle): void;
  setInterval(fn: () => void, ms: number): TimerHandle;
  clearInterval(t: TimerHandle): void;
}

export type LogFn = (level: 'info' | 'warn' | 'error', message: string, meta?: Record<string, unknown>) => void;

export interface ChatGptAuthDeps {
  userDataDir: string;
  secrets: SecretsStore;
  /** Sent as `client_version` on the models manifest. */
  appVersion: string;
  /** `shell.openExternal` in production. */
  openExternal: (url: string) => Promise<void>;
  /** Called once a sign-in finishes successfully. WHY: the phone uses it to bring YouCoded back in front of the browser. */
  onSignedIn?: () => void;
  /** False under the kill switch (YOUCODED_CHATGPT=0): no polling. A poll refreshes the token, and a rejected
   *  refresh would DELETE the saved sign-in; the switch must never sign out. Defaults to on. */
  pollUsage?: boolean;
  /** Which way to reach the plan. Defaults to 'codex'; 'official' is the
   *  built-in-but-off replacement (YOUCODED_CHATGPT_ROUTE=official). */
  route?: ChatGptRoute;
  fetch?: typeof fetch;
  listen?: ListenFn;
  isEncryptionAvailable?: () => boolean | Promise<boolean>;
  now?: () => number;
  timers?: TimerFns;
  randomBytes?: RandomBytesFn;
  log?: LogFn;
}

// ---------------------------------------------------------------------------
// Default (real) adapters
// ---------------------------------------------------------------------------

// listenLoopback also opens IPv6 loopback and reopens after iOS suspends the app.
const defaultListen = (port: number, _host: string, handler: CallbackHandler, log: LogFn): Promise<CallbackServerLike> =>
  listenLoopback(port, (req, res) => handler(req, res), (message, reason) => log('error', message, { reason }));

const defaultTimers: TimerFns = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (t) => clearTimeout(t as NodeJS.Timeout),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (t) => clearInterval(t as NodeJS.Timeout),
};

const defaultLog: LogFn = (level, message, meta) => {
  const line = `[chatgpt-auth] ${message}`;
  if (level === 'error') console.error(line, meta ?? '');
  else if (level === 'warn') console.warn(line, meta ?? '');
  else console.log(line, meta ?? '');
};

// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

/** The brand page (callback-page.ts) for each of the three fixed texts above. */
function htmlPage(text: string): string {
  if (text === CALLBACK_PAGE_DONE) return callbackPage('done', "You're signed in to ChatGPT", text);
  if (text === CALLBACK_PAGE_TIMED_OUT) return callbackPage('failed', 'Sign-in timed out', text);
  return callbackPage('failed', "Sign-in didn't finish", text);
}

/** Every response closes its connection, or a keep-alive socket holds port 1455 into the next sign-in. */
function reply(res: CallbackResponse, status: number, text: string): void {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'close',
  });
  res.end(htmlPage(text));
}

function errorCode(e: unknown): string | undefined {
  return e && typeof e === 'object' && typeof (e as { code?: unknown }).code === 'string'
    ? (e as { code: string }).code
    : undefined;
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

const NO_REASON_BLOCK = "OpenAI refused this account's requests (HTTP 403).";

/** The account file, or null. One that cannot name its secret reads as absent. */
function parseAccountFile(raw: string | null): ChatGptAccountFile | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return null;
    if (typeof parsed.secretRef !== 'string' || !parsed.secretRef) return null;
    if (typeof parsed.accountId !== 'string' || !parsed.accountId) return null;
    const account = parsed as unknown as ChatGptAccountFile;
    // Older builds saved this stand-in for a 403 that gave no reason (a firewall page); it was never a block.
    if (account.blocked?.reason === NO_REASON_BLOCK) delete account.blocked;
    return account;
  } catch {
    return null;
  }
}

function parseTokenBlob(raw: string | null): TokenBlob | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    // A partial blob: report saved-data failure, do not send an empty refresh token and call it expired.
    if (!isRecord(parsed) || typeof parsed.access_token !== 'string' || !parsed.access_token
      || typeof parsed.refresh_token !== 'string' || !parsed.refresh_token
      || typeof parsed.expires_at !== 'number' || !Number.isFinite(parsed.expires_at)) return null;
    return {
      access_token: parsed.access_token,
      refresh_token: typeof parsed.refresh_token === 'string' ? parsed.refresh_token : '',
      ...(typeof parsed.id_token === 'string' ? { id_token: parsed.id_token } : {}),
      expires_at: typeof parsed.expires_at === 'number' && Number.isFinite(parsed.expires_at) ? parsed.expires_at : 0,
    };
  } catch {
    return null;
  }
}

/** Same rule as renderer/state/usage-snapshot.ts `pruneExpiredUsage`, so the two cannot disagree. */
function windowIsLive(w: ChatGptUsageWindow | undefined, now: number): w is ChatGptUsageWindow {
  if (!w || w.utilization == null) return false;
  const t = w.resets_at ? Date.parse(w.resets_at) : NaN;
  return !(Number.isFinite(t) && t <= now);
}

/** The cache as the shape `classifyErrorBody` names windows from. */
function parsedFromCache(usage: ChatGptUsage | undefined): ParsedUsage | null {
  if (!usage) return null;
  const windows: ParsedUsage['windows'] = [];
  if (usage.five_hour) windows.push({ minutes: FIVE_HOUR_MINUTES, usedPercent: usage.five_hour.utilization, resetsAt: usage.five_hour.resets_at });
  if (usage.seven_day) windows.push({ minutes: SEVEN_DAY_MINUTES, usedPercent: usage.seven_day.utilization, resetsAt: usage.seven_day.resets_at });
  for (const w of usage.other ?? []) windows.push({ minutes: w.minutes, usedPercent: w.utilization, resetsAt: w.resets_at });
  return windows.length ? { windows } : null;
}

/** Which window a limit classification is about, in minutes — the matched
 *  snapshot window when there was one, else read back out of the label. */
function limitWindowMinutes(c: Extract<ClassifiedError, { kind: 'limit' }>): number | null {
  if (c.windowMinutes !== undefined) return c.windowMinutes;
  if (c.windowLabel === '5-hour') return FIVE_HOUR_MINUTES;
  if (c.windowLabel === 'weekly') return SEVEN_DAY_MINUTES;
  const days = /^(\d+)-day$/.exec(c.windowLabel);
  return days ? Number(days[1]) * 1440 : null;
}

// ---------------------------------------------------------------------------
// The in-flight sign-in round
// ---------------------------------------------------------------------------

interface SignInRound {
  state: string;
  verifier: string;
  /** Official route: answers this round's id token (replay guard). */
  nonce?: string;
  /** Official route: the exact redirect URI the authorize URL named — the
   *  exchange must repeat it, port and all. */
  redirectUri?: string;
  /** Official route: the client id the callback brought back. */
  clientId?: string;
  url: string;
  server: CallbackServerLike;
  timer: TimerHandle | null;
  /** The generation this round belongs to; the callback's write no-ops when
   *  `generation` has moved past it (cancel or sign-out during the exchange). */
  generation: number;
  /** Code exchange on the wire: status stays `waiting`, the round timer defers to it. */
  exchanging: boolean;
  /** Set by the round timer; the server then only serves the timed-out page. */
  timedOut: boolean;
  waiters: Array<(o: SignInOutcome) => void>;
}

// ---------------------------------------------------------------------------
// ChatGptAuth
// ---------------------------------------------------------------------------

export class ChatGptAuth {
  private readonly file: string;
  private readonly secrets: SecretsStore;
  private readonly appVersion: string;
  private readonly openExternal: (url: string) => Promise<void>;
  private readonly onSignedIn?: () => void;
  private readonly realFetch: typeof fetch;
  private readonly listen: ListenFn;
  private readonly isEncryptionAvailable?: () => boolean | Promise<boolean>;
  private readonly now: () => number;
  private readonly timers: TimerFns;
  private readonly randomBytes: RandomBytesFn;
  private readonly log: LogFn;

  /** Mirror of the account file, kept equal to disk by `mutate()`. */
  private account: ChatGptAccountFile | null;
  /** Bumped by a new round, cancel and sign-out; async write-backs no-op when it moved. */
  private generation = 0;
  private round: SignInRound | null = null;
  /** A signIn() before its bind: a second call joins it instead of hitting "port in use". */
  private starting: Promise<boolean> | null = null;
  /** The code exchange on the wire, so dispose() can wait for it. */
  private exchangeInFlight: Promise<void> | null = null;
  /** The timed-out round's server while it answers its fixed page, and the
   *  timer that finally closes it. A fresh signIn() closes it before binding. */
  private lingering: { server: CallbackServerLike; timer: TimerHandle } | null = null;
  private lastOutcome: SignInOutcome | null = null;
  /** Single in-flight refresh, shared by concurrent steps. */
  private refreshing: Promise<TokenBlob> | null = null;
  private refreshingOwner: ReturnType<ChatGptAuth['credentialOwner']> | null = null;
  /** Serialises `mutate()` calls in this process. */
  private writeChain: Promise<unknown> = Promise.resolve();
  // An async keychain set must finish before sign-out deletes its ref.
  private credentialChain: Promise<unknown> = Promise.resolve();
  private clearing = 0;
  /** OpenAI refused renewal and the account was cleared: the card says "expired". In memory only. */
  private expiredByRefusal = false;

  private credentialsMutation<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.credentialChain.then(fn);
    this.credentialChain = p.catch(() => undefined);
    return p;
  }

  private credentialOwner() {
    return { generation: this.generation, secretRef: this.account?.secretRef };
  }

  private assertCredentialOwner(owner: { generation: number; secretRef?: string }): void {
    if (this.disposed || this.clearing || !owner.secretRef || owner.generation !== this.generation
      || owner.secretRef !== this.account?.secretRef) throw new Error(CHATGPT_SIGN_IN_REQUIRED_MESSAGE);
  }
  private pollTimer: TimerHandle | null = null;
  private debounceTimer: TimerHandle | null = null;
  private lastUsagePollAt = Number.NEGATIVE_INFINITY;
  private modelsRefresh: Promise<void> | null = null;
  private lastModelsAttemptAt = 0;
  /** False under the kill switch and on the official route (nothing to poll). */
  private readonly pollUsage: boolean;
  readonly route: ChatGptRoute;
  private readonly registrationFile: string;
  private disposed = false;

  constructor(deps: ChatGptAuthDeps) {
    this.file = path.join(deps.userDataDir, CHATGPT_ACCOUNT_FILE);
    this.secrets = deps.secrets;
    this.appVersion = deps.appVersion;
    this.openExternal = deps.openExternal;
    this.onSignedIn = deps.onSignedIn;
    this.realFetch = deps.fetch ?? ((input, init) => fetch(input, init));
    this.listen = deps.listen ?? ((port, host, handler) => defaultListen(port, host, handler, this.log));
    this.isEncryptionAvailable = deps.isEncryptionAvailable;
    this.now = deps.now ?? (() => Date.now());
    this.timers = deps.timers ?? defaultTimers;
    this.randomBytes = deps.randomBytes ?? ((n) => nodeRandomBytes(n));
    this.log = deps.log ?? defaultLog;

    this.route = deps.route ?? 'codex';
    this.registrationFile = path.join(deps.userDataDir, CHATGPT_REGISTRATION_FILE);
    // The official route refuses /wham/usage (401), so it is not polled.
    this.pollUsage = (deps.pollUsage ?? true) && this.route === 'codex';

    this.account = this.readAccountSync();
    // Poll at once when already signed in, so the bars are current at launch.
    if (this.pollUsage && this.isSignedIn()) {
      this.startPoll();
      this.schedulePollSoon();
    }
  }

  // ----- reads --------------------------------------------------------------

  /** Sync and cheap: the card polls it every second. Never decrypts. */
  status(): ChatGptAccountStatus {
    // Phase flag first, so the card does not flash "Not signed in" mid-exchange.
    if (this.round && !this.round.timedOut) return { state: 'waiting' };
    const a = this.account;
    if (!a || !this.secrets.has(a.secretRef)) return { state: 'signed-out', ...(this.expiredByRefusal ? { expired: true } : {}), ...this.signInFailure() };
    if (!this.onThisRoute(a)) return { state: 'signed-out', reauth: true, ...this.signInFailure() };
    if (a.blocked) return { state: 'blocked', email: a.email, reason: a.blocked.reason };
    return { state: 'signed-in', email: a.email, plan: a.plan, usage: this.usageForStatus(), route: this.route };
  }

  /** How the last browser round failed. Settings and the chat card poll status, not waitForSignIn. */
  private signInFailure(): { signInFailed?: string } {
    const o = this.lastOutcome;
    if (o === 'timed-out') return { signInFailed: 'The sign-in timed out.' };
    return o && typeof o === 'object' ? { signInFailed: o.error } : {};
  }

  /** A row from the other route is kept but never used: it reads as "sign in again". */
  private onThisRoute(a: ChatGptAccountFile): boolean {
    return (a.route ?? 'codex') === this.route;
  }

  /** File present + secret present + this route + not blocked. No decrypt. */
  isSignedIn(): boolean {
    const a = this.account;
    return !!a && !a.blocked && this.onThisRoute(a) && this.secrets.has(a.secretRef);
  }

  /** For the registry: throws the sentence the card renders when the model
   *  cannot be used — signed out, or OpenAI's own refusal when blocked. */
  signedInAccount(): { accountId: string; email: string; plan: string; authGeneration: number; credentialEpoch: string } {
    const a = this.account;
    if (!a || !this.secrets.has(a.secretRef)) throw new Error(CHATGPT_SIGN_IN_REQUIRED_MESSAGE);
    if (!this.onThisRoute(a)) throw new Error(CHATGPT_SIGN_IN_AGAIN_MESSAGE);
    if (a.blocked) throw blockedError(a.blocked.reason);
    // 'legacy' sentinel for rows with no credentialEpoch, so identity strings stay well-formed.
    return { accountId: a.accountId, email: a.email, plan: a.plan, authGeneration: this.generation, credentialEpoch: a.credentialEpoch ?? 'legacy' };
  }

  /** The cached windows, minus any whose reset has passed, including `other` (the free plan's 30-day window).
   *  Pure over the cache; null when nothing live remains. */
  usageForStatus(): ChatGptUsage | null {
    const u = this.account?.usage;
    if (!u) return null;
    const now = this.now();
    const out: ChatGptUsage = {};
    if (windowIsLive(u.five_hour, now)) out.five_hour = u.five_hour;
    if (windowIsLive(u.seven_day, now)) out.seven_day = u.seven_day;
    const other = (u.other ?? []).filter((w) => windowIsLive(w, now));
    if (other.length) out.other = other;
    return Object.keys(out).length ? out : null;
  }

  /** Extra credits and per-model limits, minus limits that have reset. Null when ChatGPT reported neither. */
  extrasForStatus(): ChatGptUsageExtras | null {
    const x = this.account?.usageExtras;
    if (!x || !this.isSignedIn()) return null;
    const modelLimits = x.modelLimits?.filter((w) => windowIsLive(w, this.now()));
    const out: ChatGptUsageExtras = {
      ...(x.credits ? { credits: x.credits } : {}),
      ...(modelLimits?.length ? { modelLimits } : {}),
    };
    return out.credits || out.modelLimits ? out : null;
  }

  // ----- the sign-in round --------------------------------------------------

  /** Returns true once the browser is asked to open, not when sign-in finishes. Throws only for keychain
   *  unavailable or port 1455 held. */
  async signIn(opts?: { timeoutMs?: number }): Promise<boolean> {
    // Already waiting: re-open the browser for the same round.
    if (this.round && !this.round.timedOut) {
      await this.openExternal(this.round.url);
      return true;
    }
    // A round is between its first await and bind (double-tap): join it.
    if (this.starting) return this.starting;
    const p = this.startRound(opts).finally(() => { if (this.starting === p) this.starting = null; });
    this.starting = p;
    return p;
  }

  private async startRound(opts?: { timeoutMs?: number }): Promise<boolean> {
    const generation = this.generation;
    if (this.disposed) return false;
    this.lastOutcome = null; // an earlier round's failure is not this one's
    // Check the keychain BEFORE opening a browser. Ask the store: a direct Electron probe can keep Linux's
    // "unavailable at startup" after the wallet unlocks.
    if (this.isEncryptionAvailable) {
      if (!await this.isEncryptionAvailable()) throw new Error(this.secrets.unavailableMessage());
    } else {
      await this.secrets.assertAvailable();
    }

    const { verifier, challenge } = generatePkce(this.randomBytes);
    const state = generateState(this.randomBytes);

    // Close a timed-out round's server first, so EADDRINUSE only ever means another process.
    await this.closeLingering();
    // Unlocking a wallet takes time: cancel or quit meanwhile must not open a browser or listener.
    if (generation !== this.generation || this.disposed) return false;

    const round: SignInRound = {
      state, verifier, url: '', server: null as unknown as CallbackServerLike,
      timer: null, generation: 0, exchanging: false, timedOut: false, waiters: [],
    };
    const handler: CallbackHandler = (req, res) => this.onCallback(round, req, res);
    let registration: RegistrationFile | null = null;
    if (this.route === 'official') {
      // Official route: reuse the registered port if free, else register afresh.
      registration = await this.readRegistration();
      if (generation !== this.generation || this.disposed) return false;
      if (registration.port) {
        try {
          round.server = await this.listen(registration.port, CHATGPT_CALLBACK_HOST, handler);
        } catch (e) {
          if (errorCode(e) !== 'EADDRINUSE') throw e;
          registration = { hostId: registration.hostId };
        }
      }
      if (!round.server) round.server = await this.listen(0, CHATGPT_CALLBACK_HOST, handler);
      const address = round.server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      round.redirectUri = `http://${CHATGPT_CALLBACK_HOST}:${port}${CHATGPT_CALLBACK_PATH}`;
      round.nonce = generateState(this.randomBytes);
      if (registration.port !== port) registration = { hostId: registration.hostId, port };
    } else {
      try {
        round.server = await this.listen(CHATGPT_CALLBACK_PORT, CHATGPT_CALLBACK_HOST, handler);
      } catch (e) {
        if (errorCode(e) === 'EADDRINUSE') throw new Error(CHATGPT_PORT_IN_USE_MESSAGE);
        throw e;
      }
    }

    if (generation !== this.generation || this.disposed) {
      await this.closeServer(round.server);
      return false;
    }

    // Move the generation only once the bind succeeded, or a failed one discards an in-flight refresh.
    this.generation += 1;
    round.generation = this.generation;
    this.lastOutcome = null;

    // The URL, the browser, the phase flag, the timer.
    round.url = registration
      ? buildOfficialAuthorizeUrl({
          state, challenge, nonce: round.nonce!, redirectUri: round.redirectUri!,
          hostId: registration.hostId, clientId: registration.clientId,
        })
      : buildAuthorizeUrl({ state, challenge });
    this.round = round;
    const timeoutMs = opts?.timeoutMs ?? DEFAULT_SIGN_IN_TIMEOUT_MS;
    round.timer = this.unref(this.timers.setTimeout(() => this.onRoundTimeout(round), timeoutMs));
    try {
      await this.openExternal(round.url);
    } catch (e) {
      // No browser, no sign-in: tear the round down and let the caller show
      // the real reason (it is Electron's own message, not a token).
      await this.finishRound(round, { error: `Could not open the browser: ${errorMessage(e)}` });
      throw e;
    }
    return true;
  }

  /** Resolved by the callback, `cancelSignIn()`, `signOut()` or the timer.
   *  With no round in flight it answers the last round's outcome. */
  waitForSignIn(): Promise<SignInOutcome> {
    if (this.round && !this.round.timedOut) {
      return new Promise((resolve) => this.round!.waiters.push(resolve));
    }
    return Promise.resolve(this.lastOutcome ?? (this.isSignedIn() ? 'signed-in' : 'cancelled'));
  }

  async cancelSignIn(): Promise<boolean> {
    const round = this.round;
    if (!round || round.timedOut) {
      this.lastOutcome = null;
      if (this.starting) this.generation += 1;
      return true;
    }
    this.generation += 1;
    await this.finishRound(round, 'cancelled');
    return true;
  }

  /** Order matters: SECRET first, then the file. An orphaned account row can be re-deleted; an orphaned
   *  secret is unreachable. */
  async signOut(): Promise<boolean> {
    // Official route: revoke too. Read BEFORE the secret is deleted; best-effort, never blocks sign-out.
    const revoke = await this.revocationFor().catch(() => null);
    this.expiredByRefusal = false; // deliberate, not an expiry
    this.lastOutcome = null;
    const cleared = this.clearAccount();
    // Observe deletion failures even while the callback listener is closing.
    void cleared.catch(() => undefined);
    if (this.round && !this.round.timedOut) await this.finishRound(this.round, 'cancelled');
    await this.closeLingering();
    await cleared;
    if (revoke) {
      try {
        const r = await this.realFetch(CHATGPT_OFFICIAL_REVOKE_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: officialRevokeBody(revoke),
          signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
        });
        if (!r.ok) this.log('warn', 'ChatGPT did not confirm the disconnect', { status: r.status });
      } catch (e) {
        this.log('warn', 'could not reach ChatGPT to disconnect', { reason: errorMessage(e) });
      }
    }
    return true;
  }

  /** The refresh token and client id an official sign-out revokes, or null. */
  private async revocationFor(): Promise<{ refreshToken: string; clientId: string } | null> {
    const a = this.account;
    if (!a || a.route !== 'official' || !a.clientId) return null;
    const blob = parseTokenBlob(await this.secrets.get(a.secretRef));
    return blob ? { refreshToken: blob.refresh_token, clientId: a.clientId } : null;
  }

  // ----- the official route's registration ---------------------------------

  /** This install's registration; mints the stable host id on first use. */
  private async readRegistration(): Promise<RegistrationFile> {
    try {
      const parsed: unknown = JSON.parse(await fs.promises.readFile(this.registrationFile, 'utf8'));
      if (isRecord(parsed) && typeof parsed.hostId === 'string' && parsed.hostId) {
        return {
          hostId: parsed.hostId,
          ...(typeof parsed.clientId === 'string' && parsed.clientId ? { clientId: parsed.clientId } : {}),
          ...(typeof parsed.port === 'number' && Number.isInteger(parsed.port) && parsed.port > 0 ? { port: parsed.port } : {}),
        };
      }
    } catch (e) {
      if (errorCode(e) !== 'ENOENT') this.log('warn', 'registration file unreadable; registering afresh', { reason: errorMessage(e) });
    }
    const fresh = { hostId: `urn:uuid:${randomUUID()}` };
    await this.writeRegistration(fresh);
    return fresh;
  }

  private async saveRegistration(next: { clientId: string; port: number }): Promise<void> {
    const cur = await this.readRegistration();
    await this.writeRegistration({ hostId: cur.hostId, clientId: next.clientId, port: next.port });
  }

  /** Whole-file replace through a temp name, so a crash never leaves half a file. */
  private async writeRegistration(reg: RegistrationFile): Promise<void> {
    const tmp = `${this.registrationFile}.${process.pid}.tmp`;
    await fs.promises.writeFile(tmp, JSON.stringify(reg, null, 2));
    await fs.promises.rename(tmp, this.registrationFile);
  }

  /** The callback branches, in this order, and nothing else. */
  private onCallback(round: SignInRound, req: CallbackRequest, res: CallbackResponse): void {
    // Timed out: every request gets the fixed page.
    if (round.timedOut) { reply(res, 200, CALLBACK_PAGE_TIMED_OUT); return; }

    let url: URL;
    try {
      url = new URL(req.url ?? '/', `http://${CHATGPT_CALLBACK_HOST}`);
    } catch {
      reply(res, 404, CALLBACK_PAGE_FAILED);
      return;
    }
    // 1. Not GET /auth/callback → 404, no state change.
    if ((req.method ?? 'GET').toUpperCase() !== 'GET' || url.pathname !== CHATGPT_CALLBACK_PATH) {
      reply(res, 404, CALLBACK_PAGE_FAILED);
      return;
    }
    // 2. State missing or not ours: 400, no change, so a local page cannot cancel a waiting sign-in.
    if (url.searchParams.get('state') !== round.state || this.round !== round) {
      reply(res, 400, CALLBACK_PAGE_FAILED);
      return;
    }
    // 3. OpenAI reported an error: description goes to the log and waiter, never the HTML.
    const err = url.searchParams.get('error');
    if (err) {
      const description = url.searchParams.get('error_description') || err;
      this.log('warn', 'sign-in callback carried an error', { error: err, description });
      reply(res, 200, CALLBACK_PAGE_FAILED);
      void this.finishRound(round, { error: description });
      return;
    }
    // 4. A code → exchange it. Second-arrival guard: one exchange per round.
    const code = url.searchParams.get('code');
    if (!code || round.exchanging) {
      reply(res, 400, CALLBACK_PAGE_FAILED);
      return;
    }
    if (this.route === 'official') {
      // The issued id rides back on the callback; the placeholder is never one.
      const clientId = url.searchParams.get('client_id');
      if (!clientId || clientId === 'dynamic_agent_client' || !/^[A-Za-z0-9_-]{1,200}$/.test(clientId)) {
        reply(res, 400, CALLBACK_PAGE_FAILED);
        void this.finishRound(round, { error: 'OpenAI did not say which app this sign-in was for. Try again.' });
        return;
      }
      round.clientId = clientId;
    }
    round.exchanging = true;
    const p = this.exchange(round, code, res).finally(() => { if (this.exchangeInFlight === p) this.exchangeInFlight = null; });
    this.exchangeInFlight = p;
  }

  private async exchange(round: SignInRound, code: string, res: CallbackResponse): Promise<void> {
    const fail = async (page: string, outcome: SignInOutcome) => {
      reply(res, 200, page);
      await this.finishRound(round, outcome);
    };
    let tokens: { access_token: string; refresh_token: string; id_token?: string; expires_at: number };
    let grantedScope: string | null = null;
    const official = this.route === 'official';
    if (official) {
      // Saved BEFORE the one-time exchange, so a failure does not register another "YouCoded".
      const port = Number(new URL(round.redirectUri!).port);
      await this.saveRegistration({ clientId: round.clientId!, port }).catch((e) =>
        this.log('warn', 'could not save the ChatGPT registration', { reason: errorMessage(e) }));
    }
    try {
      const r = await this.realFetch(official ? CHATGPT_OFFICIAL_TOKEN_URL : CHATGPT_TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: official
          ? officialExchangeBody({ code, verifier: round.verifier, clientId: round.clientId!, redirectUri: round.redirectUri! })
          : exchangeBody({ code, verifier: round.verifier }),
        signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
      });
      const json: unknown = await r.json().catch(() => null);
      if (!r.ok || !isRecord(json) || typeof json.access_token !== 'string') {
        // OpenAI's `error_description` is a sentence about the code, never a
        // token; it goes to the wizard and the log, not the page.
        const detail = isRecord(json) && typeof json.error_description === 'string' ? json.error_description : `HTTP ${r.status}`;
        this.log('warn', 'code exchange refused', { status: r.status, detail });
        await fail(CALLBACK_PAGE_FAILED, { error: `OpenAI did not accept the sign-in code (${detail}).` });
        return;
      }
      tokens = {
        access_token: json.access_token,
        refresh_token: typeof json.refresh_token === 'string' ? json.refresh_token : '',
        ...(typeof json.id_token === 'string' ? { id_token: json.id_token } : {}),
        expires_at: tokenExpiresAt(json.expires_in, this.now()),
      };
      if (typeof json.scope === 'string') grantedScope = json.scope;
    } catch (e) {
      this.log('warn', 'code exchange failed', { reason: errorMessage(e) });
      await fail(CALLBACK_PAGE_FAILED, { error: `Could not reach OpenAI to finish the sign-in: ${errorMessage(e)}` });
      return;
    }

    // Cancelled or signed out while the exchange was on the wire: the fresh
    // pair is discarded — nothing is written, no account file appears.
    if (round.generation !== this.generation) {
      this.log('info', 'sign-in cancelled during the code exchange; tokens discarded');
      reply(res, 200, CALLBACK_PAGE_FAILED);
      return;
    }

    const claims = official
      ? officialAccountFromIdToken(tokens.id_token, { clientId: round.clientId!, nonce: round.nonce })
      : accountFromTokens({ accessToken: tokens.access_token, idToken: tokens.id_token });
    if (!claims) {
      this.log('warn', official ? 'id token missing or not for this sign-in; sign-in not recorded' : 'token carried no chatgpt_account_id; sign-in not recorded');
      await fail(CALLBACK_PAGE_FAILED, { error: 'OpenAI signed you in but reported no ChatGPT account for this login.' });
      return;
    }
    // Sign-in without the plan scope would show "Signed in" and fail every message: refuse.
    if (official && grantedScope !== null && !grantedScope.split(/\s+/).includes(CHATGPT_PLAN_USAGE_SCOPE)) {
      this.log('warn', 'sign-in did not grant plan usage; not recorded');
      await fail(CALLBACK_PAGE_FAILED, { error: "You signed in, but didn't allow YouCoded to use your ChatGPT plan. Sign in again and allow it to use ChatGPT models here." });
      return;
    }

    // Replacing an account: new secret ref, switch the file, then delete the old, so a cancel mid-write
    // leaves the user as before.
    try {
      const saved = await this.credentialsMutation(async () => {
        if (round.generation !== this.generation) return false;
        const previousRef = this.account?.secretRef;
        const secretRef = await this.secrets.set(JSON.stringify(tokens));
        const written = await this.mutate((cur) => {
          // A cancel during the secret write wins; the secret is removed below.
          if (round.generation !== this.generation) return null;
          return {
            v: 1, secretRef, accountId: claims.accountId, email: claims.email,
            // Keep the plan the last poll reported if the claim has none.
            plan: claims.plan || cur?.plan || '',
            // Every sign-in mints a new epoch here; other writes carry it forward.
            credentialEpoch: Buffer.from(this.randomBytes(16)).toString('hex'),
            // Usage and models are not carried across routes.
            ...(cur?.usage && (cur.route ?? 'codex') === this.route ? { usage: cur.usage } : {}),
            ...(cur?.models && (cur.route ?? 'codex') === this.route ? { models: cur.models } : {}),
            ...(official ? { route: 'official' as const, clientId: round.clientId! } : {}),
          };
        });
        if (round.generation !== this.generation || !written || written.secretRef !== secretRef) {
          await this.secrets.delete(secretRef).catch(() => undefined);
          this.log('info', 'sign-in cancelled while the account was being saved; tokens discarded');
          return false;
        }
        if (previousRef && previousRef !== secretRef) {
          await this.secrets.delete(previousRef).catch((e) => this.log('warn', 'could not remove the previous sign-in\'s secret', { reason: errorMessage(e) }));
        }
        return round.generation === this.generation;
      });
      if (!saved || round.generation !== this.generation) {
        reply(res, 200, CALLBACK_PAGE_FAILED);
        return;
      }
    } catch (e) {
      // The store's message is ours, safe on the page.
      const msg = `YouCoded could not save the sign-in: ${errorMessage(e)}`;
      this.log('error', 'could not save the sign-in', { reason: errorMessage(e) });
      await fail(msg, { error: msg });
      return;
    }

    reply(res, 200, CALLBACK_PAGE_DONE);
    this.expiredByRefusal = false; // signed in again
    await this.finishRound(round, 'signed-in');
    try { this.onSignedIn?.(); } catch { /* a notification hook must never break sign-in */ }
    this.startPoll();
    // Fill both caches for the card's next poll; clear the models backoff first.
    this.lastModelsAttemptAt = 0;
    void this.refreshUsage();
    void this.refreshModels();
  }

  private onRoundTimeout(round: SignInRound): void {
    if (this.round !== round || round.timedOut) return; // stale timer: no-op
    // Exchange on the wire: its result ends the round.
    if (round.exchanging) return;
    round.timedOut = true;
    round.timer = null;
    this.round = null;
    this.lastOutcome = 'timed-out';
    // Keep the listener a minute so a late sign-in sees a sentence, not a connection error.
    this.lingering = {
      server: round.server,
      timer: this.unref(this.timers.setTimeout(() => { void this.closeLingering(); }, LINGER_MS)),
    };
    const waiters = round.waiters.splice(0);
    for (const w of waiters) w('timed-out');
  }

  /** Terminal transitions except timeout. */
  private async finishRound(round: SignInRound, outcome: SignInOutcome): Promise<void> {
    if (round.timer) { this.timers.clearTimeout(round.timer); round.timer = null; }
    if (this.round === round) this.round = null;
    this.lastOutcome = outcome;
    const waiters = round.waiters.splice(0);
    for (const w of waiters) w(outcome);
    await this.closeServer(round.server);
  }

  private closeServer(server: CallbackServerLike): Promise<void> {
    return new Promise((resolve) => {
      try { server.closeAllConnections(); } catch { /* already closed */ }
      try { server.close(() => resolve()); } catch { resolve(); }
    });
  }

  private async closeLingering(): Promise<void> {
    const l = this.lingering;
    if (!l) return;
    this.lingering = null;
    this.timers.clearTimeout(l.timer);
    await this.closeServer(l.server);
  }

  // ----- tokens ---------------------------------------------------------------

  /** A live access token, renewed under one in-flight promise. Throws sign-in-required, expired (account is
   *  signed out first) or the real reason. */
  async accessToken(): Promise<string> {
    const owner = this.credentialOwner();
    const blob = await this.readTokens(owner);
    this.assertCredentialOwner(owner);
    const next = blob.expires_at - this.now() > REFRESH_MARGIN_MS ? blob : await this.refresh(blob, owner);
    this.assertCredentialOwner(owner);
    return next.access_token;
  }

  private async readTokens(owner: ReturnType<ChatGptAuth['credentialOwner']>): Promise<TokenBlob> {
    this.assertCredentialOwner(owner);
    const raw = await this.secrets.get(owner.secretRef!);
    this.assertCredentialOwner(owner);
    if (raw === null) throw new Error(CHATGPT_SIGN_IN_REQUIRED_MESSAGE);
    const blob = parseTokenBlob(raw);
    // Unreadable is not absent: keep the account, and never put the token JSON in the error.
    if (!blob) throw new Error('Saved ChatGPT credentials could not be read. Try again, or reconnect ChatGPT in Settings → Model Providers if this continues.');
    return blob;
  }

  /** After a 401: use a token another step already refreshed, else refresh. */
  private async tokenAfter401(used: string, owner: ReturnType<ChatGptAuth['credentialOwner']>): Promise<string> {
    const blob = await this.readTokens(owner);
    this.assertCredentialOwner(owner);
    const next = blob.access_token !== used ? blob : await this.refresh(blob, owner);
    this.assertCredentialOwner(owner);
    return next.access_token;
  }

  private refresh(current: TokenBlob, owner: ReturnType<ChatGptAuth['credentialOwner']>): Promise<TokenBlob> {
    this.assertCredentialOwner(owner);
    if (this.refreshing && this.refreshingOwner?.generation === owner.generation
      && this.refreshingOwner.secretRef === owner.secretRef) return this.refreshing;
    this.refreshingOwner = owner;
    const p = this.doRefresh(current, owner).finally(() => { if (this.refreshing === p) this.refreshing = null; });
    this.refreshing = p;
    return p;
  }

  private async doRefresh(current: TokenBlob, owner: ReturnType<ChatGptAuth['credentialOwner']>): Promise<TokenBlob> {
    this.assertCredentialOwner(owner);
    const { generation } = owner;
    const account = this.account;
    if (!account) throw new Error(CHATGPT_SIGN_IN_REQUIRED_MESSAGE);
    let r: Response;
    try {
      const official = (account.route ?? 'codex') === 'official';
      r = await this.realFetch(official ? CHATGPT_OFFICIAL_TOKEN_URL : CHATGPT_TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: official
          ? officialRefreshBody({ refreshToken: current.refresh_token, clientId: account.clientId ?? '' })
          : refreshBody({ refreshToken: current.refresh_token }),
        signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
      });
    } catch (e) {
      // Network failure: the account is left as it was.
      this.log('warn', 'token refresh could not reach OpenAI', { reason: errorMessage(e) });
      throw e;
    }
    if (r.status === 400 || r.status === 401) {
      // OpenAI will not renew: sign-in is over (generation-checked).
      this.log('warn', 'token refresh refused; signing out', { status: r.status });
      this.assertCredentialOwner(owner);
      await this.clearAccount();
      this.expiredByRefusal = true; // say "expired", not "Not signed in"
      throw expiredError();
    }
    const json: unknown = await r.json().catch(() => null);
    if (!r.ok || !isRecord(json) || typeof json.access_token !== 'string') {
      const detail = isRecord(json) && typeof json.error_description === 'string' ? json.error_description : `HTTP ${r.status}`;
      this.log('warn', 'token refresh failed', { status: r.status, detail });
      const failure = new Error(`ChatGPT could not renew the sign-in (${detail}). Try again in a moment.`);
      // Busy or broken on their side passes by itself: the status lets the reply wait and retry.
      if (r.status === 429 || r.status >= 500) Object.assign(failure, { statusCode: r.status, responseHeaders: Object.fromEntries(r.headers) });
      throw failure;
    }
    const next: TokenBlob = {
      access_token: json.access_token,
      refresh_token: typeof json.refresh_token === 'string' && json.refresh_token ? json.refresh_token : current.refresh_token,
      ...((typeof json.id_token === 'string' ? json.id_token : current.id_token) ? { id_token: typeof json.id_token === 'string' ? json.id_token : current.id_token } : {}),
      expires_at: tokenExpiresAt(json.expires_in, this.now()),
    };
    // A sign-out during the refresh sticks (generation).
    if (generation !== this.generation || this.account?.secretRef !== account.secretRef) {
      throw new Error(CHATGPT_SIGN_IN_REQUIRED_MESSAGE);
    }
    await this.credentialsMutation(async () => {
      this.assertCredentialOwner(owner);
      await this.secrets.set(JSON.stringify(next), account.secretRef);
      this.assertCredentialOwner(owner);
      // Codex route: new claims may name a new plan or email.
      const claims = (account.route ?? 'codex') === 'official' ? null : accountFromTokens({ accessToken: next.access_token, idToken: next.id_token });
      if (claims && (claims.email !== account.email || (claims.plan && claims.plan !== account.plan) || claims.accountId !== account.accountId)) {
        await this.mutate((cur) => {
          if (!cur || generation !== this.generation || cur.secretRef !== owner.secretRef) return null;
          return { ...cur, accountId: claims.accountId, email: claims.email || cur.email, plan: claims.plan || cur.plan };
        });
      }
    });
    this.assertCredentialOwner(owner);
    return next;
  }

  /** Secret first, then the file; the poll stops with the account. */
  private clearAccount(): Promise<void> {
    this.generation += 1;
    this.refreshing = null;
    this.clearing += 1;
    const pending = this.credentialsMutation(async () => {
      this.stopPoll();
      // A network blip before sign-out must not leave the next account's picker empty.
      this.lastModelsAttemptAt = 0;
      const a = this.account;
      if (a) await this.secrets.delete(a.secretRef);
      await this.mutate(() => null, { remove: true });
      this.account = null;
    });
    return pending.finally(() => { this.clearing -= 1; });
  }

  // ----- the credential-owning fetch ----------------------

  /** REPLACES the authorization header with the live bearer. Use `set` on `authorization`: adding
   *  `Authorization` makes undici merge both and 401. */
  fetch(expected?: { accountId: string; authGeneration: number }): typeof fetch {
    return (input, init) => this.authedFetch(input, init, expected);
  }

  private async liveCredentials(): Promise<{ token: string; accountId: string; authGeneration: number }> {
    // Observe the account generation on both sides, or a switch could mix one account's header with another's token.
    for (let attempt = 0; attempt < 2; attempt++) {
      const before = this.signedInAccount();
      const token = await this.accessToken();
      const after = this.signedInAccount();
      if (before.accountId === after.accountId && before.authGeneration === after.authGeneration) {
        return { token, accountId: after.accountId, authGeneration: after.authGeneration };
      }
    }
    throw new Error('The ChatGPT account changed while preparing this request. Try again.');
  }

  private async authedFetch(input: RequestInfo | URL, init?: RequestInit,
                            expected?: { accountId: string; authGeneration: number }): Promise<Response> {
    const context = currentChatGptRequest();
    let parent: string | undefined;
    // The SDK passes a string body, so the 401 re-send can reuse `init.body`.
    const send = async (credentials: { token: string; accountId: string; authGeneration: number }) => {
      const live = this.signedInAccount();
      if (live.accountId !== credentials.accountId || live.authGeneration !== credentials.authGeneration
        || (expected && (live.accountId !== expected.accountId || live.authGeneration !== expected.authGeneration))) {
        throw new Error('The ChatGPT account changed while preparing this request. Try again.');
      }
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      headers.set('authorization', `Bearer ${credentials.token}`);
      // The account header is the Codex endpoint's only.
      if (this.route === 'codex') headers.set('chatgpt-account-id', credentials.accountId);
      // Count every actual send; credentials never reach the observer.
      const attempt = context?.diagnostics?.dispatch(context, init?.body, parent ?? null);
      if (context) context.attemptId = attempt;
      parent = attempt;
      try {
        const response = await this.realFetch(input, { ...init, headers });
        if (!response.ok) context?.diagnostics?.finish(attempt, 'failed');
        return response;
      } catch (error) {
        context?.diagnostics?.finish(attempt, init?.signal?.aborted ? 'aborted' : 'failed');
        throw error;
      }
    };
    const owner = this.credentialOwner();
    const first = await this.liveCredentials();
    let res = await send(first);
    this.assertCredentialOwner(owner);
    if (res.status === 401) {
      // Refresh once, re-send the same body; a second 401 ends the sign-in. Same account generation only.
      const secondToken = await this.tokenAfter401(first.token, owner);
      const secondAccount = this.signedInAccount();
      if (secondAccount.accountId !== first.accountId || secondAccount.authGeneration !== first.authGeneration
        || (expected && (secondAccount.accountId !== expected.accountId || secondAccount.authGeneration !== expected.authGeneration))) {
        throw new Error('The ChatGPT account changed while preparing this request. Try again.');
      }
      res = await send({ ...first, token: secondToken });
      this.assertCredentialOwner(owner);
      if (res.status === 401) {
        this.log('warn', 'request refused twice with 401; signing out');
        await this.clearAccount();
        this.expiredByRefusal = true; // say "expired", not "Not signed in"
        throw expiredError();
      }
    }
    // Read the x-codex-* usage headers first.
    await this.noteUsageHeaders(res);

    if (res.status === 403 || res.status === 429) {
      // Classify a CLONE: the SDK still needs the body of a non-limit 429.
      const text = await res.clone().text().catch(() => '');
      const c = classifyErrorBody({
        status: res.status,
        body: text,
        headers: (n) => res.headers.get(n),
        lastUsage: parsedFromCache(this.account?.usage),
        now: this.now(),
      });
      if (c.kind === 'limit') {
        await this.markWindowExhausted(c);
        throw limitError(c.message);
      }
      if (c.kind === 'blocked') {
        await this.markBlocked(c.reason);
        throw blockedError(c.reason);
      }
    }
    return res;
  }

  // ----- usage ---------------------------------------------------------

  /** GET /wham/usage into the cache. Silent on failure; never changes account state. */
  async refreshUsage(): Promise<void> {
    if (this.disposed || !this.isSignedIn() || this.route !== 'codex') return;
    this.lastUsagePollAt = this.now();
    try {
      const acct = this.signedInAccount();
      const token = await this.accessToken();
      const r = await this.realFetch(CHATGPT_USAGE_URL, {
        signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
        headers: { authorization: `Bearer ${token}`, 'chatgpt-account-id': acct.accountId, accept: 'application/json' },
      });
      if (!r.ok) {
        this.log('warn', 'usage poll refused', { status: r.status });
        return;
      }
      const parsed = parseUsageBody(await r.json(), this.now());
      if (!parsed) {
        this.log('warn', 'usage poll returned an unrecognised body');
        return;
      }
      await this.storeUsage(parsed);
    } catch (e) {
      this.log('warn', 'usage poll failed', { reason: errorMessage(e) });
    }
  }

  private async noteUsageHeaders(res: Response): Promise<void> {
    const parsed = parseUsageHeaders((n) => res.headers.get(n), this.now());
    if (parsed) await this.storeUsage(parsed);
    // A reply arrived: the poll runs again soon, at most once a minute.
    this.schedulePollSoon();
  }

  /** Later snapshot wins; `plan` follows it. */
  private async storeUsage(parsed: ParsedUsage): Promise<void> {
    const generation = this.generation;
    await this.mutate((cur) => {
      if (!cur || generation !== this.generation) return null;
      const usage = { ...toChatGptUsage(parsed), at: new Date(this.now()).toISOString() };
      return { ...cur, usage, ...(parsed.extras ? { usageExtras: parsed.extras } : {}), ...(parsed.plan ? { plan: parsed.plan } : {}) };
    });
  }

  /** Set the exhausted window to 100% so the bars agree with the limit card. */
  private async markWindowExhausted(c: Extract<ClassifiedError, { kind: 'limit' }>): Promise<void> {
    const minutes = limitWindowMinutes(c);
    if (minutes === null) return;
    const generation = this.generation;
    await this.mutate((cur) => {
      if (!cur || generation !== this.generation) return null;
      const usage: ChatGptUsage & { at: string } = { ...(cur.usage ?? {}), at: new Date(this.now()).toISOString() };
      const key = minutes === FIVE_HOUR_MINUTES ? 'five_hour' : minutes === SEVEN_DAY_MINUTES ? 'seven_day' : null;
      const existing = key ? usage[key] : (usage.other ?? []).find((w) => w.minutes === minutes);
      const resets_at = c.resetsAt || existing?.resets_at;
      // No reset time: no bar, or 100% would show forever.
      if (!resets_at) return null;
      const window: ChatGptUsageWindow = { utilization: 100, resets_at };
      if (key) usage[key] = window;
      else usage.other = [...(usage.other ?? []).filter((w) => w.minutes !== minutes), { ...window, minutes }];
      return { ...cur, usage };
    });
  }

  private async markBlocked(reason: string): Promise<void> {
    // A blocked account would 403 every five minutes forever.
    this.stopPoll();
    const generation = this.generation;
    await this.mutate((cur) => {
      if (!cur || generation !== this.generation) return null;
      return { ...cur, blocked: { reason, at: new Date(this.now()).toISOString() } };
    });
  }

  private startPoll(): void {
    // Gated here too: the callback and first-run arm also start the poll.
    if (!this.pollUsage || this.pollTimer || this.disposed) return;
    // Debounced, to avoid a second request right after a reply-driven poll.
    this.pollTimer = this.unref(this.timers.setInterval(() => this.schedulePollSoon(), USAGE_POLL_MS));
  }

  private stopPoll(): void {
    if (this.pollTimer) { this.timers.clearInterval(this.pollTimer); this.pollTimer = null; }
    if (this.debounceTimer) { this.timers.clearTimeout(this.debounceTimer); this.debounceTimer = null; }
  }

  /** The per-reply trigger, debounced: a ten-step turn costs one poll. */
  private schedulePollSoon(): void {
    if (!this.pollUsage) return;   // kill switch
    if (this.debounceTimer || this.disposed || !this.isSignedIn()) return;
    const wait = Math.max(0, USAGE_DEBOUNCE_MS - (this.now() - this.lastUsagePollAt));
    this.debounceTimer = this.unref(this.timers.setTimeout(() => {
      this.debounceTimer = null;
      void this.refreshUsage();
    }, wait));
  }

  // ----- models -------------------------------------------------------

  /** Cache-first, NEVER awaits the network (it runs in front of sessions on every provider). */
  models(): Promise<CatalogModel[]> {
    const cached = this.account?.models;
    const rows = cached?.rows ?? [];
    const at = cached ? Date.parse(cached.at) : NaN;
    const stale = !Number.isFinite(at) || this.now() - at >= MODELS_MAX_AGE_MS || cached?.format !== MODELS_FORMAT;
    if (stale && this.isSignedIn()) void this.refreshModels();
    return Promise.resolve(rows);
  }

  /** GET /codex/models. 401/403 are silent: cached rows stand. One in flight. */
  refreshModels(opts?: { asked?: boolean }): Promise<void> {
    if (this.modelsRefresh) return this.modelsRefresh;
    if (this.disposed || !this.isSignedIn()) return Promise.resolve();
    // The spacing is for background reads; a button press must ask.
    if (!opts?.asked && this.now() - this.lastModelsAttemptAt < MODELS_RETRY_MS) return Promise.resolve();
    this.lastModelsAttemptAt = this.now();
    const p = this.doRefreshModels().finally(() => { if (this.modelsRefresh === p) this.modelsRefresh = null; });
    this.modelsRefresh = p;
    return p;
  }

  private async doRefreshModels(): Promise<void> {
    try {
      const acct = this.signedInAccount();
      const token = await this.accessToken();
      // One refresh is in flight at a time and pressing again joins it, so a stalled connection must end.
      const signal = AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS);
      const r = this.route === 'official'
        ? await this.realFetch(CHATGPT_OFFICIAL_MODELS_URL, { signal, headers: { authorization: `Bearer ${token}`, accept: 'application/json' } })
        : await this.realFetch(chatGptModelsUrl(this.appVersion), {
            signal,
            headers: { authorization: `Bearer ${token}`, 'chatgpt-account-id': acct.accountId, accept: 'application/json' },
          });
      if (!r.ok) {
        this.log('warn', 'models manifest refused; keeping the cached rows', { status: r.status });
        return;
      }
      const rows = parseModelsManifest(await r.json());
      const generation = this.generation;
      await this.mutate((cur) => {
        if (!cur || generation !== this.generation) return null;
        return { ...cur, models: { rows, at: new Date(this.now()).toISOString(), format: MODELS_FORMAT } };
      });
    } catch (e) {
      this.log('warn', 'models refresh failed; keeping the cached rows', { reason: errorMessage(e) });
    }
  }

  // ----- the file -------------------------------------------------------------

  private readAccountSync(): ChatGptAccountFile | null {
    let raw: string | null = null;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch (e) {
      if (errorCode(e) !== 'ENOENT') this.log('warn', 'could not read the account file', { reason: errorMessage(e) });
      return null;
    }
    const parsed = parseAccountFile(raw);
    if (!parsed) this.log('warn', 'account file is not readable as an account; treating as signed out');
    return parsed;
  }

  /**
   * THE one read-modify-write of chatgpt-account.json, under cas-write's lock, retrying then THROWING
   * (a `false` taken as success reads as signed out). `fn` null skips; `{ remove: true }` deletes.
   */
  private mutate(
    fn: (cur: ChatGptAccountFile | null) => ChatGptAccountFile | null,
    opts?: { remove?: boolean },
  ): Promise<ChatGptAccountFile | null> {
    const run = async (): Promise<ChatGptAccountFile | null> => {
      // After dispose the dir may be gone; the lock would mkdir it back.
      if (this.disposed) return this.account;
      if (opts?.remove) {
        await fs.promises.rm(this.file, { force: true });
        this.account = null;
        return null;
      }
      let result: ChatGptAccountFile | null = this.account;
      for (let attempt = 0; attempt < LOCK_MAX_RETRIES; attempt++) {
        const ok = await mutateFileUnderLock(this.file, (onDisk) => {
          const cur = parseAccountFile(onDisk);
          const next = fn(cur);
          result = next ?? cur;
          return next === null ? null : JSON.stringify(next, null, 2);
        });
        if (ok) {
          this.account = result;
          return result;
        }
      }
      throw new Error(CHATGPT_LOCK_HELD_MESSAGE);
    };
    const p = this.writeChain.then(run, run);
    this.writeChain = p.then(() => undefined, () => undefined);
    return p;
  }

  // ----- lifecycle --------------------------------------------------------------

  /** For quit and tests: clear timers, close listeners, let writes in flight land. */
  async dispose(): Promise<void> {
    // Bump first so anything on the wire discards its result.
    this.generation += 1;
    this.disposed = true;
    this.stopPoll();
    if (this.round) await this.finishRound(this.round, 'cancelled');
    await this.closeLingering();
    await Promise.allSettled([this.credentialChain, this.writeChain, this.refreshing, this.modelsRefresh, this.exchangeInFlight, this.starting]);
    await this.writeChain;
  }

  /** Timers must never keep the process — or a test worker — alive. */
  private unref<T extends TimerHandle>(t: T): T {
    if (typeof t.unref === 'function') t.unref();
    return t;
  }
}
