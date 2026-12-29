import fs from 'fs';
import path from 'path';
import os from 'os';
import { EventEmitter } from 'events';
import { log } from './logger';
import { returnToApp } from './headless/host-bridge';
// WHY shared: first launch and "Sign in again" must open Claude's login the same way.
import { openClaudeLogin, NO_LOGIN_LINK_MESSAGE, SIGN_IN_ENDED_MESSAGE } from './claude-sign-in';
import { canRunPrograms } from './headless/host-bridge';
import { claudeBox, claudeBoxSetUp, onClaudeBoxProgress } from './claude-box';
import {
  FirstRunState,
  FirstRunStep,
  INITIAL_PREREQUISITES,
} from '../shared/first-run-types';
import { PROVIDERS, isDirectProvider } from '../shared/provider-types';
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
  checkDiskSpace,
  ensureNode,
} from './prerequisite-installer';
import type { ChatGptAuth } from './providers/chatgpt-auth';
import type { CuratedModel, DownloadProgress } from '../shared/model-manager-types';
import { ensureSetupRunner, readSetupDownload, writeSetupDownload } from './first-run-local';
import { noteMilestone } from './analytics-service';
import { checkInternet } from './network-check';
import { atomicWrite } from './atomic-write';
import { classifyConfigText, readBackupConfig, updateBackupConfig, ConfigDamagedError } from './backup-config';

const OFFLINE_SIGN_IN_MESSAGE = 'No internet connection. Connect, then try again.';

// Re-exported for importers of this module.
import type { NativeKeyService } from '../shared/first-run-types';
export type { NativeKeyService };

/** What the native ways into setup (key, local model app, download) reach.
 * Narrowed so a test can hand in fakes; main.ts passes the real objects. */
export interface FirstRunNativeDeps {
  providers: {
    list(): Promise<Array<{ id: string; type: string; baseUrl?: string }>>;
    upsert(input: { type: any; label: string; baseUrl?: string; enabled: boolean }): Promise<string>;
    setKey(id: string, key: string): Promise<void>;
    remove(id: string): Promise<void>;
    testConnection(id: string, candidateKey?: string): Promise<{ ok: boolean; message: string; verdict?: 'verified' | 'rejected' | 'unchecked'; models?: number | null; status?: number }>;
  };
  engine: { installed(): boolean; install(): Promise<unknown> };
  models: {
    curatedList(): Promise<CuratedModel[]>;
    on(event: 'download-progress', cb: (p: DownloadProgress) => void): unknown;
  };
}

// Narrowed so a test can hand in a small fake; main.ts passes the real account.
export type ChatGptSignInAuth = Pick<ChatGptAuth, 'signIn' | 'waitForSignIn' | 'cancelSignIn'>;
/** Sign in with OpenRouter (providers/openrouter-oauth.ts). */
export interface OpenRouterSignInAuth {
  signIn(opts?: { timeoutMs?: number }): Promise<boolean>;
  waitForSignIn(): Promise<'signed-in' | 'cancelled' | 'timed-out' | { error: string }>;
  cancelSignIn(): Promise<boolean>;
}

/** Antigravity's account (agy/account.ts), which can also say it is signed in already. */
export interface AntigravitySignInAuth extends OpenRouterSignInAuth {
  status(refresh?: boolean): Promise<{ state: 'signed-in' | 'signed-out' | 'not-installed' | 'unknown' }>;
}

// Sign-in waits are long: a new person may have to make an account or wait for an emailed
// code or 2FA, and a short timeout cuts them off mid-way ("localhost refused to connect").
export const CHATGPT_FIRST_RUN_TIMEOUT_MS = 300_000;
export const CLAUDE_FIRST_RUN_TIMEOUT_MS = 300_000;


// WHY the env var: this folder is under HOME, which run-dev.sh cannot shift, so without
// YOUCODED_TOOLKIT_STATE_DIR a dev window overwrites the installed app's setup state.
const STATE_DIR = process.env.YOUCODED_TOOLKIT_STATE_DIR
  || path.join(os.homedir(), '.claude', 'toolkit-state');
const STATE_FILE = path.join(STATE_DIR, 'first-run-state.json');
const CONFIG_FILE = path.join(STATE_DIR, 'config.json');

// One queue for both the setup state and the settings file: each write is temp file + rename (a crash
// cannot leave a cut-off file), and the chain stops a slow older write landing on top of a newer one.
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

export function setupDownloadPending(): boolean {
  return readSetupDownload(STATE_DIR) !== null;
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
  // This file also holds the saved backup destinations (storage_backends). Only a MISSING file means
  // "empty": on any other read or parse failure leave it as it is, or every destination is wiped.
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

/** Can this install start a session? `false` locks the person on the sign-in screen (there is no
 * skip), so every kind of install counts. ORDER MATTERS: local reads first, `claude` spawn last. */
export async function setupIsUsable(io: {
  /** Read off ChatGptAuth, not the provider registry: the kill switch removes the registry
   *  row and must not lock a ChatGPT-only install out. */
  isSignedIn: () => boolean;
  /** Any `ready` provider row — an OpenRouter key, a local model, etc. */
  hasUsableProvider: () => Promise<boolean>;
  /** As last heard, from our own file: agy is never started to decide a launch. */
  antigravitySignedInLastTime: () => Promise<boolean>;
  /** Paired with the person's other devices: a use of the app with no assistant here. Asked last; it waits for the Mesh to load. */
  pairedWithDevices?: () => Promise<boolean>;
  /** Setup finished on a local model that is still arriving: not a reason to ask for a sign-in again. */
  setupDownloadPending?: () => boolean;
  /** `claude auth status`. Reports not-installed on any throw. */
  detectAuth: () => Promise<{ installed: boolean }>;
}): Promise<boolean> {
  if (io.isSignedIn()) return true;
  if (await io.hasUsableProvider()) return true;
  if (io.setupDownloadPending?.()) return true;
  if (await io.antigravitySignedInLastTime()) return true;
  if ((await io.detectAuth()).installed) return true;
  return (await io.pairedWithDevices?.()) ?? false;
}


/** An address with no path of its own, like http://localhost:11434. */
function isBareAddress(url: string): boolean {
  try { return new URL(url).pathname === '/'; } catch { return false; } // benign: not an address, tried as typed
}

export class FirstRunManager extends EventEmitter {
  private state: FirstRunState;
  private running = false;
  // WHY: cancelAuth() bumps authRound so a cancelled sign-in's late finish, failure or timeout
  // is ignored, and stops whatever is still waiting (browser round or Claude's login).
  private authRound = 0;
  private activeSignIn: { cancelSignIn(): Promise<boolean> } | null = null;
  private stopOAuth: (() => void) | null = null;
  /** The way in last pressed that can leave a failed row, for Try again. */
  private lastWay: (() => Promise<unknown>) | null = null;
  /** The newest key check: the next one waits, so a superseded one cannot remove its provider. */
  private keyCheck: Promise<void> = Promise.resolve();
  /** Test hook: the app's own online check. */
  checkInternet: () => Promise<boolean> = checkInternet;

  /** True = stop the sign-in: offline shows `lastErrorOffline` instead of a spinner that can only
   *  time out. A check that cannot say counts as online. */
  private async stoppedForNoInternet(round: number): Promise<boolean> {
    // The caller shows the waiting screen first (a failing network is slow). A Cancel pressed
    // during the check wins: write nothing and do not open the browser.
    const online = await this.checkInternet().catch(() => true);
    if (round !== this.authRound) return true;
    if (online) return false;
    this.updatePrereq('auth', { status: 'waiting' });
    this.updateState({ authMode: 'none', lastError: OFFLINE_SIGN_IN_MESSAGE, lastErrorOffline: true });
    log('INFO', 'first-run', 'Sign-in not started: no internet connection');
    this.noteSetupFailure('internet');
    return true;
  }

  static isFirstRun(): boolean {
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

  getState(): FirstRunState {
    return { ...this.state };
  }


  /** Start (or resume) the first-run flow. */
  async run(): Promise<void> {
    // Re-entrancy guard: "Try again" can land mid auto-run, and two Claude installers race on
    // the same ~/.claude/downloads file ("being used by another process").
    if (this.running) {
      log('INFO', 'first-run', 'run() ignored — flow already in progress');
      return;
    }
    this.running = true;
    // A stale lastError would leave a live "Try again" button while this run is installing.
    if (this.state.lastError) this.updateState({ lastError: undefined });
    try {
      // Resuming at an interactive step: detect again and reset auth mode, so the login buttons show.
      // LAUNCH_WIZARD is not re-detected: every prerequisite already passed.
      const step = this.state.currentStep;
      // ENABLE_DEVELOPER_MODE is not a step, but a saved state file can still be parked on it.
      if (step === 'AUTHENTICATE' || (step as string) === 'ENABLE_DEVELOPER_MODE') {
        this.state.authMode = 'none';
        this.state.lastError = undefined;
        this.state.lastErrorOffline = undefined; // goes with lastError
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
        this.openApp();
        break;
      case 'COMPLETE':
        break;
    }
  }


  private async detectAll(): Promise<void> {
    this.updatePrereq('node', { status: 'checking' });
    const nodeResult = await detectNode();
    this.updatePrereq('node', {
      status: nodeResult.installed ? 'installed' : 'waiting',
      version: nodeResult.version,
    });

    this.updatePrereq('git', { status: 'checking' });
    const gitResult = await detectGit();
    this.updatePrereq('git', {
      status: gitResult.installed ? 'installed' : 'waiting',
      version: gitResult.version,
    });

    const box = claudeBox();
    if (box) {
      // WHY not started here unless already set up: the box's first start downloads Claude Code (110-200 MB),
      // which only "Log in with Claude" should pay for. A set-up box may already be signed in: that
      // marks sign-in done, or finishes setup if the sign-in screen is waiting.
      void claudeBoxSetUp()
        .then((before) => { if (!before) throw new Error('not set up'); return box.ensure(); })
        .then(() => detectAuth())
        .then((auth) => {
          if (!auth.installed || this.state.authComplete) return;
          this.updatePrereq('auth', { status: 'installed' });
          this.updateState({ authComplete: true });
          if (this.state.currentStep === 'AUTHENTICATE' && this.state.authMode === 'none') {
            log('INFO', 'first-run', 'Box already signed in: finishing setup');
            this.openApp();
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

      const authResult = await detectAuth();
      if (authResult.installed) {
        this.updatePrereq('auth', { status: 'installed' });
        this.updateState({ authComplete: true });
      }
    }

    log('INFO', 'first-run', 'Detection complete');

    this.advanceTo('INSTALL_PREREQUISITES');
    await this.runStep('INSTALL_PREREQUISITES');
  }


  private async installMissing(): Promise<void> {
    const installable: Array<{
      name: string;
      install: () => Promise<{ success: boolean; error?: string }>;
      detect: () => Promise<{ installed: boolean; version?: string }>;
      label: string;
    }> = [
      // Node only for someone already signed in to Claude Code (they skip sign-in); everyone else
      // gets it on demand (handleOAuthLogin, Settings, ensureNode).
      ...(this.state.authComplete
        ? [{ name: 'node', install: installNode, detect: detectNode, label: 'Node.js' }]
        : []),
      { name: 'git', install: installGit, detect: detectGit, label: 'Git' },
      // No Claude Code here: it installs on "Log in with Claude" or from Settings.
      // Git is for everyone: built-in skills, syncing and the Git panel need it.
    ];

    // An iPhone cannot install or run Git, Node or Claude Code, so there is nothing to wait for.
    if (!canRunPrograms()) installable.length = 0;

    for (const { name, install, detect, label } of installable) {
      const prereq = this.state.prerequisites.find((p) => p.name === name);
      if (prereq?.status === 'installed') continue;
      if (name === 'git' && this.state.gitSkipped) { this.updatePrereq(name, { status: 'skipped' }); continue; }

      // Re-detect first: it may have been installed by hand or by a part-successful attempt,
      // and re-running install() can then fail forever.
      const preCheck = await detect();
      if (preCheck.installed) {
        this.updatePrereq(name, { status: 'installed', version: preCheck.version });
        log('INFO', 'first-run', `${label} already present — skipping install`);
        continue;
      }

      // A failed Git row is what offers "Continue without Git".
      if (this.noRoomToDownload(name === 'git' ? name : undefined)) return;

      this.updatePrereq(name, { status: 'installing' });
      this.updateState({
        statusMessage: `Installing ${label}...`,
      });

      const result = await install();

      if (result.success) {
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
          stopReason: await this.stopReasonFor(result.error),
        });
        log('ERROR', 'first-run', `${label} installation failed`, {
          error: result.error,
        });
        return; // Stop on failure
      }
    }

    // Mark what was not installed, so progress can reach the end (FirstRunView hides skipped rows).
    for (const name of canRunPrograms() ? ['claude', 'node'] : ['claude', 'node', 'git']) {
      const p = this.state.prerequisites.find((q) => q.name === name);
      if (p && p.status !== 'installed') this.updatePrereq(name, { status: 'skipped' });
    }

    if (!this.state.authComplete) {
      this.advanceTo('AUTHENTICATE');
      this.updateState({ statusMessage: 'Sign in to continue' });
      this.updatePrereq('auth', { status: 'waiting' });
    } else {
      this.openApp();
    }
  }


  /** Called from IPC when the user chooses OAuth login. */
  async handleOAuthLogin(): Promise<{ url: string | null }> {
    const round = ++this.authRound;
    this.lastWay = () => this.handleOAuthLogin();
    this.startWay();
    this.noteSetupChoice('claude');
    this.updateState({ authMode: 'oauth', statusMessage: 'Waiting for you to log in...', lastError: undefined });
    this.updatePrereq('auth', { status: 'installing' });
    if (await this.stoppedForNoInternet(round)) return { url: null };

    // Node first: Claude Code sessions run through it. The card reads the 'claude' row, so set it too.
    // Skipped with a box (iPhone): Node lives in the box, and probing the phone only flashes the card.
    const node = claudeBox() ? { installed: true } : await detectNode();
    if (!node.installed) {
      if (this.noRoomToDownload('node')) return { url: null };
      this.updatePrereq('claude', { status: 'installing' });
      this.updatePrereq('node', { status: 'installing' });
      this.updateState({ statusMessage: 'Installing Node.js...' });
      const nodeResult = await ensureNode();
      if (!nodeResult.success) {
        // Asked before the round check: a Cancel during this internet check must win.
        const stopReason = await this.stopReasonFor(nodeResult.error);
        if (round !== this.authRound) return this.abandonInstall(); // cancelled: no card for it
        this.updatePrereq('node', { status: 'failed', error: nodeResult.error });
        this.updatePrereq('claude', { status: 'skipped' });
        this.updatePrereq('auth', { status: 'waiting' });
        this.updateState({ authMode: 'none', lastError: `Failed to install Node.js, which Claude Code needs: ${nodeResult.error}`, stopReason });
        log('ERROR', 'first-run', 'Node.js install failed', { error: nodeResult.error });
        return { url: null };
      }
      const nodeNow = await detectNode();
      this.updatePrereq('node', { status: 'installed', version: nodeNow.version });
      // Cancelled while Node.js was installing: keep it, start nothing further.
      if (round !== this.authRound) return this.abandonInstall();
    }

    // Claude Code installs here, after the click; the card shows it while the 'claude' row is installing.
    const present = await detectClaude();
    // The Node step above may have set this row to installing for the card.
    if (present.installed) this.updatePrereq('claude', { status: 'installed', version: present.version });
    if (!present.installed) {
      if (this.noRoomToDownload('claude')) return { url: null };
      this.updatePrereq('claude', { status: 'installing' });
      this.updateState({ statusMessage: 'Installing Claude Code...' });
      // iPhone only: the box reports its download stage and share, throttled to once a second.
      // WHY emitState, not updateState: updateState writes the setup file synchronously each time.
      const stopProgress = onClaudeBoxProgress((p) => { this.state.claudeInstall = p; this.emitState(); });
      let installed: Awaited<ReturnType<typeof installClaude>>;
      try { installed = await installClaude(); } finally { stopProgress(); this.state.claudeInstall = undefined; }
      if (!installed.success) {
        const stopReason = await this.stopReasonFor(installed.error);
        if (round !== this.authRound) return this.abandonInstall();
        this.updatePrereq('claude', { status: 'failed', error: installed.error });
        this.updatePrereq('auth', { status: 'waiting' });
        this.updateState({ authMode: 'none', lastError: `Failed to install Claude Code: ${installed.error}`, stopReason });
        log('ERROR', 'first-run', 'Claude Code install failed', { error: installed.error });
        return { url: null };
      }
      const detection = await detectClaude();
      this.updatePrereq('claude', { status: 'installed', version: detection.version });
    }
    // Cancelled while Claude Code was installing: keep the install, skip the login.
    if (round !== this.authRound) return { url: null };

    // openClaudeLogin waits for the auth link (or gives up and ends the process). WHY stopOAuth is
    // set before that wait: Cancel must end it, or it holds the callback port a retry needs.
    let linked = false;
    const oauth = await openClaudeLogin(() => {
      const l = startOAuthLogin();
      this.stopOAuth = () => l.kill();
      // Denied, or the CLI crashed, after the browser opened: say so now instead of waiting out the timeout.
      // (Before the link, no link is what gets reported.)
      l.onExit((code) => { if (code !== 0 && linked && round === this.authRound) this.claudeLoginEnded(); });
      return l;
    });
    if (round !== this.authRound) { oauth?.kill(); return { url: null }; } // cancelled while waiting
    const url = oauth?.url ?? null;

    if (!oauth || !url) {
      this.stopOAuth = null; // openClaudeLogin already ended the process
      this.updateState({ authMode: 'none', lastError: NO_LOGIN_LINK_MESSAGE });
      this.noteSetupFailure('claudenolink');
      this.updatePrereq('auth', { status: 'failed', error: 'No sign-in link' });
      return { url: null };
    }

    log('INFO', 'first-run', 'OAuth URL captured, polling for auth completion');
    linked = true;

    // The caller opens the URL; auth completion is polled in the background.
    void pollAuthStatus(CLAUDE_FIRST_RUN_TIMEOUT_MS, 2000, () => round !== this.authRound).then((success) => {
      linked = false; // from here an exit is our own kill, not a failed login
      oauth.kill();
      if (round !== this.authRound) return; // cancelled meanwhile — the buttons are already back
      this.stopOAuth = null;
      if (success) {
        this.updateState({ authComplete: true });
        this.updatePrereq('auth', { status: 'installed' });
        log('INFO', 'first-run', 'OAuth login succeeded');
        returnToApp(); // phone: bring YouCoded back from the browser (no-op on desktop)
        this.openApp();
      } else {
        // Also on timeout: finishing a sign-in page left open would hit a dead phone address.
        returnToApp();
        this.updateState({ authMode: 'none', lastError: 'Sign-in timed out. Try again?' });
        this.noteSetupFailure('claudetimeout');
        this.updatePrereq('auth', { status: 'failed', error: 'Timed out' });
      }
    }).catch((err: unknown) => {
      // The poll itself failed: report the real reason, never an endless spinner or an unhandled rejection.
      linked = false;
      oauth.kill();
      if (round !== this.authRound) return;
      const detail = err instanceof Error ? err.message : String(err);
      log('ERROR', 'first-run', 'OAuth poll failed', { detail });
      this.updateState({ authMode: 'none', lastError: `Couldn’t check the sign-in: ${detail}` });
      this.noteSetupFailure('claudecheck');
      this.updatePrereq('auth', { status: 'failed', error: detail });
    });

    return { url };
  }


  /** True, with the disk card shown, when there is too little room for a download about to start. Asked only
   *  then: an API key or a browser sign-in needs almost no space. `row` = the download to mark failed. */
  private noRoomToDownload(row?: 'git' | 'node' | 'claude'): boolean {
    const disk = checkDiskSpace();
    if (disk.sufficient) return false;
    const detail = `Not enough disk space: ${disk.availableMB} MB free, and setup needs at least 500 MB.`;
    if (row) {
      // A failed row is what gives the sign-in step its card and Try again.
      // Quiet: the word to report is 'disk' (below), not the row's name.
      this.updatePrereq(row, { status: 'failed', error: detail }, { report: false });
      if (row !== 'git') this.updatePrereq('auth', { status: 'waiting' });
    }
    this.updateState({ lastError: detail, stopReason: 'disk', ...(row && row !== 'git' ? { authMode: 'none' as const } : {}) });
    this.noteSetupFailure('disk');
    return true;
  }

  /** The plain reason behind a failed install, when there is one. */
  private async stopReasonFor(error: string | undefined): Promise<'offline' | 'disk' | undefined> {
    // A disk can fill during the download, after the free-space check before setup passed.
    if (/ENOSPC|no space left|not enough space/i.test(error ?? '')) return 'disk';
    return this.offlineReason();
  }

  private async offlineReason(): Promise<'offline' | undefined> {
    // benign: a check that cannot say counts as online, so the card keeps naming the failed install
    return (await this.checkInternet().catch(() => true)) ? undefined : 'offline';
  }

  /** An install that failed after Cancel: put its rows away quietly. */
  private abandonInstall(): { url: null } {
    for (const p of this.state.prerequisites) {
      if (p.status === 'installing' && (p.name === 'claude' || p.name === 'node')) this.updatePrereq(p.name, { status: 'skipped' });
    }
    return { url: null };
  }

  private claudeLoginEnded(): void {
    this.authRound++; // stops the status checks
    this.stopOAuth?.();
    this.stopOAuth = null;
    returnToApp();
    this.updateState({ authMode: 'none', lastError: SIGN_IN_ENDED_MESSAGE });
    this.noteSetupFailure('claudeended');
    this.updatePrereq('auth', { status: 'failed', error: 'Ended early' });
  }

  /** A new way in: the last one's failure must not be blamed for what happens next. */
  private startWay(): void {
    for (const p of this.state.prerequisites) {
      if (p.status !== 'failed') continue;
      if (p.name === 'auth') this.updatePrereq(p.name, { status: 'waiting', error: undefined });
      else if (p.name === 'claude' || p.name === 'node') this.updatePrereq(p.name, { status: 'skipped', error: undefined });
    }
  }

  /** Setup is over: on to the app. COMPLETE is what makes the next launch skip setup. */
  private openApp(): void {
    this.advanceTo('LAUNCH_WIZARD');
    this.updateState({ statusMessage: 'Opening setup...' });
    this.emit('launch-wizard');
    this.advanceTo('COMPLETE');
  }

  /** The finish every native way in shares; `fields` names the provider new sessions default to. */
  private finishNativeSetup(fields: Partial<FirstRunState>): void {
    this.updateState({ ...fields, authComplete: true, lastError: undefined });
    this.updatePrereq('auth', { status: 'installed' });
    this.openApp();
  }

  /** Key for YouCoded's own assistant, tested before setup finishes. WHY no failed 'auth' row on
   * a bad key: its "Try again" re-runs the whole install pass; the key page stays open instead. */
  async handleNativeApiKey(key: string, service: NativeKeyService, deps: FirstRunNativeDeps): Promise<void> {
    const round = ++this.authRound;
    this.startWay();
    this.updateState({ authMode: 'apikey', lastError: undefined });
    const before = this.keyCheck;
    let done!: () => void;
    this.keyCheck = new Promise<void>((resolve) => { done = resolve; });
    await before;
    try {
      await this.checkAndSaveKey(round, key, service, deps);
    } finally {
      done();
    }
  }

  private async checkAndSaveKey(round: number, key: string, service: NativeKeyService, deps: FirstRunNativeDeps): Promise<void> {
    if (round !== this.authRound) return; // Back was pressed while an earlier check finished
    this.noteSetupChoice('key');
    if (service !== 'openrouter' && !isDirectProvider(service)) {
      this.updateState({ lastError: 'That kind of key is not supported here.' });
      this.noteSetupFailure('keyunsupported');
      return;
    }
    let id = 'openrouter';
    let created = false;
    // A key that did not go in leaves no half-made provider in Settings.
    const undo = async () => { if (created) await deps.providers.remove(id).catch(() => { /* benign: an entry with no key answers nothing */ }); };
    try {
      if (service !== 'openrouter') {
        const existing = (await deps.providers.list()).find((p) => p.type === service);
        created = !existing;
        id = existing?.id ?? await deps.providers.upsert({ type: service, label: PROVIDERS[service].keyLabel, enabled: true });
      }
      // Check BEFORE saving: a refused key never lands, but one that cannot be checked is saved and setup
      // continues, so an offline first run is not stranded.
      const check = await deps.providers.testConnection(id, key.trim());
      if (round !== this.authRound) return undo(); // Back was pressed
      if (check.verdict === 'rejected' || (!check.ok && check.verdict !== 'unchecked')) {
        await undo();
        this.updateState({ lastError: check.message });
        this.noteSetupFailure(check.verdict === 'rejected' ? 'keyrejected' : 'keycheckfailed');
        return;
      }
      await deps.providers.setKey(id, key.trim());
      log('INFO', 'first-run', 'API key setup succeeded', { service });
      this.finishNativeSetup({ setupProvider: id });
    } catch (err) {
      await undo();
      const detail = err instanceof Error ? err.message : String(err);
      log('ERROR', 'first-run', 'API key setup failed', { service, detail });
      this.updateState({ lastError: `Couldn't save the key: ${detail}` });
      this.noteSetupFailure('keysave');
    }
  }

  /** Add the app as an OpenAI-compatible provider and check it lists a model. A provider that did not
   *  pass is removed again, so a typo leaves no dead entry in Settings. */
  async handleConnectLocalApp(baseUrl: string, name: string, deps: FirstRunNativeDeps): Promise<{ ok: boolean; message?: string }> {
    const url = String(baseUrl ?? '').trim().replace(/\/+$/, '');
    const label = /^https?:\/\//i.test(name) ? 'Local endpoint' : name;
    let id: string | null = null;
    let created = false;
    // benign: an entry left behind answers nothing and can be removed in Settings
    const drop = async () => { if (id && created) await deps.providers.remove(id).catch(() => {}); };
    this.startWay();
    this.noteSetupChoice('local');
    try {
      const saved = await deps.providers.list();
      // Why it failed, across both addresses: an app with no models says more than a wrong page beside it.
      let noModels = false;
      let notAModelService = false;
      let refused = '';
      let unanswered = '';
      // Ollama prints its address without /v1, which is where its models are: a bare address is tried both ways.
      for (const address of isBareAddress(url) ? [url, `${url}/v1`] : [url]) {
        const existing = saved.find((p) => p.type === 'openai-compatible' && p.baseUrl === address);
        id = null; // a failed add below must not leave the last address's provider to be removed as this one's
        created = !existing;
        id = existing?.id ?? await deps.providers.upsert({ type: 'openai-compatible', label, baseUrl: address, enabled: true });
        const check = await deps.providers.testConnection(id);
        // An app with nothing downloaded still answers, and finishing there leaves setup with nothing to talk to.
        if (check.ok && check.models !== 0 && check.models !== null) {
          log('INFO', 'first-run', 'Connected to a local model app', { label });
          this.finishNativeSetup({ authMode: 'local', setupProvider: id });
          return { ok: true };
        }
        await drop();
        if (check.ok && check.models === 0) noModels = true;
        else if (check.status === 401 || check.status === 403) refused = check.message;
        else if (check.ok || check.status === 404) notAModelService = true;
        else {
          // Busy, loading or broken: the address may well be right, so the check's own words are kept.
          unanswered = check.message;
          if (!check.status) break; // nothing there: the other path is the same place
        }
      }
      this.noteSetupFailure(noModels ? 'localnomodels' : 'localnoanswer');
      const app = label === 'Local endpoint' ? null : label;
      return {
        ok: false,
        message: noModels
          ? `${app ?? 'The app at that address'} is running but has no models. Download one in ${app ?? 'it'}, then connect again.`
          : !refused && !unanswered && notAModelService
            ? `Something answered at ${url}, but it is not a model service. Check the address.`
            : `Couldn't connect to ${label}: ${refused || unanswered}`,
      };
    } catch (err) {
      await drop();
      const detail = err instanceof Error ? err.message : String(err);
      this.noteSetupFailure('localerror');
      return { ok: false, message: `Couldn't connect to ${label}: ${detail}` };
    }
  }

  private setupDownloadClaimed = false;

  /** A download from the local setup card finishes setup: the app opens and keeps downloading (the band
   *  reads the record written here). Only on the sign-in step, and only the first download. */
  async handleSetupDownloadProgress(p: DownloadProgress, deps: FirstRunNativeDeps): Promise<void> {
    // Bytes, not the start event: a download the server refuses must leave setup where it is. 'done' alone means the
    // model was already on the computer, and Download must still finish setup.
    const arriving = p.state === 'done' || (p.state === 'downloading' && p.receivedBytes > 0);
    if (this.setupDownloadClaimed || this.state.currentStep !== 'AUTHENTICATE' || !arriving) return;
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
    void ensureSetupRunner(deps.engine);
    log('INFO', 'first-run', 'Local model download started — finishing setup', { repo: p.repo, quant: p.quant });
    this.finishNativeSetup({ authMode: 'local', setupProvider: 'local' });
  }

  /** Opens the browser through ChatGptAuth and waits. Never sees a token. */
  async handleChatGptLogin(auth: ChatGptSignInAuth): Promise<void> {
    const round = ++this.authRound;
    this.lastWay = () => this.handleChatGptLogin(auth);
    this.startWay();
    this.noteSetupChoice('chatgpt');
    this.updateState({ authMode: 'chatgpt', statusMessage: 'Waiting for you to sign in…', lastError: undefined });
    this.updatePrereq('auth', { status: 'installing' });
    if (await this.stoppedForNoInternet(round)) return;

    // authMode stays 'chatgpt' on success: the renderer reads it to default the next new chat to the plan.
    await this.browserRound(round, 'chatgpt', 'ChatGPT', auth, {}, true);
  }

  /** Waits for OpenRouter's sign-in, which checks and saves the key itself. Never sees the key. */
  async handleOpenRouterLogin(auth: OpenRouterSignInAuth): Promise<void> {
    const round = ++this.authRound;
    this.startWay();
    this.noteSetupChoice('openrouter');
    this.updateState({ authMode: 'openrouter', statusMessage: 'Waiting for you to sign in…', lastError: undefined });
    if (await this.stoppedForNoInternet(round)) return;
    // setupProvider makes OpenRouter the default for new sessions.
    await this.browserRound(round, 'openrouter', 'OpenRouter', auth, { authMode: 'openrouter', setupProvider: 'openrouter' });
  }

  /** Antigravity keeps its own sign-in, so an earlier one finishes setup at once; otherwise it opens
   *  Google's page and this waits. Never sees a token. */
  async handleAntigravityLogin(auth: AntigravitySignInAuth): Promise<void> {
    const round = ++this.authRound;
    this.startWay();
    this.noteSetupChoice('antigravity');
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

  /** One browser sign-in: open, wait, then finish setup or put the buttons back with one line.
   *  `failRow` also marks the sign-in row failed. */
  private async browserRound(round: number, step: 'chatgpt' | 'openrouter' | 'antigravity', name: string, auth: OpenRouterSignInAuth, finished: Partial<FirstRunState>, failRow = false): Promise<void> {
    // WHY before the page is open: Antigravity takes a moment to open it, and a Cancel in that moment must stop it too.
    this.activeSignIn = auth;
    try {
      await auth.signIn({ timeoutMs: CHATGPT_FIRST_RUN_TIMEOUT_MS });
    } catch (err) {
      // signIn() throws with no keychain, or port 1455 taken by another program. IPC handlers swallow throws,
      // so without this the button would silently do nothing.
      if (round !== this.authRound) return;
      this.activeSignIn = null;
      const detail = err instanceof Error ? err.message : String(err);
      log('ERROR', 'first-run', `${name} sign-in could not start`, { detail });
      this.updateState({ authMode: 'none', lastError: detail });
      this.noteSetupFailure(`${step}start`);
      if (failRow) this.updatePrereq('auth', { status: 'failed', error: detail });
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
    // No failed 'auth' row unless asked: its "Try again" re-runs the whole install pass.
    const lastError =
      outcome === 'timed-out' ? 'Sign-in timed out. Try again?'
      : outcome === 'cancelled' ? 'Sign-in was cancelled.'
      : outcome.error;
    log('WARN', 'first-run', `${name} sign-in did not complete`, { reason: lastError });
    this.updateState({ authMode: 'none', lastError });
    // Server limit: the word after setup_failed_ is at most 24 letters.
    this.noteSetupFailure(outcome === 'timed-out' ? `${step}timeout` : outcome === 'cancelled' ? 'cancelled' : `${step}error`);
    if (failRow) this.updatePrereq('auth', { status: 'failed', error: outcome === 'timed-out' ? 'Timed out' : outcome === 'cancelled' ? 'Cancelled' : outcome.error });
  }

  /** The wait screen's Cancel: back to the sign-in choices, with no error line. */
  async cancelAuth(): Promise<void> {
    const mode = this.state.authMode;
    // The key page's Back: drop its refusal line, and whatever check is still out.
    if (mode === 'apikey') {
      this.authRound++;
      this.updateState({ authMode: 'none', lastError: undefined });
      return;
    }
    if (mode !== 'oauth' && mode !== 'chatgpt' && mode !== 'openrouter' && mode !== 'antigravity') {
      this.forgetFailedSignIn();
      return;
    }
    this.authRound++;
    const signIn = this.activeSignIn;
    this.activeSignIn = null;
    this.stopOAuth?.();
    this.stopOAuth = null;
    returnToApp(); // a cancelled sign-in's page must not stay open to be finished
    this.updateState({ authMode: 'none', lastError: undefined, statusMessage: 'Sign in to continue' });
    this.updatePrereq('auth', { status: 'waiting' });
    log('INFO', 'first-run', 'Sign-in cancelled by the user', { mode });
    this.noteSetupFailure('cancelled');
    // Frees the browser round's callback port so the next sign-in can start straight away.
    if (signIn) await signIn.cancelSignIn().catch(() => false);
  }


  /** Leaving for another way in ("All options"): the last way's failure notice goes with it. */
  private forgetFailedSignIn(): void {
    if (this.state.currentStep !== 'AUTHENTICATE') return;
    const failed = this.state.prerequisites.filter((p) => p.status === 'failed');
    if (!this.state.lastError && failed.length === 0) return;
    this.updateState({ lastError: undefined });
    for (const p of failed) this.updatePrereq(p.name, { status: 'waiting', error: undefined });
  }

  /** Clear errors, reset failed prerequisites to 'waiting', and re-run. */
  async retry(): Promise<void> {
    // On the sign-in step the failed thing is a way in; run() would only clear the card.
    const again = this.state.currentStep === 'AUTHENTICATE'
      && this.state.prerequisites.some((p) => p.status === 'failed' && (p.name === 'claude' || p.name === 'node' || p.name === 'auth'))
      ? this.lastWay : null;
    this.updateState({ lastError: undefined });

    for (const prereq of this.state.prerequisites) {
      if (prereq.status === 'failed') {
        this.updatePrereq(prereq.name, { status: 'waiting', error: undefined });
      }
    }

    if (again) await again();
    else await this.run();
  }

  /** Offline, no admin rights or a closed password window must not end setup: only the features that use Git wait for it. */
  async continueWithoutGit(): Promise<void> {
    if (this.running || this.state.prerequisites.find((p) => p.name === 'git')?.status !== 'failed') return;
    this.updateState({ gitSkipped: true, lastError: undefined });
    this.updatePrereq('git', { status: 'skipped', error: undefined });
    this.noteSetupChoice('nogit');
    await this.run();
  }

  reset(): void {
    this.state = this.defaultState();
    this.saveState();
    this.emitState();
  }

  /** Setup ends without a sign-in (the first-run:skip channel): this device was paired with the person's others. */
  skip(): void {
    // (no tour: there may be no assistant here to give it)
    this.state.reopened = true;
    this.emit('launch-wizard');
    this.advanceTo('COMPLETE');
  }

  /** Force the state machine to a specific step (e.g., re-trigger auth from normal mode) */
  forceStep(step: FirstRunStep, opts: { reopened?: boolean } = {}): void {
    this.state = this.defaultState();
    this.state.currentStep = step;
    this.state.reopened = opts.reopened;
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


  private advanceTo(step: FirstRunStep): void {
    this.state.currentStep = step;
    // Setup staircase: sent once per fresh install, ever.
    if (step === 'COMPLETE') {
      noteMilestone('setup_done');
      // Also written here so one damaged state file cannot re-run setup on a working install.
      void markSetupCompleted();
    }
    // Reached the sign-in choices (everything before it installed or was skipped).
    if (step === 'AUTHENTICATE') noteMilestone('setup_signin');
    this.saveState();
    this.emitState();
  }

  private updateState(updates: Partial<FirstRunState>): void {
    // `lastErrorOffline` describes the current lastError only: any other write to lastError retires it.
    if ('lastError' in updates && !('lastErrorOffline' in updates)) updates = { ...updates, lastErrorOffline: undefined };
    if ('lastError' in updates && !('stopReason' in updates)) updates = { ...updates, stopReason: undefined };
    Object.assign(this.state, updates);
    this.saveState();
    this.emitState();
  }

  /** `step` is a fixed word, never error text (paths, names, keys). Sent once per word per device.
   *  Server limit: setup_failed_[a-z]{1,24}. */
  private noteSetupFailure(step: string): void {
    noteMilestone(`setup_failed_${step}`);
  }

  /** Which way in was picked, by a fixed word; sent once per word per device. */
  private noteSetupChoice(way: string): void {
    noteMilestone(`setup_chose_${way}`);
  }

  private updatePrereq(
    name: string,
    updates: Partial<{ status: string; version?: string; error?: string }>,
    { report = true }: { report?: boolean } = {},
  ): void {
    const prereq = this.state.prerequisites.find((p) => p.name === name);
    if (!prereq) return;

    Object.assign(prereq, updates);
    // Only the step's name is sent, never the error text.
    if (report && updates.status === 'failed') this.noteSetupFailure(name.toLowerCase().replace(/[^a-z]/g, ''));

    // Capped at 90. Skipped rows don't count, or the bar stops near half full on a finished setup.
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
      // A missing file is a fresh start; an unreadable one restarts setup, so leave a trace.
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
