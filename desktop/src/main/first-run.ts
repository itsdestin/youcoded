import fs from 'fs';
import path from 'path';
import os from 'os';
import { EventEmitter } from 'events';
import { log } from './logger';
import { returnToApp } from './headless/host-bridge';
// WHY: first launch and "Sign in again" open Claude's login through the same function (1.3.4 bug:
// two copies of these steps drifted and the newer one broke in the installed app).
import { openClaudeLogin, NO_LOGIN_LINK_MESSAGE } from './claude-sign-in';
import { canRunPrograms } from './headless/host-bridge';
import { claudeBox, claudeBoxSetUp, onClaudeBoxProgress } from './claude-box';
import {
  FirstRunState,
  FirstRunStep,
  INITIAL_PREREQUISITES,
} from '../shared/first-run-types';
import {
  detectNode,
  detectGit,
  detectClaude,
  detectAuth,
  installNode,
  installGit,
  installClaude,
  startOAuthLogin,
  pollAuthStatus,
  submitApiKey,
  checkDiskSpace,
  ensureNode,
} from './prerequisite-installer';
import type { ChatGptAuth } from './providers/chatgpt-auth';
import type { CuratedModel, DownloadProgress } from '../shared/model-manager-types';
import { writeSetupDownload } from './first-run-local';
import { noteMilestone } from './analytics-service';
import { checkInternet } from './network-check';
import { atomicWrite } from './atomic-write';
import { classifyConfigText, readBackupConfig, updateBackupConfig, ConfigDamagedError } from './backup-config';

/** The line under the sign-in buttons when the app's own check says there is no connection (card #236). */
const OFFLINE_SIGN_IN_MESSAGE = 'No internet connection. Connect, then try again.';

// WHY (2026-09-30 one-core R3-3): NativeKeyService moved to shared/first-run-types.ts (the
// first-run:submit-api-key channel row names it); re-exported so existing imports keep working.
import type { NativeKeyService } from '../shared/first-run-types';
export type { NativeKeyService };
const NATIVE_KEY_LABEL: Record<Exclude<NativeKeyService, 'openrouter'>, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  google: 'Google',
};

/**
 * What the native ways into setup reach (first-run local models, 2026-09-14): a
 * key, a model app already running, or a local download. Narrowed so a test can
 * hand in fakes; main.ts passes the real registry, engine and model manager that
 * registerIpcHandlers builds.
 */
export interface FirstRunNativeDeps {
  providers: {
    list(): Promise<Array<{ id: string; type: string; baseUrl?: string }>>;
    upsert(input: { type: any; label: string; baseUrl?: string; enabled: boolean }): Promise<string>;
    setKey(id: string, key: string): Promise<void>;
    remove(id: string): Promise<void>;
    testConnection(id: string, candidateKey?: string): Promise<{ ok: boolean; message: string; verdict?: 'verified' | 'rejected' | 'unchecked' }>;
  };
  engine: { installed(): boolean; install(): Promise<unknown> };
  models: {
    curatedList(): Promise<CuratedModel[]>;
    on(event: 'download-progress', cb: (p: DownloadProgress) => void): unknown;
  };
}

// The slice of ChatGptAuth the wizard drives. Narrowed on purpose: the wizard
// only starts a sign-in and waits for it, so a test can hand in a two-method
// fake instead of the whole account machine (main.ts passes the real one).
export type ChatGptSignInAuth = Pick<ChatGptAuth, 'signIn' | 'waitForSignIn' | 'cancelSignIn'>;
/** The same two verbs of Sign in with OpenRouter (providers/openrouter-oauth.ts). */
export interface OpenRouterSignInAuth {
  signIn(opts?: { timeoutMs?: number }): Promise<boolean>;
  waitForSignIn(): Promise<'signed-in' | 'cancelled' | 'timed-out' | { error: string }>;
  cancelSignIn(): Promise<boolean>;
}

/** The same of this computer's Antigravity account (agy/account.ts), which can also say it is signed in already. */
export interface AntigravitySignInAuth extends OpenRouterSignInAuth {
  status(refresh?: boolean): Promise<{ state: 'signed-in' | 'signed-out' | 'not-installed' | 'unknown' }>;
}

// The wizard's ChatGPT sign-in window (design §9.1, review R2-11): a first
// ChatGPT sign-in on a fresh machine is an email code or 2FA away, and this
// screen has no Cancel — so 5 minutes (Claude's too, since 2026-11-25), not the Settings
// card's 10.
export const CHATGPT_FIRST_RUN_TIMEOUT_MS = 300_000;
// WHY Claude's sign-in now gets the same 5 minutes (Destin, 2026-11-25): a brand-new person may have to make an
// account or wait for an emailed code, and 2 minutes timed them out mid-way ("localhost refused to connect").
export const CLAUDE_FIRST_RUN_TIMEOUT_MS = 300_000;

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

// WHY the env var: this folder lives under the user's HOME, not under
// Electron's userData, so a dev instance and the real installed app share it.
// `scripts/run-dev.sh` shifts userData but cannot shift HOME — so without this
// escape hatch, walking the setup wizard in a dev window overwrites the
// installed app's setup state, and Destin's real app opens on the setup wizard
// at its next launch. The default is unchanged, so existing installs move
// nothing; only a caller that sets YOUCODED_TOOLKIT_STATE_DIR is redirected.
const STATE_DIR = process.env.YOUCODED_TOOLKIT_STATE_DIR
  || path.join(os.homedir(), '.claude', 'toolkit-state');
const STATE_FILE = path.join(STATE_DIR, 'first-run-state.json');
const CONFIG_FILE = path.join(STATE_DIR, 'config.json');

// WHY one queue for both files (backup fixes 2026-11-18): the setup state and the settings file are written
// from many places, several in a row. Each write goes through a temp file and a rename (a crash can no longer
// leave a cut-off file that restarts setup on a working install), and this chain keeps them in the order they
// were asked, so a slow older write can never land on top of a newer one.
let firstRunWriteChain: Promise<void> = Promise.resolve();
function queueFirstRunWrite(job: () => Promise<void>): Promise<void> {
  const next = firstRunWriteChain.then(job, job);
  firstRunWriteChain = next.catch(() => {}); // benign: the caller awaits `next` and sees the failure; the chain only keeps the order
  return next;
}
/** Resolves once every write asked so far has finished (tests, and a clean quit). */
export function flushFirstRunWrites(): Promise<void> {
  return firstRunWriteChain;
}

/** The wizard's state folder — also where first-run-local keeps the record of
 *  the download setup finished on, so it follows the same dev-instance redirect. */
export function firstRunStateDir(): string {
  return STATE_DIR;
}

/**
 * Write `setup_completed: true` into the wizard's config file, merging into
 * whatever is already there.
 *
 * WHY it exists: `isFirstRun()` answers "show the setup wizard from scratch?"
 * and it says yes unless this flag is set OR the state file happens to sit at
 * COMPLETE. Anything that moves the state file off COMPLETE on an install that
 * already works — the launch-time "sign in again" nudge, the skip button —
 * must set this flag first, or the NEXT launch treats a months-old install as
 * a brand-new machine and re-runs the Node/Git/Claude installers.
 */
/** Repair the settings file if it is damaged (see backup-config.ts). Called once at launch, before isFirstRun. */
export async function healBackupConfig(): Promise<void> {
  // benign: a failed repair leaves the file as it was, and the first-run check right after still answers from it
  try { await readBackupConfig(CONFIG_FILE); } catch { /* the first-run check below still answers */ }
}

export function markSetupCompleted(): Promise<void> {
  // WHY queued + atomic (backup fixes 2026-11-18): this file also holds the saved backup destinations
  // (storage_backends). It was written with a plain writeFileSync, so a crash mid-write left a cut-off file,
  // and a file that could not be PARSED was treated as "no config yet" and replaced by {setup_completed:true}
  // — silently wiping every backup destination. Now: only a MISSING file means "empty"; any other read or
  // parse failure leaves the file exactly as it is; the write goes through a temp file and a rename.
  return queueFirstRunWrite(async () => {
    try {
      // WHY the shared owner (B-2): backup-config.ts decides what "damaged" means for this file, repairs it from the
      // last saved copy when it can, and refuses (writing nothing) when it cannot — the flag is then simply not recorded.
      await updateBackupConfig(CONFIG_FILE, (config) => { config.setup_completed = true; });
    } catch (err) {
      log('WARN', 'first-run', err instanceof ConfigDamagedError
        ? 'Settings file damaged and not repairable — left untouched, setup_completed not written'
        : 'Failed to mark setup completed', { error: String(err) });
    }
  });
}

/**
 * "Can this install actually start a session?" — the launch-time check that
 * decides whether an established install is dropped back onto the sign-in
 * screen (design 2026-09-05 §5, review R3-2).
 *
 * WHY it is a separate, injectable function rather than three `||`s inside
 * main.ts: this branch removed the wizard's Skip link, so answering `false`
 * locks the user out of their own app until they sign in — and the answer has
 * to be right for FIVE kinds of install, not just Claude's. Kept out here it
 * can be tested with all three inputs faked; inside main.ts it could not be
 * tested at all, and a silent revert to the Claude-only question would lock a
 * ChatGPT-only install out on every launch with nothing green on the screen.
 *
 * ORDER IS LOAD-BEARING: the local reads first, the `claude auth status`
 * subprocess last, so a signed-in ChatGPT account never pays for a spawn.
 */
export async function setupIsUsable(io: {
  /** Signed in to a ChatGPT plan. Read straight off ChatGptAuth (not the
   *  provider registry) so the kill switch, which removes the registry row,
   *  cannot lock a ChatGPT-only install out either. */
  isSignedIn: () => boolean;
  /** Any `ready` provider row — an OpenRouter key, a local model, etc. */
  hasUsableProvider: () => Promise<boolean>;
  /** Antigravity was signed in when the app last heard. Reads our own file: agy is never started to decide a launch. */
  antigravitySignedInLastTime: () => Promise<boolean>;
  /** `claude auth status`. Reports not-installed on any throw. */
  detectAuth: () => Promise<{ installed: boolean }>;
}): Promise<boolean> {
  if (io.isSignedIn()) return true;
  if (await io.hasUsableProvider()) return true;
  // WHY before Claude's: it is one small file read, and Claude's answer costs a program start.
  if (await io.antigravitySignedInLastTime()) return true;
  return (await io.detectAuth()).installed;
}

// ---------------------------------------------------------------------------
// FirstRunManager
// ---------------------------------------------------------------------------

export class FirstRunManager extends EventEmitter {
  private state: FirstRunState;
  private running = false;
  // WHY (Destin, 2026-10-03 VM test): once a sign-in button was pressed there was no way back —
  // the wait screen had no Cancel, so changing your mind meant restarting the app. cancelAuth()
  // bumps authRound so a sign-in that finishes, fails or times out after being cancelled is
  // ignored, and stops whatever is still waiting (the browser round, or Claude's login process).
  private authRound = 0;
  private activeSignIn: { cancelSignIn(): Promise<boolean> } | null = null;
  private stopOAuth: (() => void) | null = null;
  /** Test hook (card #236): the app's own online check. */
  checkInternet: () => Promise<boolean> = checkInternet;

  /** WHY (card #236): before a sign-in opens a browser or spawns anything, ask whether this computer is
   *  online. Offline puts the buttons back with the amber "No internet" line (`lastErrorOffline`) instead of a
   *  spinner that can only time out. Returns true when it stopped the sign-in. A check that cannot say
   *  counts as online (never invent a problem). */
  private async stoppedForNoInternet(round: number): Promise<boolean> {
    // WHY the caller has already put the waiting screen up (review F7): a slow-failing network took up
    // to 5 s with nothing on screen. And after the wait, a Cancel pressed meanwhile (authRound moved
    // on) must win: the screen is already back on the buttons, so we neither write offline state nor
    // let the caller carry on to open the browser.
    const online = await this.checkInternet().catch(() => true);
    if (round !== this.authRound) return true;
    if (online) return false;
    this.updatePrereq('auth', { status: 'waiting' });
    this.updateState({ authMode: 'none', lastError: OFFLINE_SIGN_IN_MESSAGE, lastErrorOffline: true });
    log('INFO', 'first-run', 'Sign-in not started: no internet connection');
    this.noteSetupFailure('internet');
    return true;
  }

  /**
   * Returns true if this is the first run (setup not yet completed).
   * Reads CONFIG_FILE; returns true if `setup_completed !== true` or file
   * doesn't exist.
   */
  static isFirstRun(): boolean {
    // If the first-run state machine already reached COMPLETE, skip
    try {
      const state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      if (state.currentStep === 'COMPLETE') return false;
    } catch { /* no state file = fresh */ }

    // Check if the wizard has written setup_completed
    // Same meaning of "damaged" as everything else that reads this file (backup-config.ts); startup repairs it first
    // (healBackupConfig) so a damaged file with a saved copy is not mistaken for a fresh install.
    try {
      const c = classifyConfigText(fs.readFileSync(CONFIG_FILE, 'utf8'));
      return !(c.kind === 'ok' && c.config.setup_completed === true);
    } catch {
      return true;
    }
  }

  constructor() {
    super();
    this.state = this.loadState();
  }

  /** Returns a shallow copy of the current state. */
  getState(): FirstRunState {
    return { ...this.state };
  }

  // -------------------------------------------------------------------------
  // Main entry point
  // -------------------------------------------------------------------------

  /** Start (or resume) the first-run flow. */
  async run(): Promise<void> {
    // Re-entrancy guard. run() auto-fires on launch AND is reachable from the
    // "Try again" button (retry() → run()). Without this guard, a retry click
    // landing while the auto-run is mid-install spawns a SECOND installClaude(),
    // and the two native installers race on the same ~/.claude/downloads file →
    // "being used by another process". The `running` flag existed but was never
    // checked; this is the fix. (Root cause from a real failed install, 2026-05-30.)
    if (this.running) {
      log('INFO', 'first-run', 'run() ignored — flow already in progress');
      return;
    }
    this.running = true;
    // Clear a stale error from a prior attempt so the renderer doesn't render a
    // live (lastError-gated) "Try again" button while this run is already
    // installing — second line of defense against the concurrent-install race.
    if (this.state.lastError) this.updateState({ lastError: undefined });
    try {
      // Check disk space first
      const disk = checkDiskSpace();
      if (!disk.sufficient) {
        this.updateState({
          lastError: `Insufficient disk space: ${disk.availableMB} MB available (need >= 500 MB)`,
        });
        this.noteSetupFailure('disk');
        this.running = false;
        return;
      }

      // If resuming at an interactive step (e.g., after app restart), re-run
      // detection to get accurate state rather than blindly replaying. Auth mode
      // is reset so the user sees the login button again instead of stale text.
      // LAUNCH_WIZARD is NOT re-detected — it means all prereqs already passed.
      // runStep('LAUNCH_WIZARD') emits the event and advances to COMPLETE.
      const step = this.state.currentStep;
      // WHY the string cast: the Windows Developer Mode step was removed
      // (2026-10-02 — nothing in the app makes symbolic links since the toolkit
      // download went away), but a state file saved by an older build can still
      // be parked on it. Re-detecting moves that user straight on to sign-in.
      if (step === 'AUTHENTICATE' || (step as string) === 'ENABLE_DEVELOPER_MODE') {
        this.state.authMode = 'none';
        this.state.lastError = undefined;
        this.state.lastErrorOffline = undefined; // card #236: goes with lastError
        await this.detectAll();
      } else {
        await this.runStep(step);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log('ERROR', 'first-run', 'Unexpected error in run()', { error: msg });
      this.updateState({ lastError: msg });
      this.noteSetupFailure('error');
    } finally {
      this.running = false;
    }
  }

  // -------------------------------------------------------------------------
  // Step dispatcher
  // -------------------------------------------------------------------------

  private async runStep(step: FirstRunStep): Promise<void> {
    switch (step) {
      case 'DETECT_PREREQUISITES':
        await this.detectAll();
        break;
      case 'INSTALL_PREREQUISITES':
        await this.installMissing();
        break;
      case 'AUTHENTICATE':
        this.updateState({ statusMessage: 'Sign in to continue' });
        this.updatePrereq('auth', { status: 'waiting' });
        break;
      case 'LAUNCH_WIZARD':
        this.updateState({ statusMessage: 'Launching setup wizard...' });
        this.emit('launch-wizard');
        // Mark first-run as complete so the next app launch skips straight to normal mode.
        // The setup wizard handles the rest (config.json setup_completed is written by the wizard).
        this.advanceTo('COMPLETE');
        break;
      case 'COMPLETE':
        // no-op
        break;
    }
  }

  // -------------------------------------------------------------------------
  // Detection
  // -------------------------------------------------------------------------

  private async detectAll(): Promise<void> {
    // Node
    this.updatePrereq('node', { status: 'checking' });
    const nodeResult = await detectNode();
    this.updatePrereq('node', {
      status: nodeResult.installed ? 'installed' : 'waiting',
      version: nodeResult.version,
    });

    // Git
    this.updatePrereq('git', { status: 'checking' });
    const gitResult = await detectGit();
    this.updatePrereq('git', {
      status: gitResult.installed ? 'installed' : 'waiting',
      version: gitResult.version,
    });

    // Claude Code
    const box = claudeBox();
    if (box) {
      // WHY nothing starts here on a phone that never set Claude Code up (Destin, 2026-12-13: "download when
      // clicking log in with claude", replacing the 2026-12-12 "start it early"): the box's first start downloads
      // Claude Code (about 110-200 MB), and a person choosing ChatGPT or a key should never pay for it. "Log in with
      // Claude" starts it (installClaude), behind the card's "Installing Claude Code…".
      // WHY the sign-in check, once set up (fresh review F3): a setup that resumes at sign-in after a restart re-runs
      // this detection, and the box may already be signed in. Once the box is up, ask it; if it is signed in, mark
      // sign-in done (setup then skips the step) or, if setup is already waiting on the sign-in screen with no login
      // under way, finish it the way a completed login does.
      void claudeBoxSetUp()
        .then((before) => { if (!before) throw new Error('not set up'); return box.ensure(); })
        .then(() => detectAuth())
        .then((auth) => {
          if (!auth.installed || this.state.authComplete) return;
          this.updatePrereq('auth', { status: 'installed' });
          this.updateState({ authComplete: true });
          if (this.state.currentStep === 'AUTHENTICATE' && this.state.authMode === 'none') {
            log('INFO', 'first-run', 'Box already signed in: finishing setup');
            this.advanceTo('LAUNCH_WIZARD');
            this.updateState({ statusMessage: 'Launching setup wizard...' });
            this.emit('launch-wizard');
            this.advanceTo('COMPLETE');
          }
        })
        .catch(() => { /* benign: not set up yet (nothing to ask), or register.ts logged a failed start and the next ask tries again */ });
      this.updatePrereq('claude', { status: 'waiting' });
    } else {
      this.updatePrereq('claude', { status: 'checking' });
      const claudeResult = await detectClaude();
      this.updatePrereq('claude', {
        status: claudeResult.installed ? 'installed' : 'waiting',
        version: claudeResult.version,
      });

      // Auth
      const authResult = await detectAuth();
      if (authResult.installed) {
        this.updatePrereq('auth', { status: 'installed' });
        this.updateState({ authComplete: true });
      }
    }

    log('INFO', 'first-run', 'Detection complete');

    // Advance to installation step
    this.advanceTo('INSTALL_PREREQUISITES');
    await this.runStep('INSTALL_PREREQUISITES');
  }

  // -------------------------------------------------------------------------
  // Installation
  // -------------------------------------------------------------------------

  private async installMissing(): Promise<void> {
    const installable: Array<{
      name: string;
      install: () => Promise<{ success: boolean; error?: string }>;
      detect: () => Promise<{ installed: boolean; version?: string }>;
      label: string;
    }> = [
      // WHY Node only for an already-signed-in Claude Code user (Destin,
      // 2026-10-02): Node runs Claude Code and Terminal sessions and nothing
      // else, so everyone else gets it on demand — at "Log in with Claude"
      // (handleOAuthLogin), Install Claude Code in Settings, or the first
      // Claude Code / Terminal session (ensureNode). A machine already signed in
      // to Claude Code skips the sign-in step, so it gets Node here instead.
      ...(this.state.authComplete
        ? [{ name: 'node', install: installNode, detect: detectNode, label: 'Node.js' }]
        : []),
      { name: 'git', install: installGit, detect: detectGit, label: 'Git' },
      // WHY no Claude Code here (first-run local models, Q-5/F-4, Destin
      // 2026-09-14): it installs only when someone presses "Log in with Claude"
      // (handleOAuthLogin) or Install Claude Code in Settings. A local, ChatGPT or
      // API-key user never waits for it. Git stays for everyone (Destin,
      // 2026-10-02): built-in skills, syncing and the Git panel need it.
    ];

    // WHY (2026-11-25, iPhone app): an iPhone cannot install or run Git, Node or Claude Code at all, so there is
    // nothing to install and nothing to wait for; setup goes straight on to choosing an assistant.
    if (!canRunPrograms()) installable.length = 0;

    for (const { name, install, detect, label } of installable) {
      const prereq = this.state.prerequisites.find((p) => p.name === name);
      if (prereq?.status === 'installed') continue;

      // Re-detect before installing. The prerequisite may have appeared on
      // disk since detectAll() ran — the user installed it manually, or a
      // previous attempt partially succeeded. Without this, a retry blindly
      // re-runs install() and can fail again even though the tool is now
      // present. (This is exactly how a Linux user got permanently stuck on
      // the setup screen: installNode() had no Linux branch, so every retry
      // re-failed even after Node was installed out-of-band.)
      const preCheck = await detect();
      if (preCheck.installed) {
        this.updatePrereq(name, { status: 'installed', version: preCheck.version });
        log('INFO', 'first-run', `${label} already present — skipping install`);
        continue;
      }

      this.updatePrereq(name, { status: 'installing' });
      this.updateState({
        statusMessage: `Installing ${label}...`,
      });

      const result = await install();

      if (result.success) {
        // Re-detect to capture version
        const detection = await detect();
        this.updatePrereq(name, {
          status: 'installed',
          version: detection.version,
        });
        log('INFO', 'first-run', `${label} installed successfully`);
      } else {
        this.updatePrereq(name, {
          status: 'failed',
          error: result.error,
        });
        this.updateState({
          lastError: `Failed to install ${label}: ${result.error}`,
        });
        log('ERROR', 'first-run', `${label} installation failed`, {
          error: result.error,
        });
        return; // Stop on failure
      }
    }

    // Claude Code (and, for most people, Node) was not installed above; mark
    // them so progress can reach the end and the checklist does not wait on
    // them (FirstRunView hides skipped rows).
    for (const name of canRunPrograms() ? ['claude', 'node'] : ['claude', 'node', 'git']) {
      const p = this.state.prerequisites.find((q) => q.name === name);
      if (p && p.status !== 'installed') this.updatePrereq(name, { status: 'skipped' });
    }

    // All installable prerequisites are now installed — advance to next step.
    // cloneToolkit() was removed: the app bundles its own hooks via install-hooks.js;
    // legacy clones are cleaned up by legacy-cleanup.ts on first launch after upgrade.
    if (!this.state.authComplete) {
      this.advanceTo('AUTHENTICATE');
      this.updateState({ statusMessage: 'Sign in to continue' });
      this.updatePrereq('auth', { status: 'waiting' });
    } else {
      this.advanceTo('LAUNCH_WIZARD');
      this.updateState({ statusMessage: 'Launching setup wizard...' });
      this.emit('launch-wizard');
      this.advanceTo('COMPLETE');
    }
  }

  // -------------------------------------------------------------------------
  // Authentication (IPC handlers)
  // -------------------------------------------------------------------------

  /** Called from IPC when the user chooses OAuth login. */
  async handleOAuthLogin(): Promise<{ url: string | null }> {
    const round = ++this.authRound;
    this.noteSetupChoice('claude');
    this.updateState({ authMode: 'oauth', statusMessage: 'Waiting for you to log in...', lastError: undefined });
    this.updatePrereq('auth', { status: 'installing' });
    if (await this.stoppedForNoInternet(round)) return { url: null };

    // Node first (2026-10-02): Claude Code sessions run through it, and this
    // click is the moment a person has chosen Claude Code. The card's
    // "Installing Claude Code…" covers both — the 'claude' row is what it reads.
    // WHY skipped with a box (iPhone, Destin 2026-12-13: the card "flickers around a bit"): the phone itself has no
    // Node to find, so this always read "not installed" and flashed "Installing Claude Code…" for a moment on every
    // press, although Node lives in the box and ensureNode() has nothing to do there.
    const node = claudeBox() ? { installed: true } : await detectNode();
    if (!node.installed) {
      this.updatePrereq('claude', { status: 'installing' });
      this.updatePrereq('node', { status: 'installing' });
      this.updateState({ statusMessage: 'Installing Node.js...' });
      const nodeResult = await ensureNode();
      if (!nodeResult.success) {
        this.updatePrereq('node', { status: 'failed', error: nodeResult.error });
        this.updatePrereq('claude', { status: 'skipped' });
        this.updatePrereq('auth', { status: 'waiting' });
        this.updateState({ authMode: 'none', lastError: `Failed to install Node.js, which Claude Code needs: ${nodeResult.error}` });
        log('ERROR', 'first-run', 'Node.js install failed', { error: nodeResult.error });
        return { url: null };
      }
      const nodeNow = await detectNode();
      this.updatePrereq('node', { status: 'installed', version: nodeNow.version });
    }

    // First-run local models (S-1): Claude Code installs HERE, after the click,
    // not for everyone before the sign-in screen. The card shows this install
    // while the 'claude' row is installing.
    const present = await detectClaude();
    // The Node step above may have set this row to installing for the card.
    if (present.installed) this.updatePrereq('claude', { status: 'installed', version: present.version });
    if (!present.installed) {
      this.updatePrereq('claude', { status: 'installing' });
      this.updateState({ statusMessage: 'Installing Claude Code...' });
      // iPhone: the box's first start reports its stage and download share, shown on the card (Destin picked the
      // design on deck claude-install-progress, 2026-12-13). Nothing reports it elsewhere, so the card's spinner line
      // stays as it was there. Throttled to the page's own once-a-second pace.
      // WHY straight to the screen, not updateState: a passing progress figure is not worth saving, and updateState
      // writes the setup file synchronously (performance rule 1) once a second for the whole download.
      const stopProgress = onClaudeBoxProgress((p) => { this.state.claudeInstall = p; this.emitState(); });
      let installed: Awaited<ReturnType<typeof installClaude>>;
      try { installed = await installClaude(); } finally { stopProgress(); this.state.claudeInstall = undefined; }
      if (!installed.success) {
        this.updatePrereq('claude', { status: 'failed', error: installed.error });
        this.updatePrereq('auth', { status: 'waiting' });
        this.updateState({ authMode: 'none', lastError: `Failed to install Claude Code: ${installed.error}` });
        log('ERROR', 'first-run', 'Claude Code install failed', { error: installed.error });
        return { url: null };
      }
      const detection = await detectClaude();
      this.updatePrereq('claude', { status: 'installed', version: detection.version });
    }
    // Cancelled while Claude Code was installing: keep the install, skip the login.
    if (round !== this.authRound) return { url: null };

    // Spawn the login process — it prints the auth URL then waits for the browser callback.
    // openClaudeLogin waits until the link appears (or gives up) and ends the process when none came.
    // WHY stopOAuth is set inside start, before the wait: the wait screen's Cancel must end the
    // process during the link wait too (a lingering login holds the browser-callback port a retry needs).
    const oauth = await openClaudeLogin(() => {
      const l = startOAuthLogin();
      this.stopOAuth = () => l.kill();
      return l;
    });
    if (round !== this.authRound) { oauth?.kill(); return { url: null }; } // cancelled while waiting
    const url = oauth?.url ?? null;

    if (!oauth || !url) {
      this.stopOAuth = null; // openClaudeLogin already ended the process
      this.updateState({ lastError: NO_LOGIN_LINK_MESSAGE });
      this.noteSetupFailure('claudenolink');
      this.updatePrereq('auth', { status: 'failed', error: 'No login URL' });
      return { url: null };
    }

    log('INFO', 'first-run', 'OAuth URL captured, polling for auth completion');

    // Return the URL to the caller so it can open it via shell.openExternal()
    // Then poll in the background for auth completion
    void pollAuthStatus(CLAUDE_FIRST_RUN_TIMEOUT_MS, 2000).then((success) => {
      oauth.kill();
      if (round !== this.authRound) return; // cancelled meanwhile — the buttons are already back
      this.stopOAuth = null;
      if (success) {
        this.updateState({ authComplete: true });
        this.updatePrereq('auth', { status: 'installed' });
        log('INFO', 'first-run', 'OAuth login succeeded');
        returnToApp(); // WHY: on the phone, bring YouCoded back from the browser (no-op on desktop)
        this.advanceTo('LAUNCH_WIZARD');
        this.updateState({ statusMessage: 'Launching setup wizard...' });
        this.emit('launch-wizard');
        this.advanceTo('COMPLETE');
      } else {
        // WHY closed (iPhone, 2026-12-13): the sign-in page stayed open after the wait ran out; finishing it there
        // sent the browser back to a phone address nothing listened on any more ("Safari can't open the page").
        returnToApp();
        this.updateState({ authMode: 'none', lastError: 'Login timed out. Try again?' });
        this.noteSetupFailure('claudetimeout');
        this.updatePrereq('auth', { status: 'failed', error: 'Timed out' });
      }
    }).catch((err: unknown) => {
      // The poll itself failed (not "auth didn't complete"). Report the real
      // reason rather than leaving the user on a spinner — and never let it
      // escape as an unhandled rejection during first-run.
      oauth.kill();
      if (round !== this.authRound) return;
      const detail = err instanceof Error ? err.message : String(err);
      log('ERROR', 'first-run', 'OAuth poll failed', { detail });
      this.updateState({ authMode: 'none', lastError: `Login check failed: ${detail}` });
      this.noteSetupFailure('claudecheck');
      this.updatePrereq('auth', { status: 'failed', error: detail });
    });

    return { url };
  }

  /** Called from IPC when the user submits an API key. */
  async handleApiKeySubmit(key: string): Promise<void> {
    this.updateState({ authMode: 'apikey' });
    this.noteSetupChoice('key');

    const result = await submitApiKey(key);
    if (result.success) {
      this.updateState({ authComplete: true });
      this.updatePrereq('auth', { status: 'installed' });
      log('INFO', 'first-run', 'API key authentication succeeded');
      this.advanceTo('LAUNCH_WIZARD');
      this.updateState({ statusMessage: 'Launching setup wizard...' });
      this.emit('launch-wizard');
      this.advanceTo('COMPLETE');
    } else {
      this.updateState({
        lastError: `API key authentication failed: ${result.error}`,
      });
      this.noteSetupFailure('keyclaude');
      this.updatePrereq('auth', { status: 'failed', error: result.error });
    }
  }

  // -------------------------------------------------------------------------
  // Native ways in (first-run local models, 2026-09-14)
  // -------------------------------------------------------------------------

  /** The finish every native way in shares: signed in, remember the provider the
   *  renderer should make the new-session default, open the app. */
  private finishNativeSetup(fields: Partial<FirstRunState>): void {
    this.updateState({ ...fields, authComplete: true, lastError: undefined });
    this.updatePrereq('auth', { status: 'installed' });
    this.advanceTo('LAUNCH_WIZARD');
    this.updateState({ statusMessage: 'Launching setup wizard...' });
    this.emit('launch-wizard');
    this.advanceTo('COMPLETE');
  }

  /** "Use an API key" with a named service (F-1/F-2): the key goes to YouCoded's
   *  own assistant — the built-in OpenRouter row, or a direct-key provider row —
   *  and is tested before setup finishes. Claude Code is not involved.
   *  WHY no failed 'auth' row on a bad key: that would offer "Try again", which
   *  re-runs the whole install pass; the key page stays open with the error. */
  async handleNativeApiKey(key: string, service: NativeKeyService, deps: FirstRunNativeDeps): Promise<void> {
    this.updateState({ authMode: 'apikey', lastError: undefined });
    this.noteSetupChoice('key');
    if (!['anthropic', 'openai', 'google', 'openrouter'].includes(service)) {
      this.updateState({ lastError: 'That kind of key is not supported here.' });
      this.noteSetupFailure('keyunsupported');
      return;
    }
    try {
      let id = 'openrouter';
      if (service !== 'openrouter') {
        const existing = (await deps.providers.list()).find((p) => p.type === service);
        id = existing?.id ?? await deps.providers.upsert({ type: service, label: NATIVE_KEY_LABEL[service], enabled: true });
      }
      if (service === 'openrouter') {
        // Check the key BEFORE saving it (connection-trust §3.2): a key
        // OpenRouter refuses never lands, and one it can't be reached to check
        // is saved and setup continues — an offline first run must not strand
        // the user. Settings then reads "not checked yet" until a check lands.
        const check = await deps.providers.testConnection(id, key.trim());
        if (check.verdict === 'rejected' || (!check.ok && check.verdict !== 'unchecked')) {
          this.updateState({ lastError: check.message });
          // Card #374: refused by the service vs could not be checked at all.
          this.noteSetupFailure(check.verdict === 'rejected' ? 'keyrejected' : 'keycheckfailed');
          return;
        }
        await deps.providers.setKey(id, key.trim());
      } else {
        await deps.providers.setKey(id, key.trim());
        const check = await deps.providers.testConnection(id);
        if (!check.ok) {
          this.updateState({ lastError: `Couldn't verify the key: ${check.message}` });
          this.noteSetupFailure('keyunverified');
          return;
        }
      }
      log('INFO', 'first-run', 'API key setup succeeded', { service });
      this.finishNativeSetup({ setupProvider: id });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      log('ERROR', 'first-run', 'API key setup failed', { service, detail });
      this.updateState({ lastError: `Couldn't save the key: ${detail}` });
      this.noteSetupFailure('keysave');
    }
  }

  /** "Use an app on this computer": add the app as an OpenAI-compatible provider,
   *  check it answers, then finish. The answer goes back to the screen, which
   *  shows the failure in place — and a provider that never answered is removed
   *  again, so a typo does not leave a dead entry in Settings. */
  async handleConnectLocalApp(baseUrl: string, name: string, deps: FirstRunNativeDeps): Promise<{ ok: boolean; message?: string }> {
    const url = String(baseUrl ?? '').trim();
    const label = /^https?:\/\//i.test(name) ? 'Local endpoint' : name;
    let id: string | null = null;
    let created = false;
    this.noteSetupChoice('local');
    try {
      const existing = (await deps.providers.list()).find((p) => p.type === 'openai-compatible' && p.baseUrl === url);
      if (existing) id = existing.id;
      else { id = await deps.providers.upsert({ type: 'openai-compatible', label, baseUrl: url, enabled: true }); created = true; }
      const check = await deps.providers.testConnection(id);
      if (!check.ok) {
        if (created) await deps.providers.remove(id).catch(() => { /* best effort */ });
        this.noteSetupFailure('localnoanswer');
        return { ok: false, message: `Couldn't connect to ${label}: ${check.message}` };
      }
      log('INFO', 'first-run', 'Connected to a local model app', { label });
      this.finishNativeSetup({ authMode: 'local', setupProvider: id });
      return { ok: true };
    } catch (err) {
      if (id && created) await deps.providers.remove(id).catch(() => { /* best effort */ });
      const detail = err instanceof Error ? err.message : String(err);
      this.noteSetupFailure('localerror');
      return { ok: false, message: `Couldn't connect to ${label}: ${detail}` };
    }
  }

  private setupDownloadClaimed = false;

  /** A download started from the local setup card finishes setup (Q-2/Q-4): the
   *  app opens at once and keeps downloading, the band above the message box
   *  reports it (the record written here), and the model runner installs in the
   *  background if it is not there yet. Only while the sign-in step is showing,
   *  and only the first download. */
  async handleSetupDownloadProgress(p: DownloadProgress, deps: FirstRunNativeDeps): Promise<void> {
    if (this.setupDownloadClaimed || this.state.currentStep !== 'AUTHENTICATE' || p.state !== 'downloading') return;
    this.setupDownloadClaimed = true;
    this.noteSetupChoice('download');
    let label = p.repo.split('/').pop() ?? p.repo;
    try {
      const curated = (await deps.models.curatedList()).find((m) => m.hfRepo === p.repo);
      if (curated) label = curated.label;
    } catch { /* the repo name is a fine label */ }
    try {
      writeSetupDownload(STATE_DIR, { repo: p.repo, quant: p.quant, label, startedAt: Date.now() });
    } catch (err) {
      log('WARN', 'first-run', 'Could not record the setup download', { error: String(err) });
    }
    if (!deps.engine.installed()) {
      void deps.engine.install().catch((err) => log('WARN', 'first-run', 'Model runner install failed', { error: String(err) }));
    }
    log('INFO', 'first-run', 'Local model download started — finishing setup', { repo: p.repo, quant: p.quant });
    this.finishNativeSetup({ authMode: 'local', setupProvider: 'local' });
  }

  /** Called from IPC when the user chooses "Log in with ChatGPT" (design §5).
   *  Opens the browser through ChatGptAuth, then waits for OpenAI's callback,
   *  a timeout or an error. Never sees a token: the account machine stores it,
   *  this only learns the outcome word. */
  async handleChatGptLogin(auth: ChatGptSignInAuth): Promise<void> {
    const round = ++this.authRound;
    // WHY lastError cleared (iPhone sweep F-6): a rejected OpenRouter key's red line stayed on screen after going back and
    // choosing ChatGPT — the other sign-ins already clear it when they start (lines above/below).
    this.noteSetupChoice('chatgpt');
    this.updateState({ authMode: 'chatgpt', statusMessage: 'Waiting for you to sign in…', lastError: undefined });
    this.updatePrereq('auth', { status: 'installing' });
    if (await this.stoppedForNoInternet(round)) return;

    // signIn() THROWS for two verified causes — the keychain is unavailable, or
    // another program holds port 1455. Both first-run IPC handlers in main.ts
    // swallow throws, so without this catch the button would silently do
    // nothing (review R3-3). The thrown sentence is shown verbatim: it is the
    // account machine's own accurate text, never a guess.
    try {
      await auth.signIn({ timeoutMs: CHATGPT_FIRST_RUN_TIMEOUT_MS });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      log('ERROR', 'first-run', 'ChatGPT sign-in could not start', { detail });
      this.noteSetupFailure('chatgptstart');
      this.updateState({ authMode: 'none', lastError: detail });
      this.updatePrereq('auth', { status: 'failed', error: detail });
      return;
    }

    log('INFO', 'first-run', 'ChatGPT sign-in page opened, waiting for the callback');
    this.activeSignIn = auth;
    const outcome = await auth.waitForSignIn();
    if (round !== this.authRound) return; // the person pressed Cancel; the buttons are already back
    this.activeSignIn = null;

    if (outcome === 'signed-in') {
      // Same closing moves as handleOAuthLogin's success path. authMode stays
      // 'chatgpt' on purpose: the renderer's completion path reads it to make
      // the next new session default to the ChatGPT plan (design §5).
      // lastError is cleared here: a failed first attempt (a timeout, or the
      // OpenRouter "not built yet" line) must not leave its red message on
      // screen under a sign-in that then worked.
      this.updateState({ authComplete: true, lastError: undefined });
      this.updatePrereq('auth', { status: 'installed' });
      log('INFO', 'first-run', 'ChatGPT sign-in succeeded');
      this.advanceTo('LAUNCH_WIZARD');
      this.updateState({ statusMessage: 'Launching setup wizard...' });
      this.emit('launch-wizard');
      this.advanceTo('COMPLETE');
      return;
    }

    // Every other outcome puts the three buttons back with one line under
    // them. The { error } text is the account machine's own (OpenAI's
    // error_description or the store's message) — shown as-is.
    const lastError =
      outcome === 'timed-out' ? 'Sign-in timed out. Try again?'
      : outcome === 'cancelled' ? 'Sign-in was cancelled.'
      : outcome.error;
    const reason =
      outcome === 'timed-out' ? 'Timed out'
      : outcome === 'cancelled' ? 'Cancelled'
      : outcome.error;
    log('WARN', 'first-run', 'ChatGPT sign-in did not complete', { reason });
    this.noteSetupFailure(outcome === 'timed-out' ? 'chatgpttimeout' : outcome === 'cancelled' ? 'cancelled' : 'chatgpterror');
    this.updateState({ authMode: 'none', lastError });
    this.updatePrereq('auth', { status: 'failed', error: reason });
  }

  /** "Log in with OpenRouter" (connection-trust design §3.5). Opens the
   *  browser, waits for OpenRouter to hand back a key — which the sign-in
   *  checks and saves itself — then finishes setup on OpenRouter. Never sees
   *  the key. Replaced the "coming in a later update" line (2026-09-18). */
  async handleOpenRouterLogin(auth: OpenRouterSignInAuth): Promise<void> {
    const round = ++this.authRound;
    this.noteSetupChoice('openrouter');
    this.updateState({ authMode: 'openrouter', statusMessage: 'Waiting for you to sign in…', lastError: undefined });
    if (await this.stoppedForNoInternet(round)) return;
    // setupProvider makes OpenRouter the default for new sessions
    // (FirstRunView reads it on completion), like the API-key path.
    await this.browserRound(round, 'openrouter', 'OpenRouter', auth, { authMode: 'openrouter', setupProvider: 'openrouter' });
  }

  /** "Log in with Google Antigravity" / "Use Antigravity". Antigravity keeps its own sign-in, so one made earlier (or in a terminal) finishes setup
   *  at once; otherwise it opens Google's page itself and this waits. Never sees a token. */
  async handleAntigravityLogin(auth: AntigravitySignInAuth): Promise<void> {
    const round = ++this.authRound;
    this.noteSetupChoice('antigravity'); // WHY: card #374 records every way in; Antigravity is one of them.
    this.updateState({ authMode: 'antigravity', statusMessage: 'Waiting for you to sign in…', lastError: undefined });
    const finished = { authMode: 'antigravity' as const };
    if ((await auth.status()).state === 'signed-in') { if (round === this.authRound) this.finishNativeSetup(finished); return; }
    if (await this.stoppedForNoInternet(round)) return;
    // WHY asked once more: the screen may not have heard yet that this computer is signed in, and a second sign-in page would be for nothing.
    const now = await auth.status(true);
    if (round !== this.authRound) return; // the person pressed Cancel meanwhile
    if (now.state === 'signed-in') { this.finishNativeSetup(finished); return; }
    await this.browserRound(round, 'antigravity', 'Antigravity', auth, finished);
  }

  /** One browser sign-in from the welcome screen: open it, wait for its end, then finish setup or put the buttons back with one line. */
  private async browserRound(round: number, step: 'openrouter' | 'antigravity', name: string, auth: OpenRouterSignInAuth, finished: Partial<FirstRunState>): Promise<void> {
    // WHY before the page is open: Antigravity takes a moment to open it, and a Cancel in that moment must stop it too.
    this.activeSignIn = auth;
    try {
      await auth.signIn({ timeoutMs: CHATGPT_FIRST_RUN_TIMEOUT_MS });
    } catch (err) {
      if (round !== this.authRound) return;
      this.activeSignIn = null;
      const detail = err instanceof Error ? err.message : String(err);
      log('ERROR', 'first-run', `${name} sign-in could not start`, { detail });
      this.updateState({ authMode: 'none', lastError: detail });
      // WHY per-way words (card #374, master): openrouterstart / antigravitystart, so the two sign-ins are told apart.
      this.noteSetupFailure(`${step}start`);
      return;
    }
    const outcome = await auth.waitForSignIn();
    if (round !== this.authRound) return; // the person pressed Cancel; the buttons are already back
    this.activeSignIn = null;
    if (outcome === 'signed-in') {
      log('INFO', 'first-run', `${name} sign-in succeeded`);
      this.finishNativeSetup(finished);
      return;
    }
    // No failed 'auth' row, same reason as handleNativeApiKey: that would offer
    // "Try again", which re-runs the whole install pass. The buttons come back
    // with one line under them.
    const lastError =
      outcome === 'timed-out' ? 'Sign-in timed out. Try again?'
      : outcome === 'cancelled' ? 'Sign-in was cancelled.'
      : outcome.error;
    log('WARN', 'first-run', `${name} sign-in did not complete`, { reason: lastError });
    this.updateState({ authMode: 'none', lastError });
    // WHY: master's words (openroutertimeout, openroutererror) generalised by way; antigravitytimeout is 18 letters, inside the server's 24.
    this.noteSetupFailure(outcome === 'timed-out' ? `${step}timeout` : outcome === 'cancelled' ? 'cancelled' : `${step}error`);
  }

  /** The wait screen's Cancel: back to the sign-in choices, with no error line. */
  async cancelAuth(): Promise<void> {
    const mode = this.state.authMode;
    if (mode !== 'oauth' && mode !== 'chatgpt' && mode !== 'openrouter' && mode !== 'antigravity') return;
    this.authRound++;
    const signIn = this.activeSignIn;
    this.activeSignIn = null;
    this.stopOAuth?.();
    this.stopOAuth = null;
    returnToApp(); // the same reason as the timeout: a cancelled sign-in's page must not stay open to be finished
    this.updateState({ authMode: 'none', lastError: undefined, statusMessage: 'Sign in to continue' });
    this.updatePrereq('auth', { status: 'waiting' });
    log('INFO', 'first-run', 'Sign-in cancelled by the user', { mode });
    this.noteSetupFailure('cancelled');
    // Frees the browser round's callback port so the next sign-in can start straight away.
    if (signIn) await signIn.cancelSignIn().catch(() => false);
  }

  // -------------------------------------------------------------------------
  // Retry / Reset
  // -------------------------------------------------------------------------

  /** Clear errors, reset failed prerequisites to 'waiting', and re-run. */
  async retry(): Promise<void> {
    this.updateState({ lastError: undefined });

    for (const prereq of this.state.prerequisites) {
      if (prereq.status === 'failed') {
        this.updatePrereq(prereq.name, { status: 'waiting', error: undefined });
      }
    }

    await this.run();
  }

  /** Full reset to default state. */
  reset(): void {
    this.state = this.defaultState();
    this.saveState();
    this.emitState();
  }

  /** Mark first-run as complete (used by the "skip setup" button). */
  skip(): void {
    this.advanceTo('COMPLETE');
  }

  /** Force the state machine to a specific step (e.g., re-trigger auth from normal mode) */
  forceStep(step: FirstRunStep): void {
    this.state = this.defaultState();
    this.state.currentStep = step;
    // Mark all prereqs before this step as installed since they passed detection
    if (step === 'AUTHENTICATE' || step === 'LAUNCH_WIZARD') {
      for (const p of this.state.prerequisites) {
        if (p.name !== 'auth') p.status = 'installed';
      }
      this.state.overallProgress = 72;
      this.state.statusMessage = 'Sign in to continue';
    }
    this.saveState();
    this.emitState();
  }

  // -------------------------------------------------------------------------
  // Private — state management
  // -------------------------------------------------------------------------

  private advanceTo(step: FirstRunStep): void {
    this.state.currentStep = step;
    // Setup staircase (analytics deck U-2): sent once per fresh install, ever.
    if (step === 'COMPLETE') {
      noteMilestone('setup_done');
      // WHY (backup fixes 2026-11-18): setup_completed was only ever written on one rare path, so a normal
      // install relied on the state file alone; one damaged state file then re-ran setup on a working install.
      void markSetupCompleted();
    }
    // Card #374: reached the sign-in choices (everything before it installed or was skipped).
    if (step === 'AUTHENTICATE') noteMilestone('setup_signin');
    this.saveState();
    this.emitState();
  }

  private updateState(updates: Partial<FirstRunState>): void {
    // WHY (card #236): `lastErrorOffline` describes the CURRENT lastError only. Any other write to
    // lastError (a new message, or clearing it) retires the amber "no internet" look unless the same
    // call sets it again.
    if ('lastError' in updates && !('lastErrorOffline' in updates)) updates = { ...updates, lastErrorOffline: undefined };
    Object.assign(this.state, updates);
    this.saveState();
    this.emitState();
  }

  /** Which setup step went wrong or was abandoned (analytics deck U-2), by a FIXED word from this file only —
   *  never the error text, which can hold paths, user names or a key. WHY (2026-11-25): only a prerequisite row
   *  flipping to 'failed' used to report, so a rejected key, an OpenRouter sign-in that failed, no internet, a full
   *  disk or a Cancel left the install looking like it simply stopped. Sent at most once per word per device. */
  // Words used: a prerequisite's name (node, git, claude, auth), disk, internet, cancelled, error, and (card #374,
  // which sign-in went wrong and how) claudenolink, claudetimeout, claudecheck, keyclaude, keyunsupported, keyrejected,
  // keycheckfailed, keyunverified, keysave, localnoanswer, localerror, chatgptstart, chatgpttimeout, chatgpterror,
  // openrouterstart, openroutertimeout, openroutererror, antigravitystart, antigravitytimeout, antigravityerror. Letters only: the server takes setup_failed_[a-z]{1,24}.
  private noteSetupFailure(step: string): void {
    noteMilestone(`setup_failed_${step}`);
  }

  /** Card #374: which way in the person picked on the sign-in screen, by a fixed word (claude, key, local, download,
   *  chatgpt, openrouter, antigravity). Sent once per word per device, like the failures, so a second try is not counted twice. */
  private noteSetupChoice(way: string): void {
    noteMilestone(`setup_chose_${way}`);
  }

  private updatePrereq(
    name: string,
    updates: Partial<{ status: string; version?: string; error?: string }>,
  ): void {
    const prereq = this.state.prerequisites.find((p) => p.name === name);
    if (!prereq) return;

    Object.assign(prereq, updates);
    // Which setup step people get stuck on (deck U-2). Only the step's name is
    // sent — never the error text, which can hold paths and user names.
    if (updates.status === 'failed') this.noteSetupFailure(name.toLowerCase().replace(/[^a-z]/g, ''));

    // Recalculate overall progress: (installed count / total) * 90, capped at 90.
    // WHY skipped rows don't count (2026-10-02): Claude Code and Node are now
    // skipped for most people, and counting them capped the bar near half
    // full on a setup that had finished everything it needed to.
    const total = this.state.prerequisites.filter((p) => p.status !== 'skipped').length || 1;
    const installed = this.state.prerequisites.filter(
      (p) => p.status === 'installed',
    ).length;
    this.state.overallProgress = Math.min(
      Math.round((installed / total) * 90),
      90,
    );

    this.saveState();
    this.emitState();
  }

  private emitState(): void {
    this.emit('state-changed', this.getState());
  }

  private loadState(): FirstRunState {
    try {
      const raw = fs.readFileSync(STATE_FILE, 'utf8');
      return JSON.parse(raw) as FirstRunState;
    } catch (err) {
      // Card #134 round 4: a missing file is the normal fresh start; a file that exists but cannot be read or parsed restarts setup
      // from the top, and used to leave no trace of why.
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') log('WARN', 'first-run', 'Setup state file unreadable, starting setup fresh', { error: String(err) });
      return this.defaultState();
    }
  }

  private saveState(): void {
    // The text is taken NOW (the state keeps changing); the write is queued so writes land in order.
    const body = JSON.stringify(this.state, null, 2);
    void queueFirstRunWrite(async () => {
      try { await atomicWrite(STATE_FILE, body); }
      catch (err) { log('WARN', 'first-run', 'Failed to save state', { error: String(err) }); }
    });
  }

  private defaultState(): FirstRunState {
    return {
      currentStep: 'DETECT_PREREQUISITES',
      prerequisites: INITIAL_PREREQUISITES.map((p) => ({ ...p })),
      overallProgress: 0,
      statusMessage: 'Checking your system...',
      authMode: 'none',
      authComplete: false,
    };
  }
}
