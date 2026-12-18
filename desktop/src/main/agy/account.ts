// The computer's Antigravity sign-in: Sign in with Google, Cancel, Sign out, and "is it signed in?".
//
// Antigravity does all of it. `authenticate` (method `oauth-personal`) makes agy open the browser on THIS computer and save the result in
// its own place; we hold a short-lived `agy acp` process open while the person is in the browser and learn only "done" or "not done".
// YouCoded never sees, stores or asks for a token (Terms §6), and a token that ever appeared in an answer would not leave this file.
//
// WHY its own process and not a chat's: a sign-in belongs to the computer. Closing the chat it was started from must not end it, and two
// chats that both need it share the one browser page (a second `authenticate` in one agy process cancels the first; measured 2026-12-16).
import os from 'node:os';
import type { AgyAccountStatus } from '../../shared/agy-account-types';
import type { AgyAcpClient } from './acp-client';
import type { AgyStatusState } from './manager';
import { AcpRpcError, AgyProcessError, isRecord, isSignedOut, UNSHOWABLE } from './acp-types';
import { failureKind } from './helpers';

/** How long the browser page may stay open. agy 1.5.32 ends it itself after 5 min; this is only the backstop for one that never answers,
 *  and the same 10 min as Claude Code's and ChatGPT's sign-ins (provider-sign-in-store.ts). */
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

/** JSON-RPC "request cancelled": what agy answers when its sign-in was cancelled (measured). */
const CANCELLED = -32800;

/**
 * Must this copy of the app leave Antigravity's sign-in alone? WHY: Antigravity keeps ONE sign-in for the computer, in the system keychain,
 * which a dev window reaches even from its private home. Signing in or out there would change the owner's real one.
 * Unpackaged, or given a dev profile = a test copy. YOUCODED_ALLOW_AGY_ACCOUNT=1 is the explicit switch for a check that means to do it.
 */
export function agyAccountLocked(packaged: boolean, env: Record<string, string | undefined>): boolean {
  return (!packaged || !!env.YOUCODED_PROFILE) && env.YOUCODED_ALLOW_AGY_ACCOUNT !== '1';
}

/**
 * The sentence for a sign-in (or sign-out) that did not finish. WHY not always agy's own words: its "no browser" answer tells people to run
 * a command in a terminal, and an answer could carry a link to the sign-in page; neither belongs on our screen. Anything else it says is
 * the real cause and is shown as it is.
 */
export function accountFailureSentence(error: unknown, ended = AGY_SIGN_IN_ENDED_MESSAGE): string {
  if (error instanceof AgyProcessError && error.kind === 'spawn-failed') return AGY_NOT_STARTED_MESSAGE;
  if (error instanceof AgyProcessError && error.kind === 'timed-out') return AGY_NO_ANSWER_MESSAGE;
  if (!(error instanceof AcpRpcError)) return ended;
  if (error.code === CANCELLED) return AGY_SIGN_IN_CANCELLED_MESSAGE;
  const said = error.message.replace(/^ACP -?\d+: /, '').trim(); // AcpRpcError puts the code in front
  if (/no browser is available/i.test(said)) return AGY_NO_BROWSER_MESSAGE;
  // agy gives up on an unanswered page by itself after 5 minutes (measured), well before our own limit.
  if (/timed out/i.test(said)) return AGY_SIGN_IN_TIMED_OUT_MESSAGE;
  if (!said || UNSHOWABLE.test(said)) return ended;
  return `${ended} It said: ${said.slice(0, 300)}`;
}

export interface AgyAccountDeps {
  /** Start an `agy acp` process (not yet initialized). Rejects when Antigravity is not installed. */
  open(): Promise<AgyAcpClient>;
  /** The latest observation any part of the app made. */
  observed(): AgyStatusState;
  /** Was agy signed in when the app last heard, in an earlier run (our own small file; starts nothing)? */
  signedInLastTime?(): Promise<boolean>;
  observe(state: AgyStatusState): void;
  /** A check ran and could not tell: whoever asks without being pressed should wait before asking again. */
  checkFailed?(): void;
  /** True while a chat is starting: its own answer says the same thing, so a check would only start a second agy beside it. */
  busy(): boolean;
  /** Signed in or out: open chats hold processes with the old sign-in and must not keep using them. */
  accountChanged(): void;
  /** A test copy of the app: it may look, never sign in or out (agyAccountLocked). */
  locked(): boolean;
  /** YouCoded installs Antigravity itself on this computer (install.ts inAppInstallHere). */
  installHere?(): boolean;
  log?(message: string, data?: unknown): void;
  timeoutMs?: number;
}

export class AgyAccount {
  /** Set from the press until the sign-in ends. Its identity is the attempt: whatever finds another value here is stale and stops. */
  private attempt: { client: AgyAcpClient | null; opened: Promise<boolean>; ended: Promise<void>; end: () => void } | null = null;
  private failure: string | null = null;
  private checking: Promise<void> | null = null;
  private signingOut: Promise<boolean> | null = null;

  constructor(private readonly deps: AgyAccountDeps) {}

  /** Would a `status(true)` now really ask Antigravity? Not during a sign-in or sign-out, nor while agy is busy: their own end is newer. */
  willCheck(): boolean { return !this.attempt && !this.signingOut && !this.deps.busy(); }

  /** What we know now; `refresh` asks Antigravity again first (it may have been signed in or out outside the app). Never throws. */
  async status(refresh = false): Promise<AgyAccountStatus> {
    if (refresh && this.willCheck()) await this.check();
    const seen = this.deps.observed();
    // WHY: nothing asks agy at launch, so a screen reading this first got "unknown" and hid Antigravity from someone who uses it.
    // What was true last time is said beside it, never as the state itself: `state` stays what this run observed.
    const lastTime = seen === 'unknown' && await this.deps.signedInLastTime?.().catch(() => false /* benign: only a hint; `state` still says unknown and the screen asks afresh */);
    return {
      state: seen === 'ready' ? 'signed-in' : seen,
      ...(lastTime ? { signedInLastTime: true as const } : {}),
      ...(this.attempt ? { signingIn: true as const } : {}),
      ...(this.failure ? { signInFailed: this.failure } : {}),
      ...(this.deps.locked() ? { testCopy: true as const } : {}),
      // WHY only when missing: it is the only state with an install button, and every other answer stays as it was.
      ...(seen === 'not-installed' && this.deps.installHere?.() ? { installHere: true as const } : {}),
    };
  }

  /** Start the browser sign-in. True once Antigravity was asked (it opens the page itself); throws a sentence when it could not start. */
  signIn(): Promise<boolean> {
    if (this.deps.locked()) return Promise.reject(new Error(AGY_TEST_COPY_MESSAGE));
    // WHY joined: a second chat, window or press waits for the same page instead of opening another.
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
      // WHY the chats too: one that was not refused yet still runs on the old sign-in and would ask for this all over again.
      if (!failure) { this.deps.accountChanged(); this.deps.observe('ready'); }
      attempt.end();
    }
    // Closing the pipe is also what ends agy's own local page (measured: the request is cancelled and its ports close).
    await client.close();
  }

  /** How the open sign-in ended (the welcome screen waits for it, as for the other sign-ins). With none open: how the last one did. */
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
      // WHY checked: ACP forbids calling `logout` on an agent that does not offer it.
      const auth = isRecord(offers) && isRecord(offers.auth) ? offers.auth : null;
      if (!auth?.logout) throw new Unsupported();
      // Already signed out is what the person asked for.
      await client.logout().catch((error) => {
        if (isSignedOut(error)) return;
        // WHY here as well: once asked, agy may have signed out even though the answer was an error or never came.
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

  /**
   * Ask agy whether it is signed in. WHY `session/list`: agy offers no `auth/status` (measured: method not found), answers -32000 to this one
   * when signed out, and unlike `session/new` it leaves no empty conversation in the person's history.
   */
  private check(): Promise<void> {
    this.checking ??= (async () => {
      let client: AgyAcpClient | null = null;
      try {
        client = await this.open();
        await client.initialize();
        await client.list(os.tmpdir());
        // WHY not while a sign-in or sign-out is under way: its own end is newer than what this asked about.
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
    // WHY every rejection: the only thing that can fail before a process exists is finding the program (the manager records that itself).
    return this.deps.open().catch(() => { throw new NotInstalled(); });
  }
}

class NotInstalled extends Error { constructor() { super(AGY_NOT_INSTALLED_MESSAGE); } }
class Unconfirmed extends Error { constructor() { super(AGY_SIGN_OUT_UNCONFIRMED_MESSAGE); } }
class Unsupported extends Error { constructor() { super(AGY_SIGN_OUT_UNSUPPORTED_MESSAGE); } }
