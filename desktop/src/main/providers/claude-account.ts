import { canRunClaudeCode, claudeBox } from '../claude-box';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { log } from '../logger';
import { resolveCommand } from '../prerequisite-installer';
import { planSpawn } from '../windows-spawn';
import type { ClaudeAccountStatus } from '../../shared/claude-account-types';

const execFileAsync = promisify(execFile);

// Claude Code's live sign-in state (see shared/claude-account-types.ts). Shaped like ChatGptAuth's
// `status()` so the renderer treats the two cards alike.

/** How long an answer is reused: the probe spawns a process, but a terminal `/logout` must still show
 *  soon. Events that change the login call `invalidate()`. */
export const CLAUDE_STATUS_CACHE_MS = 60_000;

/** Ceiling on the probe, so a wedged binary cannot leave the card spinning. A timeout is `unknown`,
 *  which keeps every model available. */
const CLAUDE_STATUS_TIMEOUT_MS = 8_000;

/** The fields this app reads from `claude auth status`. */
interface AuthStatusJson {
  loggedIn?: boolean;
  authMethod?: string;
  apiProvider?: string;
  email?: string;
  subscriptionType?: string;
  /** ISO time this login ends. Absent on API-key logins and older CLIs. */
  loginExpiresAt?: string;
}

/** The one subprocess call, injectable so the tests never spawn anything. */
export type AuthStatusRunner = () => Promise<{ stdout: string }>;

const defaultRunner: AuthStatusRunner = () => {
  // On an iPhone the question is put to the Claude Code in the box (claude-box.ts).
  if (claudeBox()) return claudeBox()!.runClaude(['auth', 'status'], CLAUDE_STATUS_TIMEOUT_MS);
  // Through planSpawn: npm on Windows installs `claude` as a .cmd, which needs a quoted shell start.
  const plan = planSpawn(resolveCommand('claude'), ['auth', 'status'], process.platform);
  return execFileAsync(plan.file, plan.args, { shell: plan.shell, timeout: CLAUDE_STATUS_TIMEOUT_MS, windowsHide: true }) as Promise<{ stdout: string }>;
};

/** Turn `claude auth status` output into a status. The exit code (0 or 1 when logged out, by CLI
 *  version) says nothing; only the parsed `loggedIn` field does. */
export function statusFromOutput(stdout: string): ClaudeAccountStatus {
  let parsed: AuthStatusJson;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    // Not JSON (changed CLI output, or a shell banner): unknown, never a guessed "signed out".
    return { state: 'unknown' };
  }
  if (parsed.loggedIn !== true) return { state: 'signed-out' };
  // Any authMethod but claude.ai has no Claude plan behind it, so the card must not promise plan limits.
  const apiKey = parsed.authMethod !== 'claude.ai';
  // Only a parseable end time counts; an API-key login has none.
  const expiresAt = !apiKey && typeof parsed.loginExpiresAt === 'string' && Number.isFinite(Date.parse(parsed.loginExpiresAt))
    ? parsed.loginExpiresAt : undefined;
  return {
    state: 'signed-in',
    email: parsed.email || undefined,
    plan: apiKey ? undefined : parsed.subscriptionType || undefined,
    apiKey,
    ...(expiresAt ? { expiresAt } : {}),
  };
}

/** "No claude binary" rather than "the probe broke": different words on screen. */
function isMissingBinary(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

const PENDING = Symbol('failure noted before the login was read');

/** A Claude Code `authentication_failed` reply marks the login refused (read from CC's error stamp,
 *  never its wording). Call for LIVE events only. */
export function noteAuthFailureFromEvent(account: Pick<ClaudeAccount, 'noteAuthFailure'> | null | undefined, event: { type?: string; data?: any }): void {
  if (event?.type === 'assistant-text' && event.data?.apiError === 'authentication_failed') account?.noteAuthFailure();
}

export class ClaudeAccount {
  private cached: { status: ClaudeAccountStatus; at: number } | null = null;
  private inFlight: Promise<ClaudeAccountStatus> | null = null;
  /** The refused login's `expiresAt` (`''` if none, PENDING until read). It reads expired until the end
   *  time differs (a new sign-in). */
  private failedLogin: string | typeof PENDING | null = null;

  constructor(
    private readonly run: AuthStatusRunner = defaultRunner,
    private readonly now: () => number = Date.now,
  ) {}

  /** The live answer, cached for `CLAUDE_STATUS_CACHE_MS`; concurrent callers share one probe. */
  async status(): Promise<ClaudeAccountStatus> {
    const fresh = this.cached && this.now() - this.cached.at < CLAUDE_STATUS_CACHE_MS;
    // Expiry is applied on every read: the end time can pass, or a reply fail, within the cache window.
    if (fresh) return this.withExpiry(this.cached!.status);
    if (this.inFlight) return this.inFlight.then((s) => this.withExpiry(s));

    this.inFlight = this.probe()
      .then((status) => {
        // `unknown` is not cached: a failed probe is retried on the next ask.
        if (status.state !== 'unknown') this.cached = { status, at: this.now() };
        return this.withExpiry(status);
      })
      .finally(() => { this.inFlight = null; });
    return this.inFlight;
  }

  /** The last answer without asking again; null when nothing has been read. */
  peek(): ClaudeAccountStatus | null {
    return this.cached ? this.withExpiry(this.cached.status) : null;
  }

  /** A reply said sign-in failed: this login reads `expired` until it changes. Models stay switched on. */
  noteAuthFailure(): void {
    const s = this.cached?.status;
    this.failedLogin = s?.state === 'signed-in' ? (s.expiresAt ?? '') : PENDING;
    this.invalidate();
  }

  /** The sign-in finished: forget any remembered failure. */
  clearAuthFailure(): void {
    this.failedLogin = null;
  }

  /** Adds `expired` if the end time has passed or a reply failed on this login. Never for an API key. */
  private withExpiry(status: ClaudeAccountStatus): ClaudeAccountStatus {
    if (status.state !== 'signed-in' || status.apiKey) return status;
    const stamp = status.expiresAt ?? '';
    // A failure noted before any read adopts the first login seen afterwards.
    if (this.failedLogin === PENDING) this.failedLogin = stamp;
    // A different login than the one that failed: the person signed in again.
    if (this.failedLogin !== null && this.failedLogin !== stamp) this.failedLogin = null;
    const passed = !!status.expiresAt && Date.parse(status.expiresAt) <= this.now();
    const refused = this.failedLogin !== null;
    return passed || refused ? { ...status, expired: true } : status;
  }

  /** Drop the cache so the next `status()` re-probes. */
  invalidate(): void {
    this.cached = null;
  }

  private async probe(): Promise<ClaudeAccountStatus> {
    // Where Claude Code can never run (claude-box.ts), "not installed" would offer an install that cannot work.
    if (!canRunClaudeCode()) return { state: 'not-possible' };
    try {
      const { stdout } = await this.run();
      return statusFromOutput(stdout);
    } catch (err) {
      if (isMissingBinary(err)) return { state: 'not-installed' };
      // Some CLI versions exit 1 when logged out while still printing the JSON, and execFile rejects:
      // a rejection carrying that JSON is an answer.
      const out = (err as { stdout?: unknown } | null)?.stdout;
      if (typeof out === 'string' && out.trim().startsWith('{')) {
        const answered = statusFromOutput(out);
        if (answered.state !== 'unknown') return answered;
      }
      // Timed out, killed, denied: unknown, never "signed out".
      log('WARN', 'claude-account', 'auth status probe failed', { error: String(err) });
      return { state: 'unknown' };
    }
  }
}
