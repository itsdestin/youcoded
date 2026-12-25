// The computer's Antigravity sign-in: sign in, cancel, sign out, status. agy does all of it; no token is seen or stored (Terms §6).
// WHY its own process, not a chat's: the sign-in belongs to the computer, and a second `authenticate` in one agy cancels the first.
import os from 'node:os';
import type { AgyAccountStatus } from '../../shared/agy-account-types';
import type { AgyAcpClient } from './acp-client';
import type { AgyStatusState } from './manager';
import { AcpRpcError, AgyProcessError, isRecord, isSignedOut, UNSHOWABLE } from './acp-types';
import { failureKind } from './helpers';

/** Backstop only: agy ends its browser page itself after 5 min. Same limit as the other sign-ins (provider-sign-in-store.ts). */
const SIGN_IN_TIMEOUT_MS = 10 * 60_000;

const AGY_NOT_INSTALLED_MESSAGE = "Antigravity isn't installed on this computer, or can't be run.";
const AGY_SIGN_IN_ENDED_MESSAGE = 'Antigravity ended the sign-in before it finished.';
const AGY_SIGN_IN_CANCELLED_MESSAGE = 'The sign-in was cancelled.';
const AGY_SIGN_IN_TIMED_OUT_MESSAGE = 'The sign-in timed out.';
const AGY_NO_BROWSER_MESSAGE = "Antigravity couldn't open a browser on this computer.";
const AGY_NOT_STARTED_MESSAGE = "Antigravity couldn't be started.";
const AGY_SIGN_OUT_FAILED_MESSAGE = "Antigravity couldn't sign out.";
const AGY_NO_ANSWER_MESSAGE = "Antigravity didn't answer.";
const AGY_SIGN_OUT_UNCONFIRMED_MESSAGE = "Antigravity didn't confirm that it signed out.";
const AGY_TEST_COPY_MESSAGE = "This is a test copy of YouCoded, so it can't sign Antigravity in or out. That would change the sign-in for this whole computer.";
const AGY_SIGN_OUT_UNSUPPORTED_MESSAGE = "This version of Antigravity doesn't let YouCoded sign it out.";

/** agy's answer when its sign-in was cancelled. */
const CANCELLED = -32800;

/** True = this is a test copy and must not sign in or out: agy keeps ONE sign-in in the system keychain, which a dev window
 *  reaches even from its private home. YOUCODED_ALLOW_AGY_ACCOUNT=1 overrides. */
export function agyAccountLocked(packaged: boolean, env: Record<string, string | undefined>): boolean {
  return (!packaged || !!env.YOUCODED_PROFILE) && env.YOUCODED_ALLOW_AGY_ACCOUNT !== '1';
}

/** The sentence for a failed sign-in/out: agy's own words, except where they mention a terminal command or a sign-in link. */
export function accountFailureSentence(error: unknown, ended = AGY_SIGN_IN_ENDED_MESSAGE): string {
  if (error instanceof AgyProcessError && error.kind === 'spawn-failed') return AGY_NOT_STARTED_MESSAGE;
  if (error instanceof AgyProcessError && error.kind === 'timed-out') return AGY_NO_ANSWER_MESSAGE;
  if (!(error instanceof AcpRpcError)) return ended;
  if (error.code === CANCELLED) return AGY_SIGN_IN_CANCELLED_MESSAGE;
  const said = error.message.replace(/^ACP -?\d+: /, '').trim(); // AcpRpcError prefixes the code
  if (/no browser is available/i.test(said)) return AGY_NO_BROWSER_MESSAGE;
  // agy gives up on an unanswered page after 5 minutes, before our limit.
  if (/timed out/i.test(said)) return AGY_SIGN_IN_TIMED_OUT_MESSAGE;
  if (!said || UNSHOWABLE.test(said)) return ended;
  return `${ended} It said: ${said.slice(0, 300)}`;
}

export interface AgyAccountDeps {
  open(): Promise<AgyAcpClient>;
  /** The latest observation any part of the app made. */
  observed(): AgyStatusState;
  /** Was agy signed in in an earlier run (our own small file; starts nothing)? */
  signedInLastTime?(): Promise<boolean>;
  observe(state: AgyStatusState): void;
  /** A check ran and could not tell: whoever asks without being pressed should wait before asking again. */
  checkFailed?(): void;
  /** True while a chat is starting: a check would only start a second agy beside it. */
  busy(): boolean;
  /** Signed in or out: open chats hold processes with the old sign-in and must not keep using them. */
  accountChanged(): void;
  /** A test copy: it may look, never sign in or out (agyAccountLocked). */
  locked(): boolean;
  /** YouCoded installs Antigravity itself on this computer (install.ts inAppInstallHere). */
  installHere?(): boolean;
  log?(message: string, data?: unknown): void;
  timeoutMs?: number;
}

export class AgyAccount {
  /** Set from the press until the sign-in ends; a different value here means an attempt is stale. */
  private attempt: { client: AgyAcpClient | null; opened: Promise<boolean>; ended: Promise<void>; end: () => void } | null = null;
  private failure: string | null = null;
  private checking: Promise<void> | null = null;
  private signingOut: Promise<boolean> | null = null;

  constructor(private readonly deps: AgyAccountDeps) {}

  /** Would `status(true)` really ask agy now? */
  willCheck(): boolean { return !this.attempt && !this.signingOut && !this.deps.busy(); }

  /** `refresh` asks agy again first (the sign-in may have changed outside the app). Never throws. */
  async status(refresh = false): Promise<AgyAccountStatus> {
    if (refresh && this.willCheck()) await this.check();
    const seen = this.deps.observed();
    // WHY: nothing asks agy at launch, so without this a signed-in person reads "unknown". Never reported as `state` itself.
    const lastTime = seen === 'unknown' && await this.deps.signedInLastTime?.().catch(() => false /* benign: only a hint; `state` still says unknown and the screen asks afresh */);
    return {
      state: seen === 'ready' ? 'signed-in' : seen,
      ...(lastTime ? { signedInLastTime: true as const } : {}),
      ...(this.attempt ? { signingIn: true as const } : {}),
      ...(this.failure ? { signInFailed: this.failure } : {}),
      ...(this.deps.locked() ? { testCopy: true as const } : {}),
      // Only 'not-installed' has an install button.
      ...(seen === 'not-installed' && this.deps.installHere?.() ? { installHere: true as const } : {}),
    };
  }

  /** Start the browser sign-in. True once Antigravity was asked (it opens the page itself); throws a sentence when it could not start. */
  signIn(): Promise<boolean> {
    if (this.deps.locked()) return Promise.reject(new Error(AGY_TEST_COPY_MESSAGE));
    // A second press waits for the same browser page.
    if (this.attempt) return this.attempt.opened;
    this.failure = null;
    let end!: () => void;
    const ended = new Promise<void>((resolve) => { end = resolve; });
    const attempt: NonNullable<AgyAccount['attempt']> = { client: null, opened: Promise.resolve(true), ended, end };
    this.attempt = attempt;
    attempt.opened = this.start(attempt);
    return attempt.opened;
  }

  private async start(attempt: NonNullable<AgyAccount['attempt']>): Promise<boolean> {
    let client: AgyAcpClient | null = null;
    try {
      await this.signingOut?.catch(() => { /* benign: the sign-out reported itself; a sign-in afterwards is still wanted */ });
      client = await this.open();
      // Cancelled while agy was being found: nothing was asked of it yet.
      if (this.attempt !== attempt) { await client.close(); return true; }
      attempt.client = client;
      await client.initialize();
      if (this.attempt !== attempt) return true;
    } catch (error) {
      await client?.close();
      if (this.attempt !== attempt) return true; // cancelled meanwhile: the person already left
      this.attempt = null;
      attempt.end();
      this.deps.log?.('antigravity sign-in could not start', { error: failureKind(error) });
      throw error instanceof NotInstalled ? error : new Error(accountFailureSentence(error));
    }
    void this.finish(attempt, client);
    return true;
  }

  private async finish(attempt: NonNullable<AgyAccount['attempt']>, client: AgyAcpClient): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<'timed-out'>((resolve) => {
      timer = setTimeout(() => resolve('timed-out'), this.deps.timeoutMs ?? SIGN_IN_TIMEOUT_MS);
      (timer as { unref?: () => void }).unref?.();
    });
    let failure: string | null = null;
    try {
      const signedIn = client.authenticate().then(() => 'signed-in' as const); // the answer itself is not kept
      if (await Promise.race([signedIn, timedOut]) === 'timed-out') {
        signedIn.catch(() => { /* benign: closing agy below cancels the request; the timeout is already the answer */ });
        failure = AGY_SIGN_IN_TIMED_OUT_MESSAGE;
      }
    } catch (error) {
      failure = accountFailureSentence(error);
      if (this.attempt === attempt) this.deps.log?.('antigravity sign-in did not finish', { error: failureKind(error) });
    } finally { clearTimeout(timer); }
    if (this.attempt === attempt) {
      this.attempt = null;
      this.failure = failure;
      // Open chats still run on the old sign-in.
      if (!failure) { this.deps.accountChanged(); this.deps.observe('ready'); }
      attempt.end();
    }
    // Closing the pipe also cancels the request and closes agy's local page.
    await client.close();
  }

  /** How the open sign-in ended; with none open, how the last one did. */
  async waitForSignIn(): Promise<'signed-in' | 'cancelled' | { error: string }> {
    await this.attempt?.ended;
    if (this.failure) return { error: this.failure };
    return this.deps.observed() === 'ready' ? 'signed-in' : 'cancelled';
  }

  /** Stop an open sign-in. Always true (nothing open is fine). */
  async cancelSignIn(): Promise<boolean> {
    const attempt = this.attempt;
    const client = attempt?.client;
    this.attempt = null;
    this.failure = null;
    attempt?.end();
    await client?.close();
    return true;
  }

  /** Sign Antigravity out on this computer. Throws a sentence when it did not happen. */
  signOut(): Promise<boolean> {
    if (this.deps.locked()) return Promise.reject(new Error(AGY_TEST_COPY_MESSAGE));
    this.signingOut ??= this.doSignOut().finally(() => { this.signingOut = null; });
    return this.signingOut;
  }

  private async doSignOut(): Promise<boolean> {
    await this.cancelSignIn();
    await this.checking; // a check that began before must not report "signed in" after us
    let client: AgyAcpClient | null = null;
    try {
      client = await this.open();
      const offers = (await client.initialize())?.agentCapabilities;
      // ACP forbids `logout` on an agent that does not offer it.
      const auth = isRecord(offers) && isRecord(offers.auth) ? offers.auth : null;
      if (!auth?.logout) throw new Unsupported();
      // Already signed out is what the person asked for.
      await client.logout().catch((error) => {
        if (isSignedOut(error)) return;
        // agy may have signed out even when the answer is an error or never comes.
        this.deps.accountChanged();
        if (error instanceof AgyProcessError) { this.deps.observe('unknown'); throw new Unconfirmed(); }
        throw error;
      });
    } catch (error) {
      this.deps.log?.('antigravity sign-out failed', { error: failureKind(error) });
      if (error instanceof NotInstalled || error instanceof Unsupported || error instanceof Unconfirmed) throw error;
      throw new Error(accountFailureSentence(error, AGY_SIGN_OUT_FAILED_MESSAGE));
    } finally { await client?.close(); }
    this.deps.observe('signed-out');
    this.deps.accountChanged();
    return true;
  }

  /** WHY `session/list`: agy has no `auth/status`; this answers -32000 when signed out and, unlike `session/new`, leaves no
   *  empty conversation behind. */
  private check(): Promise<void> {
    this.checking ??= (async () => {
      let client: AgyAcpClient | null = null;
      try {
        client = await this.open();
        await client.initialize();
        await client.list(os.tmpdir());
        // A sign-in/out under way is newer than this answer.
        if (!this.attempt && !this.signingOut) this.deps.observe('ready');
      } catch (error) {
        if (isSignedOut(error)) { if (!this.attempt && !this.signingOut) this.deps.observe('signed-out'); }
        // Anything else says nothing about the sign-in: the last observation stands.
        else if (!(error instanceof NotInstalled)) {
          this.deps.checkFailed?.();
          this.deps.log?.('antigravity sign-in check failed', { error: failureKind(error) });
        }
      } finally { await client?.close(); }
    })().finally(() => { this.checking = null; });
    return this.checking;
  }

  private open(): Promise<AgyAcpClient> {
    // The only failure before a process exists is finding the program.
    return this.deps.open().catch(() => { throw new NotInstalled(); });
  }
}

class NotInstalled extends Error { constructor() { super(AGY_NOT_INSTALLED_MESSAGE); } }
class Unconfirmed extends Error { constructor() { super(AGY_SIGN_OUT_UNCONFIRMED_MESSAGE); } }
class Unsupported extends Error { constructor() { super(AGY_SIGN_OUT_UNSUPPORTED_MESSAGE); } }
