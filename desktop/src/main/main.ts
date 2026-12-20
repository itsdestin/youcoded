import { app, BrowserWindow, ipcMain, powerMonitor, Menu, protocol, screen, webContents, dialog, net } from 'electron';
import { survivingMainWindow } from './surviving-main-window';
import { useFetchForNetworkCheck } from './network-check';
import { browserToolService, startBrowserSupport, stopBrowserSupport, wireBrowserSessionCleanup } from './assistant-browser/browser-main';
import path from 'path';
// A write to a closed stdout/stderr throws EPIPE, and with no listener that is
// an uncaught exception that kills the whole main process — the app dies with
// "A JavaScript error occurred in the main process" over a LOG LINE.
//
// This is not hypothetical: it crashed a dev instance on 2026-07-20 when the
// launching shell's pipe closed while RemoteServer was warning about unbridged
// remote channels. Any detached launch, piped log, or parent exiting first
// reproduces it in production.
//
// Registered at import time, before anything can log. Swallowing is correct
// here: if the pipe is gone there is nowhere to report, and the file logger in
// ./logger is the durable path anyway.
for (const stream of [process.stdout, process.stderr]) {
  stream.on('error', (err: NodeJS.ErrnoException) => {
    if (err?.code === 'EPIPE') return;
    // Anything else is unexpected — surface via the file log, never by
    // re-writing to the stream that just failed.
  });
}
import os from 'os';
import fs from 'fs';
import { SessionManager } from './session-manager';
import { ClaudeControlBridge } from './claude-control-bridge';
import { HookRelay, hookPipeName } from './hook-relay';
import { hookWindowTargets } from './hook-window-route';
import { WindowRegistry } from './window-registry';
import { PendingAcquireQueue } from './pending-acquire';
import { bindApp } from './ipc/app';
import { bindWindow } from './ipc/window';
import { pickLiveWindow } from './live-window';
import { bindDetach } from './ipc/detach';
import { bindBuddy } from './ipc/buddy';
import { registerIpcHandlers, cachedBuddyHelperStatus, refreshBuddyHelperStatus, setBuddyHelperLostHandler } from './ipc-handlers';
import { RemoteServer } from './remote-server';
import { createRuntime, type NativeRuntime } from './create-runtime';
import { createElectronPlatform, sendSyncEventToWindows } from './electron-platform';
import { RemoteConfig } from './remote-config';
import { LocalSkillProvider } from './skill-provider';
import { CommandProvider } from './command-provider';
import { shouldAutoApprove, shouldAutoApproveDocComment } from './permission-auto-approve';
import { trackOutsideComments, judgeCommentAsk } from './cc-outside-comments';
import { getPermissionOverrides, setForgetSessionAttention } from './app-signals';
import { IPC, type AttentionState, type AttentionSummary, type SessionOwnershipAcquired } from '../shared/types';
import { VITE_DEV_PORT } from '../shared/ports';
import { wireDevLoadRecovery } from './dev-load-recovery';
import { log, rotateLog } from './logger';
import { startPluginOffSwitch } from './plugin-blocklist';
import { applyWindowsUserToolsToEnv, userLocalToolsBinDir } from './prerequisite-installer';
import { isSmokeTest, reportWhenRendered } from './smoke-probe';
import { hangDeps, installCrashDiagnostics, reportPreviousCrashes, wireWindowHangDiagnostics } from './crash-diagnostics';
import { canDeliverToRenderer, sendToRenderer, wireRendererRecovery } from './renderer-recovery';
import { registerThemeProtocol } from './theme-protocol';
import { safeOpenExternal, secureAppWindow } from './window-hardening';
import { officeIpc } from './ipc/office'; // the table's Office channels reach the modules below through this (ipc/office.ts)
import { startOffice } from './office/office-boot';
import { getOfficeSessions, quitOfficeSessions } from './office/office-session-registry';
import { refuseCloseForUnsaved, refuseQuitForUnsaved, watchUnsavedEdits } from './unsaved-quit';
import { syncJournals } from './office/office-journal-sync';
import { createCloseGate } from './window-close-gate';
import { gatedQuit, onWillQuit, quitAfterTeardown, shutdownStep, requestInstallRestart, registerInstallExit, currentExitAction, takeUntrackForTeardown } from './app-restart';
import { createRestartToUpdate, type RestartDeps } from './update-restart';
import { moveHost } from './mesh/move-bridge';
import { meshMoveInProgress } from './mesh/super-host-role';
import { holdOnAllWindowsClosed, startSuperHostApp, superHostStartsHidden } from './super-host-app'; // the super-host's background life (tray, hidden start, quiet update); inert on every other computer
import { bindUpdateRestart } from './ipc/update';
import { isAppPageUrl } from './app-navigation';
import { FirstRunManager, markSetupCompleted, setupIsUsable, type FirstRunNativeDeps } from './first-run';
import { bindFirstRunManager } from './ipc/first-run';
// Sign in with ChatGPT (backend design 2026-09-05 §1): the account object is
// built HERE, inside createWindow, and handed to the IPC layer and both
// first-run managers. It needs its own SecretsStore over the same encrypted
// file ipc-handlers' store uses (precedent: mcp-reconciler.ts) — one file, one
// lock, two readers.
import { ChatGptAuth } from './providers/chatgpt-auth';
import { experimentGuardForProfile, openLunaAuthBrowser } from './providers/luna-request-guard';
import { SecretsStore } from './providers/secrets-store';
import { getSecretStorage } from './providers/secret-storage';
import { SyncService } from './sync-service';
import { setSyncService, getSyncConfig } from './sync-state';
// Cross-device sync spaces (spec 2026-07-03) — folder-based sync engine.
import { startSyncSpaces, stopSyncSpaces, setSyncSpacesRemoteBroadcaster, setSyncSpacesWindowBroadcaster, setSyncSpacesAuthStore, hubLeaseRequest, setSyncSpacesLeaseEventListener, getManagedRoots, syncSpacesSyncNowAwaited } from './sync-spaces/service';
import { loadSpaceBackupTargets } from './sync-spaces/backup-targets';
import { createGithubClient, setGithubClient } from './github-client';
// Plan 2b Task 8: conversation-lease lifecycle. The lease client coordinates
// which device "holds" a conversation so two devices don't append to the same
// transcript. Constructed in the main process (needs userData-scoped device id).
import { getDeviceIdentity, getMachineIdentity } from './device-identity';
import { createLeaseClient, sweepExpiredLeases, sweepLegacyLeaseDir, type LeaseClient } from './conversations/lease-client';
// Plan 2b Task 9: the requester-side takeover flow (ask-hand-off, poll, pull,
// acquire). Built here where deviceId + hubLeaseRequest + materializeOne +
// syncSpacesSyncNow are all reachable, then passed to registerIpcHandlers.
import { createRequesterTakeover } from './conversations/takeover';
import { upsertSelf } from './sync-spaces/device-registry';
// Conversation Store (Phase 2a): records + transcript sync ride the personal
// space. Imported statically like the sync-spaces stop so the non-async quit
// handler can call stopConversationStore() directly.
import { startConversationStore, stopConversationStore, materializeOne, resumeSweeps, HANDOFF_SYNC_TIMEOUT_MS } from './conversations/service';
import { runSlugRepair } from './conversations/slug-repair';
import { startChatsearchIndex, stopChatsearchIndex } from './chatsearch-index/index-service';
import { startOutboxDrain, stopOutboxDrain, type OutboxBroadcast } from './chatsearch-index/outbox-drain';
import { stopProjectWatchers } from './artifacts/project-watcher';
// One-time cleanup of the legacy sync-service's slug-symlink aggregation.
import { sweepProjectSymlinksOnce } from './conversations/symlink-sweep';
import { startTagRegistry } from './conversations/tag-registry-service';
// Welcome back (design 2026-09-24 §1): the per-install "sessions open at last
// shutdown" list. Its own file (userData, never synced) — see T1's WHY there.
import { createWelcomeBackStore, type WelcomeBackStore } from './welcome-back-store';
// Welcome back (design §4, plan T3): the in-app quit warning's request/answer
// state machine. Extracted so it can be unit-tested without a BrowserWindow —
// see close-request-manager.ts's header WHY.
import { createCloseRequestManager, createUpdatePromptTracker, applyCloseAnswer, UPDATE_REQUEST_KEY } from './close-request-manager';
import { randomUUID } from 'crypto';
import { createAuthStore } from './marketplace-auth-store';
import { registerMarketplaceApiHandlers } from './marketplace-api-handlers';
import { reconcileInstalls } from './install-reconcile';
import { startSocial, destroySocialHandlers } from './social-handlers';
import { initArcadeOps } from './arcade-handlers';
import { startVoice, shutdownVoiceHandlers } from './voice/voice-handlers';
import { BuddyWindowManager } from './buddy-window-manager';
import { createBuddyTray } from './buddy-tray';
import { BAR_SIZE, MASCOT_SIZE, CHAT_SIZE } from './buddy-bar-geometry';
// The KDE script that lets the buddy move itself on a Wayland desktop, and
// the lookup that asks KDE how much of the screen the taskbar has taken.
import { syncHelperOnLaunch, setExperimentKwinDisabled } from './kwin-helper';
import { WorkAreaResolver } from './buddy-work-area';
import { excludeFromCapture } from './window-exclude-capture';
import { getUpdateService, peekUpdateService } from './update-service';
import { startDailyHeartbeat } from './analytics-service';
import { loadConfigSync, setAppliedAtLaunch, setCachedGpu } from './performance-config';
import { perfMark, getPerfMarks } from './perf-marks';
import { startHitchRecorder, traceIpc, hitchLogDisabled, type HitchRecorder, type IpcTrace } from './hitch-recorder';
import { loadDefaultAppIcon } from './app-icon';
import { createDebouncedJsonWriter, flushDebouncedJsonWrites } from './debounced-json-writer';

// Perf lab instrumentation: perfMark() is a no-op unless YOUCODED_PERF_LOG is
// set, so these calls cost nothing in a normal launch. The names below are a
// wire contract with youcoded-dev/scripts/perf-lab, which parses them verbatim
// and derives each boot chore's duration from the gap between consecutive
// marks — so keep them in execution order and don't rename one in isolation.
//
// WHY "imports-done" and not "module-start": tsconfig sets "module": "commonjs",
// so TypeScript emits all 46 import declarations above as require() calls at the
// top of the file, in source order. Every transitive main-process dependency has
// therefore already been loaded and evaluated by the time this line runs — this
// mark is the END of the import phase, not the start of the module.
perfMark('main:imports-done');

// Hitch recorder (hitch-recorder.ts): the IPC trace must wrap ipcMain BEFORE any handler
// registers, so it is installed here at module level; the recorder itself starts in whenReady.
// Both are no-ops under YOUCODED_HITCH_LOG=0.
let hitchRecorder: HitchRecorder | null = null;
const hitchIpcTrace: IpcTrace | undefined = hitchLogDisabled() ? undefined : (() => { try { return traceIpc(ipcMain); } catch { return undefined; } })();

// Last-resort safety net for async work nobody awaited. The main process runs
// a lot of fire-and-forget I/O (watchers, poll timers, disk caches, loadURL);
// under Node's default --unhandled-rejections=throw a single stray rejection
// takes the whole app down, losing every open session. Logging and continuing
// is strictly better: the app stays up and the real reason lands in the log
// instead of a silent exit. These are NOT a license to drop .catch() at call
// sites — a rejection reaching here is a bug worth fixing at its source.
// Registering this listener is also what DISABLES Node's default conversion of
// an unhandled rejection into a fatal uncaughtException — so this one handler
// is the whole fix. No uncaughtException handler is added on purpose: a genuine
// synchronous throw can leave state corrupt, and swallowing it is worse.
process.on('unhandledRejection', (reason) => {
  log('ERROR', 'main', 'unhandled promise rejection', {
    reason: reason instanceof Error ? (reason.stack ?? reason.message) : String(reason),
  });
});

// Crash + hang capture. Must run before app.whenReady(): Crashpad has to be
// live before the child processes it watches are spawned. Dumps stay on the
// machine — see crash-diagnostics.ts.
installCrashDiagnostics();

// macOS and Linux Electron apps may inherit a minimal PATH that's missing
// common tool locations (Homebrew, nvm, Volta, pipx, cargo). macOS Finder/Dock
// only provides /usr/bin:/bin:/usr/sbin:/sbin. Linux Snap/Flatpak/some DEs may
// also strip user paths. Prepend common locations on both platforms.
if (process.platform === 'win32') {
  // Windows IS affected too (the old comment here claimed otherwise). The Claude
  // Code native installer drops claude.exe in %USERPROFILE%\.local\bin and does
  // NOT always register that dir on the user PATH — verified 2026-05-30: a real
  // first-run install printed "Native installation exists but
  // C:\Users\...\.local\bin is not in your PATH". which.sync('claude') only
  // resolves what's on process.env.PATH, so without this, both prereq detection
  // AND session launch fail (pty-worker forks inherit this process's PATH).
  // Prepend the dir so YouCoded finds Claude with zero user PATH edits.
  const localBin = path.join(os.homedir(), '.local', 'bin');
  const parts = (process.env.PATH ?? '').split(path.delimiter);
  if (!parts.includes(localBin)) {
    process.env.PATH = `${localBin}${path.delimiter}${process.env.PATH ?? ''}`;
  }
  // WHY (2026-10-02): setup now unpacks Git and Node.js into the user's own
  // folder instead of installing them system-wide, so no registry PATH names
  // them. Put them back on PATH every launch, or sessions lose them.
  applyWindowsUserToolsToEnv();
} else if (process.platform === 'darwin' || process.platform === 'linux') {
  const home = os.homedir();
  const extraPaths = [
    `${home}/.local/bin`,         // pipx, cargo, etc.
    `${home}/.nvm/current/bin`,   // nvm
    `${home}/.volta/bin`,         // Volta
    `${home}/.npm-global/bin`,    // npm global installs
    '/usr/local/bin',             // system-wide installs / Homebrew (Intel)
  ];
  if (process.platform === 'darwin') {
    extraPaths.unshift('/opt/homebrew/bin');  // Homebrew (Apple Silicon)
    // User-local Node installed by first-run installer (tarball extract,
    // no sudo). Must be on PATH at startup so node/npm/claude resolve on
    // subsequent launches without re-running the installer.
    extraPaths.unshift(
      `${home}/Library/Application Support/YouCoded/node/bin`,
    );
  } else {
    // WHY (2026-10-02): first-run installs Node on Linux into ~/.youcoded/node
    // (prerequisite-installer.ts userLocalNodeDir). Only macOS had its folder
    // here, so after the first relaunch from a menu launcher — which never
    // reads .bashrc — Claude Code and Terminal sessions could not find node.
    extraPaths.unshift(`${home}/.youcoded/node/bin`);
  }
  // WHY: the GitHub CLI is installed into the YouCoded tools folder. Menu
  // launchers never read .bashrc, so without this `gh` vanishes after relaunch.
  extraPaths.push(userLocalToolsBinDir());
  process.env.PATH = `${extraPaths.join(path.delimiter)}${path.delimiter}${process.env.PATH}`;
}


let mainWindow: BrowserWindow | null = null;
// Module-level ref so createAppWindow's 'closed' handler can reach the buddy
// manager (defined later inside the ready-handler closure). Assigned once
// during setup; `createAppWindow` uses it to hide the buddy when the last main
// window closes.
//
// WHY a concrete class, not an interface (2026-09-16): the `BuddyManager`
// interface existed so a second, one-window "overlay" implementation could be
// swapped in on Linux Wayland. That implementation was never reachable
// (`chooseBuddyStrategy` returned `windows` on every path) and was deleted;
// the three-window manager is the only one, on every platform.
let buddyManagerRef: BuddyWindowManager | null = null;
let cleanupIpcHandlers: (() => Promise<void>) | null = null;
// WHY: a window can close after registering IPC; cancel only that webContents' pending attempts.
let cancelWindowHandoffs: (webContentsId: number) => void = () => {};
// Sign in with ChatGPT: module scope only so runShutdown can dispose it (stops
// the usage poll, closes a lingering sign-in listener). Assigned in createWindow.
let chatgptAuth: ChatGptAuth | null = null;
// Welcome back (design §1): constructed in app.whenReady() (below), before
// createWindow() — module scope so registerIpcHandlers (called INSIDE
// createWindow) and runShutdown's flush (below) can both reach it.
let welcomeBackStore: WelcomeBackStore | undefined;
// Welcome back (design §4): the in-app quit warning's pending-request
// tracker. Module scope, constructed eagerly (unlike welcomeBackStore, it
// touches no disk) so createAppWindow's close handler can close over it
// however early a window is created.
const closeRequests = createCloseRequestManager({
  genId: () => randomUUID(),
});
const updatePromptTracker = createUpdatePromptTracker(closeRequests);
// Plan 2b Task 8: the conversation-lease client + this install's device identity.
// Constructed inside createWindow (before registerIpcHandlers) but referenced
// again in the app-ready sync block, so they live at module scope. The holder
// takeover handler is routed through a mutable ref that ipc-handlers fills in
// (it needs sessionIdMap, which is local to registerIpcHandlers).
let leaseClient: LeaseClient | null = null;
let deviceIdentity: { id: string } | null = null;
// The per-MACHINE id backing the device registry — distinct from deviceIdentity
// (per-INSTALL, for leases). null = no durable machine identity: register nothing.
let machineIdentity: { id: string } | null = null;
const holderTakeoverRef: { fn: (sessionId: string, from?: { deviceId: string; device: string }, transferNonce?: string) => void } = { fn: () => {} };
// WHY lazy root: the dev userData override is applied later, before the first session; never stage into the built app's profile.
const sessionManager = new SessionManager({ claudeControls: new ClaudeControlBridge(() => path.join(app.getPath('userData'), 'claude-control')) });

// Multi-window session ownership and singleton leader tracking: see window-registry.ts.
const windowRegistry = new WindowRegistry();

// Ownership handoffs that arrived before their target window could listen.
// See pending-acquire.ts for the full WHY — short version: `webContents.send`
// into a not-yet-mounted renderer is dropped, never queued, so a tear-off's
// handoff has to be pulled by the renderer rather than pushed at it.
const pendingAcquire = new PendingAcquireQueue<SessionOwnershipAcquired>();

// IDs in the registry are webContents.id values, NOT BrowserWindow.id values.
// BrowserWindow.fromId(webContentsId) silently returns null, so previously
// every peer-window send fell through to the mainWindow fallback (window 1
// received events meant for window 2/3/etc). Always look up via webContents.
function windowFromWcId(wid: number): BrowserWindow | null {
  const wc = webContents.fromId(wid);
  return wc ? BrowserWindow.fromWebContents(wc) : null;
}

// Broadcast the current window directory to every renderer whenever windows
// or ownership change. The directory drives the "Sessions in other windows"
// group in the switcher.
let currentLeaderId = -1;
function broadcastWindowState() {
  const dir = windowRegistry.getDirectory((id) => sessionManager.getSession(id));
  const newLeader = windowRegistry.getLeaderId() ?? -1;
  for (const wid of windowRegistry.getWindowIds()) {
    const win = windowFromWcId(wid);
    if (!win || win.isDestroyed()) continue;
    win.webContents.send(IPC.WINDOW_DIRECTORY_UPDATED, dir);
    if (newLeader !== currentLeaderId) {
      win.webContents.send(IPC.WINDOW_LEADER_CHANGED, newLeader);
    }
  }
  currentLeaderId = newLeader;
}
windowRegistry.on('changed', broadcastWindowState);


// Unique per launch (stale processes); where and why not /tmp: hookPipeName() in hook-relay.ts.
const pipeName = hookPipeName();
sessionManager.setPipeName(pipeName);
const hookRelay = new HookRelay(pipeName);
// WHY: a deleted socket file left new sessions on "Initializing session…" — re-create it per session.
sessionManager.on('session-created', () => { void hookRelay.ensureListening(); });
// Hold /reload-plugins broadcasts away from sessions whose TUI is showing a
// live permission/AskUserQuestion menu — typing into that menu presses Enter
// on the highlighted option and silently answers the prompt (stray-Enter fix).
sessionManager.setReloadPluginsGate((sessionId) => hookRelay.hasPendingPermission(sessionId));
// An ask for a session this app does not own can never show a card: pass it
// straight back to Claude Code's own prompt, undecided (hook-relay.ts).
hookRelay.setSessionGate((sessionId) => sessionManager.hasSession(sessionId));
const remoteConfig = new RemoteConfig();
const skillProvider = new LocalSkillProvider();
skillProvider.ensureMigrated();
// Fix (Track B minor hardening review): ensureBundledPluginsInstalled() and
// repairPackageVersions() both write ~/.claude/youcoded-skills.json's
// `packages` map. Firing them back to back with two bare `void` calls only
// stayed safe because reconcileBundledPlugins() (called by
// ensureBundledPluginsInstalled) suspends at its first `await this.fetchIndex()`
// before any recordPackageInstall/updatePackageVersion call, so repair's
// fully-synchronous body always ran to completion first by accident — add
// one `await` inside repairPackageVersions() later and the two would
// silently interleave writes to the same in-memory config object. Wrapping
// in an async IIFE makes the ordering explicit: repair (still synchronous
// today, so this costs nothing at boot) completes before reconcile is even
// started. See the WHY on repairPackageVersions() in skill-provider.ts for
// what breaks without the repair (permanently stale "Update available"
// state for every in-repo plugin other than the three bundled ids).
// Plugin off-switch (plugin-blocklist.ts): launch + hourly; open chats reload plugins on a change.
startPluginOffSwitch(skillProvider, () => sessionManager.broadcastReloadPlugins());
void (async () => {
  await skillProvider.repairPackageVersions();
  // Fire-and-forget: install bundled plugins if missing. Silent retry on
  // every launch. See docs/archive/specs/2026-04-20-bundled-default-plugins-design.md.
  void skillProvider.ensureBundledPluginsInstalled();
})();

// commandProvider is constructed after skillProvider so it can read skills
// for dedup. getProjectCwd returns the most recently active session's cwd,
// or null if no sessions exist yet.
const commandProvider = new CommandProvider(
  () => skillProvider.getInstalled(),
  () => {
    const sessions = sessionManager.listSessions();
    return sessions[0]?.cwd ?? null;
  },
);

// When skills change (plugin install/uninstall), invalidate the command
// cache so skill-name dedup re-evaluates.
skillProvider.setCacheInvalidationListener(() => commandProvider.invalidateCache());
// WHY (2026-10-01 one-core R5-2): the remote snapshot provider that used to be passed here (a copy of every window's chat
// state, requestMergedChatSnapshot) is gone: a phone fills each session from the computer's record through `session:open`.
// WHY (2026-09-29 one-core R1): built once in createWindow, read by RemoteServer through an accessor
// (module order: see remote-server.ts).
let nativeRuntime: NativeRuntime | null = null;
const platform = createElectronPlatform();
const remoteServer = new RemoteServer(sessionManager, hookRelay, remoteConfig, skillProvider, {
  getNativeRuntime: () => nativeRuntime,
  // The installed app serves the phone its built copy; a dev window serves live code unless
  // run-dev.sh --phone-build made a fresh copy (see choosePhonePageSource).
  serveBuiltPage: app.isPackaged || process.env.YOUCODED_REMOTE_BUILT === '1',
  getFocusSessionId: () => windowRegistry.getFocusSessionId(),
  // Phones join the window registry as members with negative ids (one-core R5-1, seam S6).
  audience: windowRegistry,
});

// WHY push and not poll: a bind failure happens once, seconds after launch, and a panel
// that is not open cannot poll for it. The indicator has to learn about it when it opens
// (getStatus) and while it is open (this).
remoteServer.onStatusChange((status) => {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(IPC.REMOTE_STATUS, status);
  }
});

setSyncSpacesWindowBroadcaster(sendSyncEventToWindows); // module load: no sync event can precede it

// Dev server URL — env override wins; otherwise compute from YOUCODED_PORT_OFFSET
// (via shared/ports.ts) so Vite and main stay in sync without a second env var.
const DEV_SERVER_URL = process.env.VITE_DEV_SERVER_URL || `http://localhost:${VITE_DEV_PORT}`;

// Dev-profile isolation: any non-empty YOUCODED_PROFILE marks this as a dev
// instance. userData is named after the profile so concurrent dev instances
// (e.g. YOUCODED_PROFILE=dev2) don't share state with each other or with the
// built app. The install-hooks gate below uses the same "profile set" test —
// positive match instead of a strict string compare so typos or variants
// (dev2, feature-x, etc.) can't accidentally re-enable hook installation.
// Must be called before app.whenReady().
const DEV_PROFILE = process.env.YOUCODED_PROFILE;
// WHY: reject unsafe experiment profiles before app.setPath or the built app's
// userData lookup; doing this in createWindow would be too late to protect it.
const LUNA_REQUEST_GUARD = experimentGuardForProfile(DEV_PROFILE, app.isPackaged,
  process.env.YOUCODED_LUNA_EXPERIMENT, process.env.LUNA_GUARD_URL);
// WHY: private HOME cannot isolate KWin's session bus, so the helper is off; and the tool
// jails read this variable, so clear it unless the experiment is fully active (installed app).
setExperimentKwinDisabled(Boolean(LUNA_REQUEST_GUARD));
if (!LUNA_REQUEST_GUARD) delete process.env.YOUCODED_LUNA_EXPERIMENT;
// Captured BEFORE the override below, so this is the BUILT app's userData dir even
// in a dev instance — Electron derives it from the app name, so nothing here has to
// hardcode 'youcoded' (a productName added to package.json would change it).
// It holds the machine identity backing the device registry: a dev profile READS
// this dir rather than minting its own id. See device-identity.ts.
const BUILT_APP_USER_DATA = app.getPath('userData');
if (DEV_PROFILE) {
  app.setPath('userData', path.join(app.getPath('appData'), `youcoded-${DEV_PROFILE}`));
  app.setName(DEV_PROFILE === 'dev' ? 'YouCoded Dev' : `YouCoded Dev (${DEV_PROFILE})`);
}
// WHY (review): a second launch of the SAME profile (a tray app that is hidden, a double-clicked icon, the login entry) used to open a second copy on the same data and the same Mesh identity.
// Electron keys the lock by userData, so dev instances with their own profile still run side by side. Placed after the profile override above on purpose.
if (!app.requestSingleInstanceLock()) app.quit();
else app.on('second-instance', () => { if (mainWindow && !mainWindow.isDestroyed()) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.show(); mainWindow.focus(); } });

// Dev-only window title suffix, so several concurrent dev instances are
// distinguishable in the OS taskbar / Alt-Tab / window switcher (the app's own
// titlebar is hidden, but the WM still uses this title). `YOUCODED_DEV_LABEL` is
// the human-readable descriptor run-dev.sh passes (e.g. "UI Consistency"); with
// no label we fall back to the profile so a dev window is never just "YouCoded".
// UNDEFINED in production (neither env var set) — the built app keeps the plain
// "YouCoded" title from index.html untouched.
const DEV_LABEL = process.env.YOUCODED_DEV_LABEL?.trim();
const DEV_WINDOW_TITLE =
  DEV_LABEL ? `YouCoded - ${DEV_LABEL}`
  : DEV_PROFILE && DEV_PROFILE !== 'dev' ? `YouCoded Dev (${DEV_PROFILE})`
  : DEV_PROFILE ? 'YouCoded Dev'
  : undefined;

// The name a buddy window carries when it is NOT being positioned by rename
// (i.e. everywhere except native-Wayland Linux with the helper running). It is
// exactly the title src/renderer/index.html supplies, so freezing the name here
// changes nothing anybody can see: buddy windows are frameless and kept out of
// the taskbar, and the only reason to freeze it at all is that the page's own
// title event would otherwise overwrite a rename mid-drag.
const BUDDY_WINDOW_TITLE = 'YouCoded';

// Windows AUMID alignment: electron-builder's NSIS installer stamps the Start
// Menu shortcut with an AppUserModelID derived from `appId`; matching it keeps the
// running app on the same taskbar button as a pin. Consequence (tested on Windows 11,
// 2026-10-04): with matching IDs the taskbar button wears the SHORTCUT's icon and
// BrowserWindow.setIcon() reaches only Alt+Tab and the title bar — the theme icon
// reaches the button through windows-taskbar-icon.ts instead. (An earlier version of
// this comment said matching made setIcon work on the taskbar; it does not.)
// Must be called before any BrowserWindow is created.
if (process.platform === 'win32') {
  app.setAppUserModelId('com.youcoded.desktop');
}

// Must be called before app.whenReady() — Electron requirement
protocol.registerSchemesAsPrivileged([
  // WHY: supportFetchAPI alone does not allow cross-origin fetch from the
  // renderer. Inline mascot rigs need the scheme in Chromium's CORS allowlist.
  { scheme: 'theme-asset', privileges: { bypassCSP: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
  // Office (design §3): a standard secure origin per document (workers, fetch, storage); no bypassCSP or service workers.
  // WHY no corsEnabled/stream (spike had both): a Task 6 dev run without them opened docx/xlsx/pptx and a pictured docx, loaded fonts,
  // saved typing, and a pptx's video clip played and seeked from asc/docmedia — the editor only fetches its own origin (no CORS).
  { scheme: 'office', privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

// The permission-overrides cache lives in app-signals.ts (2026-10-14): ipc-handlers.ts must not
// import this file, which starts the Electron app at module scope.

/**
 * First-run local models (2026-09-14): a finished local download hands setup on. Called by BOTH
 * first-run paths (a fresh install, and the late sign-in screen); `getManager` because the late one
 * creates its manager after this is wired.
 * WHY only the listener is left (2026-09-30 one-core R3-3): the setup channels themselves (local
 * setup's suggestion, connecting a model app already running) are table entries now
 * (main/ipc/first-run.ts); a progress subscription is not a channel, so it stays here.
 */
function wireSetupDownloadHandoff(getManager: () => FirstRunManager | null, deps: FirstRunNativeDeps): void {
  deps.models.on('download-progress', (p) => {
    void getManager()?.handleSetupDownloadProgress(p, deps).catch((e) => {
      log('WARN', 'FirstRun', 'Setup download hand-off failed', { error: String(e) });
    });
  });
}

function registerFirstRunIpc(
  mainWindow: BrowserWindow,
  firstRunManager: FirstRunManager,
  // Sign in with ChatGPT (backend design 2026-09-05 §5): the wizard's "Sign in
  // with ChatGPT" button routes through here to the SAME account object the
  // Settings card uses, so a sign-in finished in the wizard is signed in everywhere.
  chatgptAuth: ChatGptAuth,
) {
  // Push state updates to renderer
  firstRunManager.on('state-changed', (state) => {
    try {
      if (!mainWindow.isDestroyed()) {
        mainWindow.webContents.send(IPC.FIRST_RUN_STATE, state);
      }
    } catch {}
  });

  // launch-wizard just signals completion — the renderer transitions to normal
  // mode where the user clicks "New Session." No session auto-creation avoids
  // timing issues between the first-run UI transition and session event handling.
  firstRunManager.on('launch-wizard', () => {
    log('INFO', 'FirstRun', 'First-run complete, transitioning to normal app');
  });

  // WHY (2026-09-30 one-core R3-3): the request handlers (state, retry, start-auth, submit-api-key,
  // cancel-auth, skip) are table entries (main/ipc/first-run.ts); this hands them the manager.
  bindFirstRunManager({
    getManager: () => firstRunManager,
    getState: () => { try { return firstRunManager.getState(); } catch { return { currentStep: 'COMPLETE' }; } },
    chatgptAuth,
  });

  // Start the first-run flow (async, doesn't block)
  firstRunManager.run().catch((e) => {
    log('ERROR', 'FirstRun', 'Run failed', { error: String(e) });
  });
}

// Module-scope attention aggregator. Declared here (not inside app.whenReady)
// so both createAppWindow's 'closed' handler and the ipcMain.on handler inside
// app.whenReady can close over the same references.
//
// Key: webContents.id of the reporting window.
// Value: Map from sessionId → { attentionState, awaitingApproval }.
//
// Each renderer pushes updates via attention:report whenever the chat reducer's
// ATTENTION_STATE_CHANGED fires. Main aggregates and broadcasts
// session:attention-summary to all windows so buddy mascot can react.
type PerSessionAttention = {
  attentionState: AttentionState;
  awaitingApproval: boolean;
  // Derived dot color computed by the reporting renderer's sessionStatuses
  // useMemo. We just forward it — the main window owns the derivation so
  // the buddy's dot matches the main switcher's dot exactly.
  status?: import('../shared/types').SessionStatusDotColor;
};
const attentionReports = new Map<number, Map<string, PerSessionAttention>>();

// WHY (2026-09-07): split out of recomputeAndBroadcastAttention so the same
// aggregate can also be PULLED. SESSION_ATTENTION_SUMMARY is push-on-change
// only, so a window that just opened hears nothing until some session's state
// next flips — leaving a peer session that is already mid-turn reading gray in
// its switcher. Renderers call attention.getSummary() once on mount for the
// current snapshot (same pull-vs-race reason as detach.getDirectory).
function buildAttentionSummary(): AttentionSummary {
  const perSession: Record<string, PerSessionAttention> = {};
  let anyNeedsAttention = false;
  for (const byWin of attentionReports.values()) {
    for (const [sid, state] of byWin) {
      perSession[sid] = state;
      // 'ok' and 'session-died' are passive states — only non-ok, non-died
      // states (stuck, awaiting-input, shell-idle, error) plus active
      // awaiting-approval tools count as needing attention.
      if (state.awaitingApproval || (state.attentionState !== 'ok' && state.attentionState !== 'session-died')) {
        anyNeedsAttention = true;
      }
    }
  }
  return { anyNeedsAttention, perSession };
}

function recomputeAndBroadcastAttention(): void {
  const summary = buildAttentionSummary();
  const anyNeedsAttention = summary.anyNeedsAttention;
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(IPC.SESSION_ATTENTION_SUMMARY, summary);
  }
  // Dock/peek activity signal: attention pops a peeking buddy out.
  buddyManagerRef?.setAttentionNeeded(anyNeedsAttention);
  // A reply that finishes while the buddy chat is showing it was seen as it arrived.
  tellOwnerSeenInBuddy(summary);
}

/**
 * The buddy chat is open on a session whose dot is blue: tell the window that owns it the reply has been seen, so it
 * clears the blue the way switching to the session there does. WHY here: the owner window derives the colour every
 * screen shows (it alone knows what it has looked at), and nothing told it about the buddy (Destin, 2026-10-30:
 * "clicking into a session never clears blue status dots in the buddy"). Only on blue, so this costs a lookup per
 * summary and sends nothing once the dot is clear.
 */
function tellOwnerSeenInBuddy(summary: AttentionSummary): void {
  const sid = buddyManagerRef?.watchedSession();
  if (!sid || summary.perSession[sid]?.status !== 'blue') return;
  for (const [wcId, byWin] of attentionReports) {
    if (!byWin.has(sid)) continue;
    const wc = webContents.fromId(wcId);
    if (wc && !wc.isDestroyed()) wc.send(IPC.SESSION_SEEN_IN_BUDDY, sid);
  }
}

// 100ms debounce — coalesces bursts of classifier transitions so buddy
// doesn't get flooded when multiple sessions update in quick succession.
const debouncedBroadcastAttention = (() => {
  let t: NodeJS.Timeout | null = null;
  return () => {
    if (t) clearTimeout(t);
    t = setTimeout(recomputeAndBroadcastAttention, 100);
  };
})();

/** Called by ipc-handlers.ts on session-exit. WHY (2026-09-16, per-session-maps
 *  investigation): a session's entry in every window's attention report was
 *  only ever removed when THAT renderer volunteered `{ clear: true }`; a
 *  session that died without one (crash, takeover, window reload mid-turn)
 *  kept its last state in the aggregate for the life of the process, and a
 *  "needs you" state there kept the buddy's attention signal lit. */
function forgetSessionAttention(sessionId: string): void {
  let mutated = false;
  for (const byWin of attentionReports.values()) {
    if (byWin.delete(sessionId)) mutated = true;
  }
  if (mutated) debouncedBroadcastAttention();
}
setForgetSessionAttention(forgetSessionAttention); // ipc-handlers reaches it through app-signals.ts

// Shared BrowserWindow factory — used for the primary window AND for peer
// windows spawned by the detach subsystem. Keeps webPreferences, security
// hardening, and fullscreen relay consistent across every window so renderers
// don't have to guess which features are available.
function createAppWindow(opts?: { x?: number; y?: number; width?: number; height?: number; maximize?: boolean; inactive?: boolean; hidden?: boolean; buddy?: 'mascot' | 'chat' | 'bar'; buddyTitle?: string }): BrowserWindow {
  // WHY app-icon.ts: Windows gets the crisp multi-size .ico the installer uses.
  const icon = loadDefaultAppIcon(path.join(__dirname, '../../assets'));
  const isMac = process.platform === 'darwin';

  // Buddy windows use a pure-transparent Electron surface — the "glass"
  // effect is produced entirely in CSS (see buddy.css). We explored native
  // OS glass (Win 11 backgroundMaterial:'acrylic', macOS vibrancy) but
  // every path had deal-breakers:
  //   - Electron 41 frameless bug #38466/#39959: backgroundMaterial silently
  //     fails when applied at construction on frameless windows
  //   - OS-level fallback: Windows "Transparency effects" OFF or Energy
  //     Saver ON silently drops acrylic to a solid dark fallback, and we
  //     can't depend on user OS settings
  //   - Corner-sliver mismatch: OS ~8px radius vs CSS 18px radius leaves
  //     visible acrylic strips in the 4 corners
  // Instead, glass is faked in CSS via theme-driven panel tint + gradient
  // overlay + inner-edge highlight + drop shadow. Modern design systems
  // (Fluent, Material, Apple HIG) do this too — the "glass" readability
  // comes from surface tonality, not from crisp real-blur of content behind.
  // Tradeoff: the ~10% of the user's desktop visible through the bubble is
  // unblurred. Acceptable; nothing else is OS-independent.
  //
  // These flags together kill every OS paint source that could show as a
  // faint rectangle around transparent web content:
  //  - transparent:true + backgroundColor:'#00000000' = RGBA (0,0,0,0)
  //    native surface (Electron on some Win builds paints an opaque default
  //    behind web content without this)
  //  - thickFrame:false drops WS_THICKFRAME, which otherwise leaves a DWM
  //    shadow + window-animation chrome visible as a faint rectangle
  //  - roundedCorners:false: Windows 11 rounds frameless windows by default;
  //    on the 80×80 mascot that reads as a visible 8px radius border
  const buddyExtras: Electron.BrowserWindowConstructorOptions = opts?.buddy
    ? {
        transparent: true,
        frame: false,
        resizable: false,
        alwaysOnTop: true,
        hasShadow: false,
        skipTaskbar: true,
        backgroundColor: '#00000000',
        thickFrame: false,
        roundedCorners: false,
        autoHideMenuBar: true,
        // Exclude buddy windows from macOS Dock + Mission Control
        ...(isMac ? { type: 'panel' as const } : {}),
      }
    : {};

  // Buddy window dimensions. Every size comes from buddy-bar-geometry.ts so
  // the BrowserWindows and the positioning math can never drift apart — the
  // mascot and chat used to be hardcoded here and the comment had already gone
  // stale against the 112px bump.
  const buddyDimensions: { width?: number; height?: number } = opts?.buddy === 'mascot'
    ? { width: MASCOT_SIZE.width, height: MASCOT_SIZE.height }
    : opts?.buddy === 'chat'
    ? { width: CHAT_SIZE.width, height: CHAT_SIZE.height }
    : opts?.buddy === 'bar'
    ? { width: BAR_SIZE.width, height: BAR_SIZE.height }
    : {};

  const win = new BrowserWindow({
    width: buddyDimensions.width ?? opts?.width ?? 1200,
    height: buddyDimensions.height ?? opts?.height ?? 800,
    // WHY a minimum width (narrow-screens round 6, Destin: "the window should block itself from being made
    // smaller to prevent overlap"): below ~340px the top bar's ☰, name, terminal switch and window buttons
    // can no longer sit side by side. Buddy windows size themselves and keep no minimum.
    minWidth: opts?.buddy ? undefined : 340,
    x: opts?.x,
    y: opts?.y,
    icon,
    // A buddy window's NAME IS HOW IT GETS POSITIONED on native-Wayland Linux
    // (see shared/buddy-caption.ts), and it has to be right in the constructor:
    // the KWin helper decides whether to watch a window the instant the window
    // appears, so a window born nameless is never watched and the buddy would
    // appear and then refuse to move. Everywhere else buddyTitle is absent and
    // the window simply keeps the plain "YouCoded" name it has today.
    // Non-buddy windows keep the dev-only distinguishing title (DEV_WINDOW_TITLE).
    title: opts?.buddy ? (opts.buddyTitle ?? BUDDY_WINDOW_TITLE) : DEV_WINDOW_TITLE,
    titleBarStyle: opts?.buddy ? undefined : (isMac ? 'hiddenInset' as const : 'hidden' as const),
    // Live tear-off spawns this window mid-drag and needs the source window to
    // keep keyboard/pointer focus. show: false + showInactive() below prevents
    // the OS from focusing the new window on creation.
    // Buddy windows start hidden — BuddyWindowManager will show them explicitly.
    show: !opts?.inactive && !opts?.buddy && !opts?.hidden, // hidden: the super-host's start at login or after a quiet update (super-host-app.ts); the tray icon opens a window
    ...buddyExtras,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  // Record beachballs. A hung window is otherwise invisible: it keeps servicing
  // background work, so nothing in the app, the OS, or this log says anything is
  // wrong — which is exactly why the 2026-09-03 force quit was unexplainable.
  wireWindowHangDiagnostics(win, opts?.buddy ? `buddy:${opts.buddy}` : 'main');

  // Lift alwaysOnTop to 'screen-saver' level for buddy windows after construction.
  // 'screen-saver' is the highest reliable always-on-top level; floats over
  // minimized apps on Win/Mac/Linux. Applied after construction because
  // BrowserWindowConstructorOptions only supports boolean here.
  if (opts?.buddy) {
    win.setAlwaysOnTop(true, 'screen-saver');
    // Exclude buddy windows from OS-level screen capture. Lets the
    // capture-icon action screenshot the desktop underneath without a
    // hide-and-snap flicker, AND keeps the personal floater out of
    // screen shares / Zoom demos / OBS recordings. No-op on platforms
    // without native exclusion support (old Win10 builds, Linux) — the
    // capture handler falls back to opacity dimming in that case.
    excludeFromCapture(win);
  }

  // Keep the window's name stuck. index.html ships `<title>YouCoded</title>`,
  // which fires page-title-updated on load and would clobber the constructor
  // title; the renderer never sets document.title otherwise, so blocking that
  // one event is all it takes.
  //
  // WHY buddy windows are now included, where before they were explicitly
  // excluded: on native-Wayland Linux the buddy's name is the channel that
  // moves him, so the page load would overwrite his coordinates with the word
  // "YouCoded" a fraction of a second after he appeared — and he would sit
  // there, unmovable, for the rest of the session. On every other platform the
  // name it is pinned to is the very same "YouCoded" the page would have set,
  // so nothing observable changes.
  //
  // preventDefault BEFORE setTitle, always: register the block first and the
  // name we set can never be clobbered. Doing it the other way round is a real
  // bug this repo has already shipped once — in the since-deleted one-window
  // buddy overlay, found live on 2026-07-23.
  if (opts?.buddy) {
    win.on('page-title-updated', (e) => e.preventDefault());
    win.setTitle(opts.buddyTitle ?? BUDDY_WINDOW_TITLE);
  } else if (DEV_WINDOW_TITLE) {
    win.on('page-title-updated', (e) => e.preventDefault());
    win.setTitle(DEV_WINDOW_TITLE);
  }

  if (opts?.inactive) {
    win.webContents.once('did-finish-load', () => {
      if (win.isDestroyed()) return;
      // Re-assert the position right before showing — with show:false, some
      // Electron versions on Windows lose the constructor x/y by the time
      // showInactive() fires, leaving the window at default placement.
      if (opts.x != null && opts.y != null) win.setPosition(opts.x, opts.y);
      win.showInactive();
    });
  }

  // Security: only the app's own page may load here (preload exposure) — isAppPageUrl says why.
  win.webContents.on('will-navigate', (event, url) => {
    if (!isAppPageUrl(url, path.join(__dirname, '../renderer/index.html'), DEV_SERVER_URL)) event.preventDefault();
  });
  secureAppWindow(win, { devServerUrl: DEV_SERVER_URL, mainDir: __dirname, log }); // WHY: subframes skip will-navigate, and Electron grants every page permission by default (window-hardening.ts)
  // Security: deny window.open() but route safe http(s)/mailto to the OS browser
  win.webContents.setWindowOpenHandler(({ url }) => {
    // Rejects when the OS has no handler for the scheme — must not escape as an unhandled rejection.
    if (/^(https?:|mailto:)/i.test(url)) void safeOpenExternal(url).catch(() => {});
    return { action: 'deny' as const };
  });
  // Disable Chromium's pinch-to-zoom so our IPC zoom handler is the sole zoom path
  void win.webContents.setVisualZoomLevelLimits(1, 1).catch(() => {});

  if (opts?.maximize && !opts?.hidden) win.maximize();

  // Append mode query param for buddy windows so React can branch on the mode
  const modeQuery = opts?.buddy ? `?mode=buddy-${opts.buddy}` : '';
  if (!app.isPackaged) {
    // YOUCODED_DEV_URL lets dev launchers in the youcoded-dev workspace boot
    // the MAIN window straight into a specific path like ?mode=workbench —
    // avoids the DevTools location.href dance. The env var itself stays; only
    // the example changed when the tool-sandbox route was retired.
    // Only applies to the main window: buddy windows keep their own
    // ?mode=buddy-* routing so the override can't hijack them. Prod (file://)
    // is untouched because this whole branch runs under `!app.isPackaged`.
    const devUrlOverride = !opts?.buddy ? process.env.YOUCODED_DEV_URL : undefined;
    const devUrl = devUrlOverride || `${DEV_SERVER_URL}${modeQuery}`;
    // Rejections are recovered by wireDevLoadRecovery's did-fail-load handler;
    // the .catch only keeps them off the unhandled-rejection path.
    void win.loadURL(devUrl).catch(() => {});
    wireDevLoadRecovery(win, devUrl);
  } else {
    const load = () => win.loadFile(path.join(__dirname, '../renderer/index.html'), {
      search: modeQuery ? modeQuery.slice(1) : undefined,
    });
    // WHY: production used to log renderer death and leave the window blank.
    // Reuse normal boot/session:open; the backend sessions and approvals survive.
    if (!opts?.buddy) wireRendererRecovery(win, {
      load,
      shuttingDown: () => !!shuttingDown,
      offerRecovery: async () => {
        const result = await dialog.showMessageBox(win, {
          type: 'warning', buttons: ['Try again', 'Close window'], defaultId: 0, cancelId: 1,
          message: "This window couldn't be restored.",
          detail: 'Try restoring it again, or close this window. Closing the last window ends the app.',
          noLink: true,
        });
        if (result.response === 0) return true;
        if (!win.isDestroyed()) {
          // WHY: destroy bypasses the close gate; stop this window's sessions first.
          applyCloseAnswer({ close: true, reopen: true }, windowRegistry.sessionsForWindow(win.webContents.id), {
            untrack: (sid) => welcomeBackStore?.untrack(sid),
            destroySession: (sid) => sessionManager.destroySession(sid),
            releaseSession: (sid) => windowRegistry.releaseSession(sid),
          });
          win.destroy();
        }
        return false;
      },
    });
    void load().catch(() => {}); // did-fail-load drives recovery
  }

  // Auto-open DevTools in dev — the app's menu is nulled so F12/Ctrl+Shift+I
  // don't work by default. Opens detached so it doesn't steal window width.
  // Directory snapshot is pulled by the renderer via WINDOW_GET_DIRECTORY
  // once it mounts, so no push is needed here.
  if (!app.isPackaged) {
    win.webContents.on('did-finish-load', () => {
      if (!win.isDestroyed()) win.webContents.openDevTools({ mode: 'detach' });
    });
  }

  // Fullscreen state relay — per-window so macOS traffic-light padding is correct
  win.on('enter-full-screen', () => {
    if (!win.isDestroyed()) win.webContents.send('window:fullscreen-changed', true);
  });
  win.on('leave-full-screen', () => {
    if (!win.isDestroyed()) win.webContents.send('window:fullscreen-changed', false);
  });

  // Register with the ownership registry so per-session events can route here
  // and (main windows only) the switcher in other windows sees this window in
  // its directory. Buddy windows register as kind 'buddy' so they stay out of
  // the switcher's "Sessions in other windows" group — the floater is not
  // "another window" from the user's point of view — but subscriptions still
  // work (subscribe() rejects unknown ids).
  const wid = win.webContents.id;
  windowRegistry.registerWindow(wid, Date.now(), opts?.buddy ? 'buddy' : 'main');
  // Batch 2 (§2): the remote snapshot's focus follows the LAST focused main window
  // (the registry ignores buddies) — while someone is on the phone nothing is focused.
  win.on('focus', () => windowRegistry.noteFocused(wid));
  win.on('closed', () => {
    // WHY first, while the registry still knows this window: ends the chats the person agreed to end, only now that the
    // window is really gone (card #34: a close that a page guard vetoed used to end them anyway).
    closeGate.onClosed();
    cancelWindowHandoffs(wid);
    // Drop attention reports contributed by this window so stale session
    // states from a closed window don't persist in the aggregated summary.
    attentionReports.delete(wid);
    debouncedBroadcastAttention();
    pendingAcquire.forget(wid);
    nativeRuntime?.fills.forget(`w${wid}`); // a closed window is owed nothing (one-core R5-2)
    windowRegistry.unregisterWindow(wid);
    // Spec §7.6: "Buddy closes with main." If this was the last main window
    // (i.e., all remaining open windows are buddy windows), tear down the
    // buddy so Electron's window-all-closed handler can fire and the app
    // can quit cleanly on Win/Linux. Without this, closing the main window
    // leaves a floating mascot orphaned with no settings UI to reach — the
    // user has to force-quit via Task Manager, which the user just hit.
    if (!opts?.buddy && buddyManagerRef) {
      const mgr = buddyManagerRef;
      const remainingMain = BrowserWindow.getAllWindows().some((w) => {
        if (w === win) return false; // the one closing right now
        if (w.isDestroyed()) return false;
        // Our buddy windows are the two BuddyWindowManager owns. Anything
        // else is a main/peer window.
        return !mgr.isBuddyWindow(w);
      });
      if (!remainingMain) {
        mgr.hide();
      }
    }
  });

  // Confirm-on-close if this window still owns active sessions. Without the
  // prompt, closing a window silently kills every session it owns — which is
  // easy to do by accident and impossible to undo. A guard flag prevents the
  // prompt from re-firing after the user confirms.
  //
  // Welcome back (design §4, plan T3): this used to be a native
  // dialog.showMessageBox. Destin's review-2 call (S-dialog) replaced it with
  // an in-app prompt so it can also ask "bring these back next launch?" — a
  // native dialog can't render the app's own switch. Main now ASKS the
  // renderer (window:close-request) and awaits its answer
  // (window:answer-close) instead of blocking on the OS dialog itself.
  // The screen reloading or crashing takes an open quit prompt with it, and
  // with no timeout nothing else would ever settle that request — every later
  // X press would reuse it and the window could not be closed. Forget it, so
  // the next press asks again.
  // Main-frame, cross-document only: an embedded page (a preview iframe) or an
  // in-page hash change must not take down a prompt someone is reading.
  const forgetPage = () => {
    // WHY: page-specific work dies on reload, but session ownership must survive.
    closeRequests.dropFor(wid);
    updatePromptTracker.forget(wid); // its Restart-to-update prompt, if this window was showing it, died with the page
    pendingAcquire.suspend(wid);
    nativeRuntime?.fills.forget(`w${wid}`);
    cancelWindowHandoffs(wid);
    attentionReports.delete(wid);
    debouncedBroadcastAttention();
  };
  win.webContents.on('did-start-navigation', (details: { isMainFrame?: boolean; isSameDocument?: boolean }) => {
    if (details?.isMainFrame && !details.isSameDocument) forgetPage();
  });
  win.webContents.on('render-process-gone', forgetPage);
  // WHY: a window closed with the update question open must not leave it pending forever.
  win.on('closed', () => updatePromptTracker.forget(wid));
  // The close: the last window's unsaved files, then the sessions prompt (window-close-gate.ts).
  const closeGate = createCloseGate({
    buddy: !!opts?.buddy,
    // Whole-app quit wins over a pending prompt (design §4 step 5):
    // settlePendingCloseRequests() (called at the top of shutdownApp(), which
    // both before-quit and SIGTERM/SIGINT pass through) already resolved any
    // request THIS window had pending, and runShutdown()'s destroyAll() is
    // about to tear down every session anyway — a close event reaching here
    // once shuttingDown is set must ask nothing and let the window close.
    shuttingDown: () => !!shuttingDown,
    refuseForUnsaved: () => refuseCloseForUnsaved(win),
    syncJournals: () => (getOfficeSessions()?.hasFor(win.webContents.id) ? syncJournals(win.webContents) : null), // Office edits to the recovery journal first (≤1.5 s, Task 8 fix round 1)
    sessionIds: () => windowRegistry.sessionsForWindow(wid),
    ask: async (count) => {
      if (!canDeliverToRenderer(win.webContents)) {
        // WHY: a gone or still-loading page cannot draw the in-app close prompt.
        const result = await dialog.showMessageBox(win, {
          type: 'warning', buttons: ['Close window', 'Cancel'], defaultId: 1, cancelId: 1, noLink: true,
          message: 'Close this window?',
          detail: `${count} conversation${count === 1 ? '' : 's'} will stop and remain available to reopen.`,
        });
        return { close: result.response === 0, reopen: true };
      }
      return closeRequests.request(wid, count, (push) => {
        sendToRenderer(win.webContents, IPC.WINDOW_CLOSE_REQUEST, [push]);
      });
    },
    // The gate passes the sessions owned when the person confirmed AND still owned now: one
    // dragged away meanwhile (review T3) or started later is never ended.
    apply: (answer, ids) => applyCloseAnswer(answer, ids, {
      untrack: (sid) => welcomeBackStore?.untrack(sid),
      destroySession: (sid) => sessionManager.destroySession(sid),
      releaseSession: (sid) => windowRegistry.releaseSession(sid),
    }),
    isDestroyed: () => win.isDestroyed(),
    close: () => win.close(),
    ...hangDeps(win),
  });
  // A page's beforeunload veto cancelled the close. Observed only: preventDefault would override it.
  win.webContents.on('will-prevent-unload', () => closeGate.onUnloadPrevented());
  // A Windows logoff/shutdown closes our windows; that quit must never also install an update (#183 D4).
  (win as unknown as { on(e: string, l: () => void): void }).on('session-end', () => { systemShutdown = true; });
  win.on('close', (ev) => { void closeGate.onClose(ev); });

  return win;
}

function createWindow(firstRunManager?: FirstRunManager, hidden = false): OutboxBroadcast {
  mainWindow = createAppWindow({ maximize: true, hidden });
  // Perf lab: the renderer bundle has finished loading (not yet mounted).
  // Registered HERE, not in createAppWindow: createAppWindow also builds the
  // three detached/tear-off windows (and the buddy floaters), and the rig's log
  // parse is last-occurrence-wins — so a window detached hours later would
  // overwrite this mark and drag blankWindowMs with it. createWindow runs once, from
  // the app.whenReady() block. createAppWindow is synchronous and returns before
  // its loadURL/loadFile promise can settle, so this listener is still attached
  // in the same tick as the load call and cannot miss the event.
  mainWindow.webContents.once('did-finish-load', () => { perfMark('main:main-window:did-finish-load'); hitchRecorder?.noteMainWindowLoaded(); getUpdateService().onFirstWindowReady(); /* WHY: background update downloads wait 60 s after this so they never compete with startup (#183 T2) */ });
  // Installer launch check only (scripts/smoke-test.js): report whether the
  // main window actually rendered. Registered here for the same reason as the
  // perf mark above — the main window, not a detached or buddy window.
  if (isSmokeTest()) reportWhenRendered(mainWindow.webContents);

  // Plan 2b Task 8: construct the conversation-lease client. Lazy accessors —
  // the hub socket + managed roots don't exist yet at this point (they're wired
  // in the app-ready sync block below), so hubRequest/personalRoot read them
  // lazily. onTakeoverRequest routes through holderTakeoverRef, which
  // registerIpcHandlers fills in (it owns sessionIdMap).
  deviceIdentity = getDeviceIdentity(app.getPath('userData'));
  // Per-MACHINE id for the device registry, from the BUILT app's userData — so a
  // dev profile heartbeats the machine's real row instead of minting its own.
  // In the built app this resolves the id getDeviceIdentity just wrote; ordinary
  // dev profiles read across to the built app's dir. WHY: an opted-in Luna
  // experiment must not read that live file or register the real machine row.
  machineIdentity = LUNA_REQUEST_GUARD ? null : getMachineIdentity(BUILT_APP_USER_DATA);
  leaseClient = createLeaseClient({
    deviceId: deviceIdentity.id,
    deviceName: os.hostname(),
    // Lease files live in userData, NOT in the personal sync space. They are a
    // 30s-per-session heartbeat; while they lived in the space, every renew became
    // a git commit — 93% of all file-changes in the real Personal repo, 30k
    // commits / 673 MB, and the bloat pushed catch-up syncs past GIT_TIMEOUT so a
    // device that fell behind could never recover (2026-07-30).
    //
    // Resolved AFTER the DEV_PROFILE setPath above, so a dev instance gets its own
    // lease dir — deliberately matching deviceIdentity, which is also per-INSTALL
    // (dev + built app must stay distinguishable as lease holders).
    //
    // TRADE-OFF: the file is the fallback consulted when the HUB is down, and it
    // no longer reaches other devices. A peer's lease is now invisible in that
    // window, so query() reports free and the caller proceeds optimistically.
    // Accepted because the hub is the source of truth, the file was always
    // "best-effort", and a lease never BLOCKS anything (never-block rule) — it
    // only warns. Losing a warning in a narrow hub-down window is far cheaper
    // than an unusable backup repo.
    leaseDir: () => path.join(app.getPath('userData'), 'Leases'),
    hubRequest: hubLeaseRequest,
    onTakeoverRequest: (sid, from, transferNonce) => holderTakeoverRef.fn(sid, from, transferNonce),
  });
  // Nothing else ever deleted expired lease files — deleteLeaseFile only runs on a
  // clean release, so every crash/force-quit leaked one permanently (59 of 60 were
  // stale on the machine that surfaced this). Cheap, synchronous, dir-local.
  try { sweepExpiredLeases(path.join(app.getPath('userData'), 'Leases')); } catch { /* best-effort */ }

  // Plan 2b Task 9: build the requester-side takeover flow. It reuses the SAME
  // lease client (takeover/query/acquire), nudges a personal-space sync, pulls the
  // peer's final turn via materializeOne, and force-acquires through the hub
  // directly (the reviewed lease client has no force method). "Held by US" is now
  // decided inside query() via the per-install deviceId (self flag), so no
  // selfDevice label is threaded here — a hostname label would collide when two
  // installs share a hostname (the dev instance + built app dogfood gate).
  const requester = createRequesterTakeover({
    leaseClient,
    // Waits for the push to land (the requester pulls the holder's final turn
    // right after this), bounded so a slow network can't wedge the resume.
    syncNow: () => syncSpacesSyncNowAwaited('personal', HANDOFF_SYNC_TIMEOUT_MS),
    materializeOne: (id) => materializeOne(id),
    forceAcquire: (id) => hubLeaseRequest('force-acquire', id, deviceIdentity!.id),
    delay: (ms) => new Promise((r) => setTimeout(r, ms)),
  });

  // Sign in with ChatGPT (backend design 2026-09-05 §1, §6). The kill switch
  // (read here for the account object; also read in create-runtime.ts, headless-boot.ts, preload.ts
  // and remote-server.ts — corrected 2026-12 hygiene, it was never "read once"):
  // YOUCODED_CHATGPT=0 turns the whole feature off. Built HERE, after the dev-profile userData
  // override near the top of this file and never beside `remoteServer` (built before that override:
  // an instance there would read/write the BUILT app's native-secrets.json and chatgpt-account.json
  // from a dev instance). Constructed even under the switch: it is the file reader the launch-time
  // auth check needs, so a ChatGPT-only install is not locked out; createRuntime applies the
  // switch to everything user-facing.
  const chatgptEnabled = process.env.YOUCODED_CHATGPT !== '0';
  chatgptAuth = new ChatGptAuth({
    userDataDir: app.getPath('userData'),
    secrets: new SecretsStore(app.getPath('userData'), platform.secretStorage),
    appVersion: app.getVersion(),
    // WHY: this isolated experiment's request ceiling must refuse a model
    // dispatch before the provider fetch; never enable it in the built app.
    beforeModelRequest: LUNA_REQUEST_GUARD,
    openExternal: (url) => LUNA_REQUEST_GUARD ? openLunaAuthBrowser(url, process.env.LUNA_HOST_BROWSER_HOME ?? '') : safeOpenExternal(url).then(() => undefined),
    // The object still exists under the kill switch (the launch check reads the
    // account file through it), but it must not talk to OpenAI: the poll
    // refreshes the token, and a rejected refresh deletes the saved sign-in.
    // Turning the feature off must never sign anyone out (review T4 F1).
    pollUsage: chatgptEnabled,
    // WHY: OpenAI's official route is built in but OFF until the Codex route breaks (Destin, 2026-10-05; chatgpt-route-watch.yml).
    route: process.env.YOUCODED_CHATGPT_ROUTE === 'official' ? 'official' : 'codex',
  });

  // One-core R1: the runtime is built where registerIpcHandlers used to build it inline; both doors get this one.
  nativeRuntime = createRuntime({ userDataDir: app.getPath('userData'), appVersion: app.getVersion(), platform, chatgptAuth, sessionManager, browser: browserToolService() });
  const ipcWiring = registerIpcHandlers(ipcMain, sessionManager, mainWindow, skillProvider, commandProvider, hookRelay, remoteConfig, remoteServer, windowRegistry,
    { client: leaseClient, setHolderTakeover: (fn) => { holderTakeoverRef.fn = fn; }, requester,
      deviceId: deviceIdentity.id, machineId: machineIdentity?.id ?? '' },
    nativeRuntime, welcomeBackStore);
  cleanupIpcHandlers = ipcWiring.cleanup;
  watchUnsavedEdits(); // unsaved files refuse a quit before teardown (unsaved-quit.ts, fix rounds 9–10)
  cancelWindowHandoffs = (id) => ipcWiring.handoffAttempts?.cancelOwner(`window:${id}`);
  const hasUsableProvider = ipcWiring.hasUsableProvider;

  if (firstRunManager) {
    registerFirstRunIpc(mainWindow, firstRunManager, chatgptAuth);
    wireSetupDownloadHandoff(() => firstRunManager, ipcWiring.firstRunDeps);
  } else {
    // Not a first-run — but verify Claude Code can actually run.
    // If auth is missing, re-trigger first-run at the auth step so the user
    // isn't dropped into an app that can't create sessions.
    // Lazy auth verification — on the first getState() call from the renderer,
    // check if Claude Code is actually authenticated. If not, spin up the
    // first-run flow at the auth step. This handles: user quit mid-auth,
    // user installed toolkit manually but never logged in, corrupted state, etc.
    let lateFirstRunManager: FirstRunManager | null = null;
    let lateAuthCheck: Promise<any> | null = null;
    // WHY (2026-09-30 one-core R3-3): first-run:state is a table entry (main/ipc/first-run.ts); this is the
    // answer it gives when no wizard was needed at launch, and the manager it hands the other channels.
    const lateFirstRunState = () => {
      // If we already spun up a late first-run manager, delegate to it
      if (lateFirstRunManager) {
        try { return lateFirstRunManager.getState(); }
        catch { return { currentStep: 'COMPLETE' }; }
      }
      // One-time async auth check — share the promise so concurrent calls
      // (e.g., React StrictMode double-mount) don't register duplicate handlers
      if (!lateAuthCheck) {
        lateAuthCheck = (async () => {
          try {
            // Provider-aware since Sign in with ChatGPT (backend design
            // 2026-09-05 §5, review R3-2). This branch removed the wizard's
            // Skip link, so forcing AUTHENTICATE here is a lock-out, not a
            // nudge — and the old Claude-only check would have locked out a
            // ChatGPT-only install (every launch), an install running on an
            // OpenRouter key, and anyone whose `claude` CLI broke. Order is
            // load-bearing: the two LOCAL reads first, the `claude auth status`
            // spawn last, so a signed-in ChatGPT account never pays for it.
            // chatgptAuth is read directly (not via the registry row) so the
            // kill switch, which removes the row, cannot lock anyone out either.
            const { detectAuth } = require('./prerequisite-installer');
            const usable = await setupIsUsable({
              isSignedIn: () => chatgptAuth!.isSignedIn(),
              hasUsableProvider,
              detectAuth,
            });
            if (usable) return { currentStep: 'COMPLETE' };

            // Auth missing — spin up first-run at the auth step
            log('WARN', 'Main', 'Setup complete but auth missing — showing auth screen');
            // Record that setup itself is DONE before demoting the wizard's
            // saved step. WHY: forceStep() overwrites the saved step (COMPLETE)
            // with AUTHENTICATE and writes it to disk. If the user closes the
            // window without signing in, the next launch sees a state file that
            // no longer says COMPLETE and treats this months-old install as a
            // brand-new machine — re-running the Node/Git/Claude installers and,
            // with the Skip link gone, stranding them on a "Try again" screen.
            // With the flag set, the next launch comes back through THIS check.
            markSetupCompleted();
            lateFirstRunManager = new FirstRunManager();
            lateFirstRunManager.forceStep('AUTHENTICATE');
            wireSetupDownloadHandoff(() => lateFirstRunManager, ipcWiring.firstRunDeps);

            // Wire up events (but skip FIRST_RUN_STATE — the table's first-run:state answers from here)
            lateFirstRunManager.on('state-changed', (state) => {
              try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(IPC.FIRST_RUN_STATE, state); } catch {}
            });
            lateFirstRunManager.on('launch-wizard', () => {
              log('INFO', 'FirstRun', 'Late first-run complete, transitioning to normal app');
            });

            return lateFirstRunManager.getState();
          } catch {
            return { currentStep: 'COMPLETE' }; // Can't check — don't block
          }
        })();
      }
      return lateAuthCheck;
    };
    // The other first-run channels find the late manager through getManager, and the ChatGPT arm stays
    // gated on the kill switch (an ungated arm would open a browser tab and bind port 1455 with the
    // feature turned off — review T4 F3).
    bindFirstRunManager({ getManager: () => lateFirstRunManager, getState: lateFirstRunState, chatgptAuth: chatgptEnabled ? chatgptAuth : null });
  }

  // Adversarial review 2026-09-27, finding #2: `shouldAutoApproveDocComment`
  // must recognize THIS session's own doc-comments MCP server by an
  // unpredictable, per-session id, never a fixed, guessable, checked-into-a-
  // repo-able string. `session-manager.ts`'s `doc-comments-mcp-attached`
  // event (a PRIVATE event, never forwarded to the renderer — see its own
  // emit-site comment) carries the id generated at deploy time; this map
  // answers "which id is legitimate for this session" when a PermissionRequest
  // for it arrives below. Cleared on session-exit so a reused session id
  // (there is none today, but nothing here should assume it) can't inherit a
  // stale entry.
  const docCommentsServerIdsBySession = new Map<string, string>();
  sessionManager.on('doc-comments-mcp-attached', (sessionId: string, _cwd: string, _token: string, serverId: string) => {
    docCommentsServerIdsBySession.set(sessionId, serverId);
  });
  sessionManager.on('session-exit', (sessionId: string) => {
    docCommentsServerIdsBySession.delete(sessionId);
  });
  trackOutsideComments(sessionManager, hookRelay);

  // The windows' leg of a Claude Code hook event: the window that owns the session, else the main window; an event that ENDS an ask also reaches the
  // watching buddy chat (hook-window-route.ts). WHY here and not in publish (one-core R5-2): publish delivers the phones' leg and the record.
  const sendHookToOwner = (skip: boolean) => (sessionId: string, channel: string, args: unknown[], hold?: (windowId: number, deliver: () => void) => boolean) => {
    if (skip) return; // an auto-approved ask never reached any window
    const ownerId = windowRegistry.getOwner(sessionId);
    const win = ownerId != null ? windowFromWcId(ownerId) : null;
    const target = win && !win.isDestroyed() ? win : survivingMainWindow(mainWindow, windowRegistry, windowFromWcId);
    // WHY: window 1 may be closed while another window is open; fall back to a surviving main window so an ownerless session's hook still lands.
    for (const wid of hookWindowTargets(args[0] as { type?: string }, target ? target.webContents.id : null, windowRegistry.getSubscribers(sessionId))) {
      const w = windowFromWcId(wid);
      const deliver = () => { if (w && !w.isDestroyed()) w.webContents.send(channel, ...args); };
      if (!hold?.(wid, deliver)) deliver();
    }
  };

  // Forward hook events to renderer
  hookRelay.on('hook-event', (event) => {
    // Auto-approved asks are answered here and never shown in a window; a phone has always been told about them anyway.
    let autoApproved = false;
    // In bypass mode (--dangerously-skip-permissions), Claude Code handles most
    // permissions natively. But a few things still fire PermissionRequest:
    //   - Protected path writes (.git/, .bashrc, .claude/ except commands/agents/skills/worktrees)
    //   - Compound commands with cd + output redirection (path resolution bypass protection)
    //   - Compound commands with cd + git (bare repository attack protection)
    //   - AskUserQuestion (needs actual user input)
    //
    // Title hooks are always auto-approved. Other categories are auto-approved
    // only if the user has enabled the corresponding override in Advanced settings.
    // AskUserQuestion always goes to the chat UI (needs real user input).
    if (event.type === 'PermissionRequest') {
      const toolName = event.payload?.tool_name as string;
      const toolInput = event.payload?.tool_input as Record<string, unknown> | undefined;
      const requestId = event.payload?._requestId as string;
      // Claude Code's OWN live permission mode ('default'|'acceptEdits'|
      // 'bypassPermissions'|'plan'|'dontAsk'|'auto') — part of every hook
      // payload's common base shape (confirmed against the installed CLI
      // binary's embedded schema, cc-dependencies.md), so it was already
      // riding in `event.payload` with nothing reading it until now. Optional
      // by the CLI's own schema — absent reads as `undefined`, which
      // shouldAutoApproveDocComment treats as "don't know, don't approve."
      const permissionMode = event.payload?.permission_mode as string | undefined;
      // This session's own doc-comments MCP server id (finding #2) —
      // `undefined` for a session that never got one (a non-Claude-Code
      // provider, or a failed deploy), which `shouldAutoApproveDocComment`
      // treats as "can't verify, never approve."
      const docCommentsServerId = docCommentsServerIdsBySession.get(event.sessionId);

      // The whole decision lives in permission-auto-approve.ts (pure, tested).
      // It NEVER allows AskUserQuestion or ExitPlanMode: both need the user's
      // own answer, and Claude Code ignores a hook "allow" for them — an
      // auto-allow there only removed the card while Claude Code's own menu
      // stayed live with the send gate open (review 2026-09-23).
      //
      // doc-comments build design §5.2a (decided option 1): a doc-comment
      // mutation tool (claude-code-doc-comments-mcp.ts, T9a/T9b) targeting a
      // plain-text/markdown/code file is auto-approved UNCONDITIONALLY — not
      // gated behind `permissionOverrides` the way the categories below are,
      // because that case is meant to never prompt in any mode. A Word/Excel
      // target is auto-approved only when `permissionMode` is one Claude Code
      // itself already treats as a frictionless file-edit mode (acceptEdits/
      // bypassPermissions); `plan`, `default`, an unrecognized mode, or a
      // missing `permissionMode` all fall through to the ordinary ask below
      // (see permission-auto-approve.ts's own header for the full reasoning).
      // Card #207: a comment tool aimed at a file outside the project asks
      // with the outside-file card (or is approved by this chat's earlier
      // "Allow for this chat"); an in-project comment read is approved here
      // now that it is no longer pre-allowed. 'ask' must beat the rules
      // below, which would otherwise wave a plain-file comment change through.
      const commentAsk = judgeCommentAsk(event);
      if (requestId && commentAsk !== 'ask' && (commentAsk === 'approve' || shouldAutoApproveDocComment(toolName, toolInput, permissionMode, docCommentsServerId) || shouldAutoApprove(toolName, toolInput, getPermissionOverrides()))) {
        hookRelay.respond(requestId, { decision: { behavior: 'allow' } });
        autoApproved = true;
      }
    }

    // WHY publish (one-core R5-2): a Claude Code ask used to reach the windows here and the phones through RemoteServer's own
    // listener, so the record (which a fill is answered from) only heard it while remote access was on. One publish numbers it,
    // records it and delivers it to the phones that watch this session; the windows' leg stays exactly the route this
    // listener always used (see sendHookToOwner).
    ipcWiring.publish(event.sessionId, IPC.HOOK_EVENT, event, { windows: sendHookToOwner(autoApproved) });
  });

  // Tell the renderer a held ask ended without a user decision, and WHY:
  // 'app-timeout' (the app's own 2h hold answered with a deny) or
  // 'hook-closed' (the far end went away; Claude Code's own menu may still be
  // on screen, so the card keeps waiting). See hook-relay.ts.
  hookRelay.on('permission-expired', (sessionId: string, requestId: string, reason?: string) => {
    const evt = {
      type: 'PermissionExpired',
      sessionId,
      // _reason rides INSIDE the payload — no channel shape change, and an
      // older remote client simply ignores it (and resolves the card, the
      // safe default in chat-reducer.ts).
      payload: { _requestId: requestId, _reason: reason },
      timestamp: Date.now(),
    };
    // Same route and same record as hook-event above; the phones hear the expiry too (they used to, through RemoteServer's own
    // listener). `_reason` rides inside the payload, so an older phone ignores it and resolves the card, the safe default.
    ipcWiring.publish(sessionId, IPC.HOOK_EVENT, evt, { windows: sendHookToOwner(false) });
  });
  return ipcWiring.outboxBroadcast; // for startOutboxDrain (chatsearch): its flag/note/tag pushes
}

// WHY (2026-10-01 one-core R3-8): the window, detach and drag channels (window:answer-close, window:open-detached,
// session:detach-*, session:drag-*, detach:claim-pending, ...) are table entries (main/ipc/window.ts, detach.ts). They lean on
// this file's window plumbing (creating a window, the ownership registry, the pending-claim queue, the close-request
// queue), so those stay here and are handed over once.
function bindWindowPlumbing() {
  // Welcome back (design §4, plan T3): the renderer's answer to a window:close-request push. closeRequests routes the
  // answer to the right pending entry by requestId, so one hand-over serves every window.
  bindWindow({ answerClose: (answer) => closeRequests.answer(answer.requestId, { close: answer.close, reopen: answer.reopen }) });
  // Restart to update (#183 T3): sessions counted across every window; the question goes to the main window under
  // its OWN request key, so it never shares a slot with a window's close prompt.
  const restartDeps: RestartDeps = {
    service: () => getUpdateService(),
    allSessionIds: () => windowRegistry.getWindowIds().flatMap((id) => windowRegistry.sessionsForWindow(id)),
    ask: async (count) => {
      // WHY pickLiveWindow: window 1 may be closed while another stays open; the dead reference hid the prompt.
      const win = pickLiveWindow(null, mainWindow);
      if (!win || !canDeliverToRenderer(win.webContents)) return { close: false };
      updatePromptTracker.shownIn(win.webContents.id);
      return closeRequests.request(UPDATE_REQUEST_KEY, count, (push) => sendToRenderer(win.webContents, IPC.WINDOW_CLOSE_REQUEST, [push]), { reason: 'update' });
    },
    shuttingDown: () => !!shuttingDown,
    quitForUpdate: (untrack, installsAtExit) => requestInstallRestart(() => app.quit(), untrack, installsAtExit),
  };
  bindUpdateRestart(createRestartToUpdate(restartDeps));
  // WHY here: the super-host's tray, quiet update and login entry need the same restart deps and the window maker; every one of them stays idle unless this computer holds the role
  startSuperHostApp({ restartDeps, openWindow: () => { if (mainWindow && !mainWindow.isDestroyed()) { mainWindow.show(); mainWindow.focus(); } else mainWindow = createAppWindow({ maximize: true }); }, replyRunning: () => moveHost()?.anyReplyRunning?.() ?? false, moveInProgress: meshMoveInProgress });
  bindDetach({ windowRegistry, sessionManager, pendingAcquire, fills: nativeRuntime?.fills, createAppWindow, windowFromWcId });
}

// Apply GPU preference. Reads ~/.claude/youcoded-performance.json synchronously.
// Default (file missing OR preferPowerSaving=false) → request the discrete GPU.
// preferPowerSaving=true → request the integrated GPU.
// These are hints to Chromium; the OS may still override (Windows Settings →
// Graphics, NVIDIA Control Panel). The "Restart to apply" notice in
// SettingsPanel uses appliedAtLaunch — set here — to know whether the running
// process matches the on-disk config.
{
  const perf = loadConfigSync();
  if (perf.preferPowerSaving) {
    app.commandLine.appendSwitch('force-low-power-gpu');
  } else {
    app.commandLine.appendSwitch('force-high-performance-gpu');
  }
  setAppliedAtLaunch(perf.preferPowerSaving);
}

// Dev-only debugging aid: YOUCODED_DEVTOOLS_PORT=9223 opens Chromium's
// remote-debugging port so scripts/cdp-eval.mjs can inspect live renderers
// (localhost-only; never enabled in packaged builds — the double gate below).
// Added 2026-07-23 while diagnosing the dead buddy overlay on Wayland.
if (!app.isPackaged && process.env.YOUCODED_DEVTOOLS_PORT) {
  app.commandLine.appendSwitch('remote-debugging-port', process.env.YOUCODED_DEVTOOLS_PORT);
}

// NOTE — do NOT add `--disable-features=EvictionThrottlesDraw` here for a
// transparent window (2026-07-23 lesson from the since-deleted buddy overlay,
// full matrix in the workspace's
// docs/archive/investigations/2026-07-23-buddy-overlay-wayland-presentation.md):
// a delayed-content probe on the X11 backend froze without that switch and
// was "fixed" by it — but the probe was silently running XWayland, and on
// the app's REAL backend (native Wayland) the switch has the exact opposite
// effect: it FREEZES the transparent overlay's presentation on its first
// blank commit. Native Wayland needs no feature switch at all (verified on
// 41.10.3 and 43.2.0). Ground-truth the ozone backend before trusting any
// transparency probe on this machine.

// `void`, not a .catch(): a bootstrap failure has no meaningful local recovery,
// and the unhandledRejection listener registered at the top of this file logs
// it and keeps the app alive rather than exiting silently.
void app.whenReady().then(async () => {
  perfMark('main:when-ready');
  // WHY here, before createWindow: the first window's did-finish-load must find the recorder.
  hitchRecorder = startHitchRecorder({
    userDataDir: app.getPath('userData'), appVersion: app.getVersion(), isPackaged: app.isPackaged, ipcMain,
    getWindowCount: () => BrowserWindow.getAllWindows().length,
    getSessionCount: () => sessionManager.listSessions().length,
    getAppMetrics: () => app.getAppMetrics(),
    getMarks: getPerfMarks,
    processStartMs: () => process.getCreationTime?.() ?? Date.now() - process.uptime() * 1000,
    trace: hitchIpcTrace,
  });
  // A sleep or lock makes the event-loop monitor's numbers span hours: tell the recorder to discard them.
  const slept = () => hitchRecorder?.noteSleep();
  powerMonitor.on('shutdown', () => { systemShutdown = true; }); // an OS shutdown must never also install an update (#183 D4)
  powerMonitor.on('suspend', slept); powerMonitor.on('resume', slept); powerMonitor.on('lock-screen', slept); powerMonitor.on('unlock-screen', slept);
  await rotateLog();
  perfMark('main:chore:rotate-log:done');

  // After rotateLog so the line survives the trim, not before it.
  reportPreviousCrashes();

  // Fire-and-forget: never await. Respects the opt-out in About → Privacy
  // internally and fails silently on any network issue. Keeps sending one per
  // UTC day while the app stays open (see startDailyHeartbeat).
  startDailyHeartbeat();

  // Cache the GPU device list once. Used by the Performance section in
  // SettingsPanel to decide whether to render (hidden on single-GPU systems)
  // and to surface a "Detected GPUs: ..." line under the toggle. Async
  // because getGPUInfo can take 1-2s on first call; the IPC handler returns
  // multiGpuDetected:false until this resolves.
  app.getGPUInfo('complete').then((info: unknown) => {
    const list: string[] = [];
    // Electron's GPUInfo shape uses `gpuDevice` (singular array). Names live
    // in auxAttributes.glRenderer for the active device, but device-level
    // names are not always populated — fall back to a vendor/device-id hint.
    if (info && typeof info === 'object') {
      const gpuDevice = (info as { gpuDevice?: Array<Record<string, unknown>> }).gpuDevice;
      const aux = (info as { auxAttributes?: Record<string, unknown> }).auxAttributes;
      if (Array.isArray(gpuDevice)) {
        for (const d of gpuDevice) {
          const renderer = typeof aux?.glRenderer === 'string' && d.active === true
            ? (aux.glRenderer as string)
            : null;
          const fallback = `GPU vendor=${d.vendorId ?? '?'} device=${d.deviceId ?? '?'}`;
          list.push(renderer ?? fallback);
        }
      }
    }
    setCachedGpu(list);
  }).catch((err: unknown) => {
    log('WARN', 'Main', 'getGPUInfo failed — GPU list unavailable', { error: String(err) });
    setCachedGpu([]);
  });

  // --- First-run detection (wrapped in try/catch — never breaks the app) ---
  let firstRunManager: FirstRunManager | undefined;
  let isFirstRun = false;
  try {
    isFirstRun = FirstRunManager.isFirstRun();
    if (isFirstRun) firstRunManager = new FirstRunManager();
  } catch (e) {
    log('ERROR', 'Main', 'First-run detection failed, skipping', { error: String(e) });
    isFirstRun = false;
  }
  // Perf lab: everything between rotate-log and here — kicking off
  // startDailyHeartbeat() (whose readState + deviceIdHash run synchronously on
  // this stack, before its first await), the app.getGPUInfo('complete') call, and
  // first-run detection's up-to-two readFileSync + JSON.parse — used to be billed
  // to the install-hooks chore, because the rig measures each chore as
  // mark[n] − mark[n−1]. This mark makes that prelude work show up as itself.
  perfMark('main:chore:prelude:done');

  // Install hook relay entries in Claude Code settings.
  //
  // Skipped in dev profile so that running `npm run dev` from a worktree
  // doesn't overwrite ~/.claude/settings.json with paths under that worktree
  // — those paths break the user's installed app the moment the worktree is
  // removed. Dev piggybacks on whatever hook paths the built app last wrote.
  //
  // WHY one call (2026-09-16 audit W3/D5): the scripts are staged once per
  // build (a version stamp in the stable dir) and the settings entries are
  // written only when they differ; `repaired` replaces the pre-scan that used
  // to parse the file a second time just to log a stale-path warning — the
  // diagnostic for the "stuck on Initializing" symptom after a removed dev
  // worktree.
  let installLocked = false; // card #11 b: a locked settings.json is retried once in the background (startLaunchSettingsRetry), never by waiting longer here
  if (!process.env.YOUCODED_PROFILE) {
    try {
      const { runInstallHooksChore } = require('./launch-settings-chores');
      const r = await runInstallHooksChore({ version: app.getVersion(), packaged: app.isPackaged });
      installLocked = r.refused === 'locked';
      if (r.skippedWorktree) log('WARN', 'Main', 'Hook scripts live inside a dev worktree — install-hooks skipped (set YOUCODED_PROFILE when running dev)');
      else {
        if (r.repaired > 0) log('WARN', 'Main', 'Stale hook commands repaired', { count: r.repaired });
        if (r.repairedFile) log('WARN', 'Main', 'Claude settings file was unreadable — backed up and rewritten with the hooks', { backupPath: r.repairedFile.backupPath });
        if (r.refused) log('WARN', 'Main', 'Hook entries not written', { refused: r.refused });
        else log('INFO', 'Main', 'Hooks installed', { copied: r.copied, written: r.written });
      }
    } catch (e) {
      log('ERROR', 'Main', 'Failed to install hooks', { error: String(e) });
    }
  } else {
    log('INFO', 'Main', `Dev profile '${process.env.YOUCODED_PROFILE}' — skipping install-hooks (using built app paths)`);
  }
  perfMark('main:chore:install-hooks:done');

  try {
    await hookRelay.start();
  } catch (e) {
    log('ERROR', 'Main', 'Failed to start hook relay', { error: String(e) });
    sessionManager.setPipeName(''); // WHY: never hand sessions a socket name we could not make private (hook-relay.ts); with none, hook scripts do nothing
  }
  perfMark('main:chore:hook-relay:done');

  // The Browser: pushes to windows + the Claude Code relay, in the background (browser-main.ts).
  startBrowserSupport(sessionManager);

  // Legacy cleanup: youcoded-core was deprecated 2026-04. Users who
  // upgraded from a prior version still have the legacy clone at
  // ~/.claude/plugins/youcoded-core/ with stale settings.json entries
  // pointing into it. Delete the directory; the reconcileHooks() call
  // below prunes the orphaned entries via pruneDeadPluginHooks().
  try {
    const { cleanupLegacyYoucodedCore } = require('./legacy-cleanup');
    const legacyResult = cleanupLegacyYoucodedCore();
    if (legacyResult.removed) {
      log('INFO', 'Main', 'Legacy youcoded-core clone removed', { path: legacyResult.path });
    } else if (legacyResult.error) {
      log('WARN', 'Main', 'Legacy youcoded-core cleanup failed', { path: legacyResult.path, error: legacyResult.error });
    }
  } catch (e) {
    log('ERROR', 'Main', 'Failed to run legacy cleanup', { error: String(e) });
  }
  perfMark('main:chore:legacy-cleanup:done');

  // Three settings.json chores in ONE locked read/write (2026-09-16 audit W4/D5;
  // the order is the one they always ran in — see launch-settings-chores.ts):
  //  1. Decomposition v3 §9.2: reconcile plugin hooks-manifest.json — adds
  //     missing required hooks, updates stale paths, enforces MAX timeout,
  //     prunes plugin-owned entries whose script file is gone. Never removes
  //     user-added hooks. Runs after install-hooks so the app's own relay
  //     entries win any ordering contention.
  //  2. Force CC's prompt-suggestion feature off — its ghost text interacts
  //     badly with our chat→PTY write path (`docs/cc-dependencies.md` →
  //     "Prompt suggestion (force-disabled by app)").
  //  3. Seed a transcript-retention default so Claude Code's 30-day cleanup
  //     doesn't silently delete Resume Browser history (retention-default.ts).
  // The prompt-suggestion and retention-default marks below stay for the perf
  // rig's chore table; they now measure nothing of their own.
  try {
    const { runSettingsChores, startLaunchSettingsRetry } = require('./launch-settings-chores');
    const r = await runSettingsChores();
    startLaunchSettingsRetry({ installLocked, choresLocked: r.refused === 'locked' }, (level: 'INFO' | 'WARN', msg: string, data?: Record<string, unknown>) => log(level, 'Main', msg, data));
    log('INFO', 'Main', 'Plugin hooks reconciled', r.hooks);
    if (r.promptSuggestion.changed) log('INFO', 'Main', 'Prompt suggestion force-disabled', { prior: r.promptSuggestion.prior });
    if (r.retention.changed) log('INFO', 'Main', 'Seeded cleanupPeriodDays default', { effective: r.retention.effective });
    if (r.repaired) log('WARN', 'Main', 'Claude settings file was unreadable — backed up and rewritten', { backupPath: r.repaired.backupPath });
    if (r.refused) log('WARN', 'Main', 'Settings chores not written', { refused: r.refused });
  } catch (e) {
    log('ERROR', 'Main', 'Failed to run settings chores', { error: String(e) });
  }
  perfMark('main:chore:hook-reconcile:done');
  perfMark('main:chore:prompt-suggestion:done');
  perfMark('main:chore:retention-default:done');

  // WHY no cleanupStaleDownloads here any more (#183 T2): the sweep must know which file is the
  // pending update before it deletes anything, so update-service runs it after the first successful
  // release check, async.
  perfMark('main:chore:stale-downloads:done');

  // Decomposition v3 §9.3 + native MCP phase 1 Task 7: reconcile plugin
  // mcp-manifest.json AND the YouCoded MCP registry into ~/.claude.json
  // mcpServers. reconcileMcp() is now async (registry secrets decrypt via
  // Electron's safeStorage) — awaited so a rejection lands in this catch
  // instead of becoming an unhandled promise rejection.
  try {
    const { reconcileMcp } = require('./mcp-reconciler');
    const mcpSummary = await reconcileMcp();
    log('INFO', 'Main', 'MCP servers reconciled', mcpSummary);
  } catch (e) {
    log('ERROR', 'Main', 'Failed to reconcile MCP servers', { error: String(e) });
  }
  perfMark('main:chore:reconcile-mcp:done');

  try {
    const { startAnnouncementService } = require('./announcement-service');
    startAnnouncementService();
  } catch (e) {
    log('ERROR', 'Main', 'Failed to start announcement service', { error: String(e) });
  }
  perfMark('main:chore:announcements:done');

  // The withdrawn protection overrides switch themselves off, once (Assistant
  // settings, contract R17). Runs HERE — before the remote server and before the
  // IPC handlers register — so nothing can answer a defaults request, or push
  // those overrides into the live permission cache, until it has happened.
  //
  // WHY `app.isPackaged` (design review 1, R1-8): run-dev.sh isolates ports and
  // userData but NOT `~/.claude`, so an unguarded migration would perform this
  // real, one-way, marker-stamping rewrite of the developer's own live settings
  // the first time any dev build launched — and then never again on their real
  // install. Verified against a COPY of a defaults file instead; there is
  // deliberately no environment opt-in (design review 3, R3-1).
  if (app.isPackaged) {
    try {
      const { migratePermissionOverrides } = require('./migrate-permission-overrides');
      const result = migratePermissionOverrides(path.join(os.homedir(), '.claude', 'youcoded-defaults.json'));
      if (result === 'migrated') log('INFO', 'Main', 'Cleared withdrawn permission overrides');
    } catch (e) {
      log('ERROR', 'Main', 'Permission override migration failed', { error: String(e) });
    }
  }

  try {
    await remoteServer.start();
  } catch (e) {
    log('ERROR', 'Main', 'Failed to start remote server', { error: String(e) });
  }
  // WHY (2026-10-22 phone reliability): Tailscale reconnects after the laptop wakes; look for it
  // then instead of leaving a phone unable to connect until the next 20 s retry or an app restart.
  powerMonitor.on('resume', () => remoteServer.startAfterWake());
  perfMark('main:chore:remote-server:done');

  // WHY (2026-10-01 one-core R3-8): favorites:* and game:* are table entries (main/ipc/game.ts); prefs-service.ts owns the file.

  // get-home-path is a table entry (main/ipc/files.ts) since one-core R3-7.

  // Remove the default menu bar (File, Edit, View, Window, Help)
  Menu.setApplicationMenu(null);

  // Perf lab: the five game/favorites/home-path
  // ipcMain.handle registrations above and Menu.setApplicationMenu(null) all sat
  // inside the theme-protocol chore's measured window (each chore is measured as
  // mark[n] − mark[n−1]). This mark separates them from registerThemeProtocol().
  perfMark('main:chore:ipc-prefs:done');

  registerThemeProtocol();
  perfMark('main:chore:theme-protocol:done');

  await startOffice(app); // sealed office:// origins, the office:* handlers and live comments (office/office-boot.ts)
  perfMark('main:chore:office-protocol:done');

  // Marketplace auth store — instantiated once at startup, passed to IPC handlers.
  // The auth store holds the bearer token in the main process only; the token
  // never crosses the contextBridge into the renderer.
  const marketplaceAuthStore = createAuthStore(app.getPath('userData'));
  registerMarketplaceApiHandlers(marketplaceAuthStore, skillProvider);
  // Catch-up for sessions that signed in before reconcile existed, and for
  // plugins installed on another device since last launch. No-ops when signed
  // out; never awaited (bookkeeping must not delay startup).
  void reconcileInstalls(marketplaceAuthStore, skillProvider);
  // Accounts Phase 2 — social graph (friends/requests/blocks) IPC. Shares the
  // same token-bound auth store; handlers live in a sibling module to keep the
  // account file focused on auth + marketplace writes. windowRegistry +
  // remoteServer let the presence relay reach every local window and
  // any connected remote browser.
  startSocial(marketplaceAuthStore, windowRegistry, remoteServer);
  // Games arcade scores. Same token-bound store; its own module for
  // the same reason social has one — the account file stays about auth.
  initArcadeOps(marketplaceAuthStore);
  // Voice typing (design 2026-09-05). WITHOUT THIS LINE the six `voice:*`
  // channels exist in preload.ts and nothing answers them, so tapping the
  // microphone would hang forever — the feature would ship dead. It takes only
  // the userData path: everything else it needs (the downloaded speech engine,
  // the window that opened the mic) it resolves for itself.
  startVoice(app.getPath('userData'));
  // Named "accounts", not "auth-store": this window covers five registrations —
  // createAuthStore, registerMarketplaceApiHandlers, the account channel table entries,
  // registerSocialHandlers and registerArcadeHandlers — not just the store.
  perfMark('main:chore:accounts:done');

  // Welcome back (design §1): construct the store and begin the startup
  // union-and-reset (this run's `open` folds into `offer`) before the window
  // exists, so the answer is ready well before the renderer can ask for it.
  // NOT awaited — `startup()`'s own `ready` promise is what every handler
  // awaits (design §1, review 1 D5), so createWindow() below still runs
  // synchronously with no dependency on this having finished
  // (performance rule 1: the main process never blocks on a click or a boot step).
  welcomeBackStore = createWelcomeBackStore(path.join(app.getPath('userData'), 'welcome-back.json'), fs.promises);
  void welcomeBackStore.startup();

  perfMark('main:create-window:start');
  // WHY awaited here: a hidden start must be decided before the window exists. A first run is never hidden.
  const outboxBroadcast = createWindow(isFirstRun ? firstRunManager : undefined, !isFirstRun && (await superHostStartsHidden()));
  perfMark('main:create-window:done');
  bindWindowPlumbing();

  // Buddy window position persistence — JSON file in userData so restarts
  // restore the mascot to where the user left it. Keyed by 'mascot' only:
  // the chat key was dropped (written but never read — chat is always
  // re-anchored to the mascot on show).
  const BUDDY_POS_FILE = path.join(app.getPath('userData'), 'buddy-positions.json');
  // `mascot` = last free position; `dock` = edge the buddy was docked to
  // (spec §6.1 — a docked buddy is still docked after a restart).
  interface BuddyPositionsFile {
    mascot?: { x: number; y: number };
    dock?: 'left' | 'right' | 'top' | 'bottom';
    /** The chat's size, from the bar's size button (buddy rebuild, 2026-10-25). */
    chatSize?: 'small' | 'large';
    // A `keepAbove` key may still sit in files written before 2026-09-16 (the
    // deleted overlay's KDE pin preference). It is carried through the
    // parse/save round trip untouched and read by nothing.
  }
  function loadBuddyPositions(): BuddyPositionsFile {
    try { return JSON.parse(fs.readFileSync(BUDDY_POS_FILE, 'utf8')); } catch { return {}; }
  }
  const buddyPositions = loadBuddyPositions();
  const buddyPositionsWriter = createDebouncedJsonWriter({ file: BUDDY_POS_FILE, getValue: () => buddyPositions }); // WHY: debounced async save (was a sync write per drag move); flushed on quit — see debounced-json-writer.ts
  const saveBuddyPositions = (_obj: BuddyPositionsFile): void => buddyPositionsWriter.schedule();

  // ─── The Linux/KDE buddy helper: launch housekeeping, before any buddy ────
  //
  // On a native-Wayland desktop an app is not allowed to move its own windows,
  // so the buddy appears and then refuses to be dragged. A small script running
  // inside KDE's window manager can move it. This runs BEFORE the buddy exists,
  // and it is awaited rather than fired off, because everything below depends on
  // the answer.
  //
  // On Windows, macOS, Linux/X11 and a Wayland desktop running this app through
  // XWayland, both calls return immediately without touching anything, and
  // everything after this point behaves exactly as it did before.
  //
  // syncHelperOnLaunch does two chores: it removes helper scripts left behind by
  // profiles that no longer exist (each one keeps running inside the window
  // manager and fights over the buddy on every drag frame), and it quietly
  // replaces our own copy when the app has been updated.
  // Wrapped, and deliberately so: every buddy IPC handler below is registered
  // AFTER these two awaits, so a throw here would silently leave the buddy — and
  // the session-attention indicator — with no handlers at all, and the process
  // unhandledRejection listener would swallow it. The helper is optional; the
  // launch is not. (B4 review, F2.)
  await syncHelperOnLaunch().catch(() => { /* an un-swept orphan is inert; launch matters more */ });
  const helperAtLaunch = await refreshBuddyHelperStatus().catch(
    () => ({ needed: false, supported: false, installed: false }) as const,
  );

  // WHY this lookup exists and is built only where it is needed: on native
  // Wayland the desktop will not tell an app how much of the screen the taskbar
  // has reserved — Electron reports the WHOLE screen (measured: 1707x1067 while
  // KDE had reserved 52 px). Believing it puts the mascot 52 px too low, standing
  // on the clock and system tray, and nothing ever corrects it because the app is
  // never told where the compositor really put him. This asks KDE directly.
  // Everywhere else Electron's own answer is right and stays in use, untouched.
  const buddyWorkArea = helperAtLaunch.needed ? new WorkAreaResolver() : null;
  // Start the lookup now instead of at the first show(): the buddy's first
  // appearance waits for this answer either way (BuddyWindowManager.show
  // defers until it settles), and starting it here means the wait is normally
  // already over by the time the user switches him on.
  void buddyWorkArea?.refresh();
  // Screens plugged in, unplugged, rearranged or TURNED: re-ask KDE which screen is which (where it must be asked), then
  // put the buddy back together. WHY the regroup: on a turn to portrait the desktop rescues his three windows one by one
  // and never says where, so they came apart (Destin, 2026-10-30). Debounced: KDE fires display-metrics-changed THREE
  // TIMES within 200 ms of any window appearing (measured 2026-07-23). A moved or auto-hidden taskbar fires nothing at
  // all; BuddyWindowManager re-asks at show and at each drag start.
  const reresolveWorkArea = (() => {
    let t: NodeJS.Timeout | null = null;
    return () => {
      if (t) clearTimeout(t);
      t = setTimeout(() => {
        void (buddyWorkArea?.refresh() ?? Promise.resolve()).then(() => buddyManagerRef?.screenChanged());
      }, 250);
    };
  })();
  screen.on('display-metrics-changed', reresolveWorkArea);
  screen.on('display-added', reresolveWorkArea);
  screen.on('display-removed', reresolveWorkArea);

  // The buddy is three windows (mascot, chat, bar) on every platform. A second
  // one-window "overlay" strategy for Linux Wayland was built behind a chooser
  // that returned this one on every path; it was deleted 2026-09-16, and this
  // construction is byte-for-byte what the chooser's `windows` arm built.
  const buddyManager = new BuddyWindowManager({
        // `title` is the caption that positions the window on native-Wayland
        // Linux; it is undefined on every other platform (see buddy-caption.ts).
        createBuddyWindow: (variant, { x, y, title }) => createAppWindow({ x, y, buddy: variant, buddyTitle: title }),
        getPersistedPosition: (key) => buddyPositions[key] ?? null,
        setPersistedPosition: (key, pos) => {
          buddyPositions[key] = pos;
          saveBuddyPositions(buddyPositions);
        },
        // The size button's choice (buddy rebuild, 2026-10-25), in the same small file as his position.
        getPersistedChatSize: () => buddyPositions.chatSize ?? null,
        setPersistedChatSize: (size) => {
          buddyPositions.chatSize = size;
          saveBuddyPositions(buddyPositions);
        },
        getPersistedDock: () => buddyPositions.dock ?? null,
        setPersistedDock: (edge) => {
          if (edge) buddyPositions.dock = edge;
          else delete buddyPositions.dock;
          saveBuddyPositions(buddyPositions);
        },
        registry: windowRegistry,
        mainWindow: () => mainWindow,
        onWatchedSessionChanged: () => tellOwnerSeenInBuddy(buildAttentionSummary()),
        // Status pushes go to every window (main app Settings panels + buddy
        // surfaces) so the "Hidden until restart" row state renders live.
        onStatusChanged: (status) => {
          for (const w of BrowserWindow.getAllWindows()) {
            if (!w.isDestroyed()) w.webContents.send(IPC.BUDDY_STATUS_CHANGED, status);
          }
        },
        // Where the buddy is allowed to sit on each screen. Supplied ONLY on
        // native-Wayland Linux; `undefined` everywhere else, which is what makes
        // every other platform keep Electron's own number, byte for byte.
        //
        // The RESOLVER is handed over, not a rectangle: the lookup is async and
        // show() places the mascot synchronously, so pre-resolving here would
        // still leave the first buddy of a session placed against a number that
        // had not arrived. The manager waits for it instead.
        workArea: buddyWorkArea ?? undefined,
        // "Does moving this window mean renaming it?" — asked on EVERY FRAME of
        // a drag, which is why it reads a value already in memory and never
        // makes a call. True only where the app cannot move its own windows AND
        // the KDE script that can is actually running; false on every other
        // platform, always, so every position is applied the ordinary way.
        captionChannelLive: () => {
          const s = cachedBuddyHelperStatus();
          return s?.needed === true && s.installed === true;
        },
        // The taskbar-icon buddy style (buddy-tray.ts). Same assets dir the
        // window icon loads from.
        createTray: (handlers) => createBuddyTray(path.join(__dirname, '../../assets'), handlers),
      });
  // Publish to module scope so createAppWindow's 'closed' handler can see it.
  buddyManagerRef = buddyManager;

  // If the helper stops being live while the buddy is up — the user switches the
  // KWin script off in KDE's System Settings, or KWin is briefly unreachable —
  // put the buddy away rather than leaving one that cannot be dragged and whose
  // chat and bar open in the screen corner. Design §4 added the re-check to
  // NOTICE this; without a reaction, noticing changed nothing.
  setBuddyHelperLostHandler(() => buddyManager.hide());

  // WHY (2026-10-01 one-core R3-8): every buddy:* channel is a table entry (main/ipc/buddy.ts), including the consent gate
  // (design section 5: a decline means no buddy at all, enforced where the buddy is shown, not in the settings screen) and
  // the desktop capture. They lean on the window manager and registry built here, handed over once.
  bindBuddy({ buddyManager, windowRegistry, getMainWindow: () => survivingMainWindow(mainWindow, windowRegistry, windowFromWcId) });

  // Wire the attention:report / attention:get-summary channels. Renderers push per-session states; module-scope
  // attentionReports + debouncedBroadcastAttention aggregate and fan out the summary. The Map and debouncer are module-scope so
  // the 'closed' handler in createAppWindow can also clean up on window removal.
  // WHY (2026-10-01 one-core R3-8): the two channels are table entries (main/ipc/app.ts); this hands them the bookkeeping.
  bindApp({
    reportAttention: (windowId, payload) => {
      let byWin = attentionReports.get(windowId);
      if (!byWin) { byWin = new Map(); attentionReports.set(windowId, byWin); }
      if ('clear' in payload) {
        byWin.delete(payload.sessionId);
      } else {
        byWin.set(payload.sessionId, {
          attentionState: payload.attentionState,
          awaitingApproval: payload.awaitingApproval,
          status: payload.status,
        });
      }
      debouncedBroadcastAttention();
    },
    attentionSummary: () => buildAttentionSummary(),
  });

  // Start native sync service — owns push/pull lifecycle, background timer,
  // session-end sync. Replaces bash hook sync when app is running.
  useFetchForNetworkCheck((url, init) => net.fetch(url, init)); // WHY: the online check goes through the system proxy (network-check.ts)
  const syncService = new SyncService();
  setSyncService(syncService);
  syncService.start().catch(e => log('ERROR', 'Main', 'SyncService start failed', { error: String(e) }));

  // Shared GitHub client (Phase 2, 2026-07-22 sync-setup overhaul): token
  // custody (safeStorage in the PER-INSTALL userData dir — never ~/.claude or
  // a synced space) + REST repo provisioning. MUST be registered before
  // startSyncSpaces: provisioning and the transport's credential provider
  // read it via getGithubClient().
  setGithubClient(createGithubClient({
    storageDir: app.getPath('userData'),
    // WHY getSecretStorage, not Electron's safeStorage: on Linux its first wallet call is made by a helper process, so reading
    // the token at launch never freezes the app (recoverable-safe-storage.ts). Same ciphertext either way.
    safeStorage: getSecretStorage(),
    log: (m) => log('INFO', 'GithubClient', m),
  }));

  // Cross-device sync spaces (spec 2026-07-03). Roots always ensured (the
  // session picker lists them); the engine runs only when the user enabled
  // sync. Wire the remote broadcaster first so engine events fired during the
  // initial reconcile still reach any already-connected remote clients.
  setSyncSpacesRemoteBroadcaster((e) => remoteServer.broadcast({ type: 'syncspaces:event', payload: e }));
  // SyncHub reads the marketplace token to auth its WebSocket. Reuse
  // the same auth store the social/marketplace handlers own; getToken() is read
  // lazily per-connect so sign-in/out mid-session is picked up without a restart.
  // Must be set before startSyncSpaces so a sync enabled at boot can connect.
  setSyncSpacesAuthStore(marketplaceAuthStore);
  // Plan 2b Task 8: route hub lease events to the lease client, which filters to
  // sessions THIS device actually holds before driving the handoff.
  //
  // BOTH 'takeover-request' AND 'taken' drive the holder teardown:
  //   - 'takeover-request': a peer asked politely — interrupt, flush, release so it
  //     can acquire. The requester is waiting on our release.
  //   - 'taken': a peer FORCE-acquired the lease (its user confirmed the steal after
  //     we didn't respond in time). The lease is already gone; if we don't interrupt
  //     + flush NOW, our in-flight turn never reaches the space and the requester
  //     resumes a stale copy (the 2026-07-18 lost-turns bug). handleTakeoverRequest's
  //     held.has() guard no-ops the ATTACKER (who doesn't hold the session) so only
  //     the VICTIM tears down — the 'taken' frame carries no deviceId to compare.
  //
  // KNOWN RESIDUAL WINDOW: on 'taken' the requester has already force-acquired and is
  // pulling immediately, so it may grab the pre-flush copy. The holder's awaited flush
  // (HANDOFF_SYNC_TIMEOUT_MS) shrinks this from "never flushes" to a ~1s race, but
  // fully closing it needs the requester to wait on a holder ack — the deferred
  // holder-ack protocol (investigation Fix 4). Do not assume 'taken' => turn saved.
  setSyncSpacesLeaseEventListener((ev) => {
    if (ev.kind === 'takeover-request' || ev.kind === 'taken') {
      leaseClient?.handleTakeoverRequest(ev.sessionId, ev.from, ev.transferNonce, ev.senderDeviceId);
    }
  });
  // WHY: the saved switch-over phase says whether old sync may start (never both); same inputs as the Mesh start below (packaged), and a failure to load it must never stop the app: old sync then starts as before
  await import('./mesh/switchover/boot').then((m) => m.decideSwitchover({ userData: app.getPath('userData'), packaged: app.isPackaged })).catch((cause) => import('./report-failure').then((r) => r.reportFailure({ what: 'read the switch-over phase (old sync starts as before)', cause, where: 'main' })));
  startSyncSpaces(
    async () => {
      // Daily dated backup targets come from the SAME backend config the legacy
      // system uses — drive + iCloud only (GitHub is sync, not backup; spec §11).
      // getSyncConfig is async and exposes the backends array as `.backends`
      // (each BackendInstance carries type-specific fields in `.config`).
      // WHY: paused destinations did not consent to automatic spaces snapshots;
      // manual Upload now remains independently available in the sync panel.
      return loadSpaceBackupTargets(getSyncConfig);
    },
    (m) => log('INFO', 'SyncSpaces', m),
    // Durable machineId → keys the hub's per-device sync-recency map (same id the
    // device registry rows use). Null on machines without a built-app identity.
    machineIdentity?.id ?? null,
  ).catch(e => log('ERROR', 'Main', 'SyncSpaces start failed', { error: String(e) }));

  // Device registry: stamp this MACHINE's record (friendly
  // name + lastSeen) on launch so the "Your devices" list is never empty. No-op
  // when sync is off (no personal root yet).
  //
  // Keys on machineIdentity, NOT deviceIdentity: deviceIdentity is per-INSTALL, so
  // registering it gave every YOUCODED_PROFILE its own permanent "GalaxyBook" row.
  // A null machineIdentity means no durable id (no built app on this machine, or
  // the id write failed) — register NOTHING. Registering an ephemeral id would
  // leave a fresh orphan row on every launch, which is the same bug, worse.
  try {
    const pr = getManagedRoots()?.personalRoot;
    if (pr && machineIdentity) void upsertSelf(pr, { id: machineIdentity.id, platform: process.platform }).catch(() => { /* best-effort */ });
    else if (pr) log('INFO', 'Main', 'Device registry: no durable machine identity — skipping self-registration');
    // One-time migration off the LEGACY in-space lease dir. Those files are
    // TRACKED in the space's git repo, and `git add -A` re-stages tracked files
    // regardless of the ignore list — so adding 'Leases/' to DEFAULT_IGNORES
    // silences new installs but cannot stop an existing repo churning. Removing
    // them yields ONE final delete-commit, then permanent silence.
    if (pr) {
      const swept = sweepLegacyLeaseDir(pr);
      if (swept > 0) log('INFO', 'Main', `Removed ${swept} legacy in-space lease file(s) — leases now live in userData`);
    }
  } catch { /* sync not configured */ }

  // Conversation Store (Phase 2a): records + transcript sync ride the personal
  // space. Started after startSyncSpaces because getManagedRoots() must be
  // populated (its synchronous prologue creates the roots before its first
  // await, so the roots exist by the time this line runs). startConversationStore
  // resolves fast — the first-run reconcile inside is detached (may mirror GBs).
  // Fix: pauseSweeps quiesces the startup reconcile/materialize kicks (and any
  // trigger that fires while the repair runs) so the one-shot slug repair
  // below never races them — a race here re-quarantines and re-resurrects
  // records on every launch (found on the real-data run, see resumeSweeps'
  // caller-side note and pauseSweeps' WHY in conversations/service.ts).
  // .finally ALWAYS resumes, even if the repair throws, so a bad repair can't
  // leave sync mirroring silently disabled forever.
  // WHY the bg: marks: the store start and slug repair run detached, after the
  // window, so the chore marks above never saw them — yet on a big history the
  // repair is the longest thing a launch does (logs: 16-24 s every launch).
  perfMark('bg:conversation-store:start');
  startConversationStore({ pauseSweeps: true })
    .then(() => { perfMark('bg:slug-repair:start'); return runSlugRepair(); })   // idempotent; runs with the sweeps quiesced
    .catch(e => log('ERROR', 'Main', 'ConversationStore start / slug repair failed', { error: String(e) }))
    .finally(() => { perfMark('bg:slug-repair:done'); resumeSweeps(); });

  // One-time symlink sweep: the legacy SyncService.aggregateConversations()/
  // rewriteProjectSlugs() (deleted) left ~hundreds of symlinks/junctions in
  // ~/.claude/projects/. Deleting the creators does NOT remove links already on
  // disk — this sweep does. lstat-only; removes slug-level links and *.jsonl links
  // inside a slug dir, never real files. WHY a marker (userData): it must not keep
  // deleting links the user makes later. Detached so lstats never block startup.
  // The 2a reconciler's own symlink-skip (conversations/reconciler.ts) stays as defense.
  setImmediate(() => {
    sweepProjectSymlinksOnce(
      path.join(os.homedir(), '.claude', 'projects'),
      path.join(app.getPath('userData'), 'legacy-symlink-sweep.done'),
    )
      .then(({ removed, failed, skipped }) => { if (!skipped) log('INFO', 'Main', 'Legacy slug-symlink sweep complete', { removed, failed }); })
      .catch(e => log('ERROR', 'Main', 'Legacy slug-symlink sweep failed', { error: String(e) }));
  });

  // Tag registry (design §"Storage & sync layout") — same Personal sync space,
  // resolved after managed roots exist (same ordering as startConversationStore).
  startTagRegistry();

  // After the store AND tag registry — the index denormalizes both.
  startChatsearchIndex(); void Promise.all([import('./mesh/boot-hook'), import('electron')]).then(([m, e]) => m.startMeshIfEnabled({ userData: app.getPath('userData'), safeStorage: e.safeStorage /* WHY Electron's own, not getSecretStorage(): the mesh key sealer is synchronous and master's Linux helper storage is async; only reached when the mesh switch is on */, packaged: app.isPackaged })).catch((cause) => import('./report-failure').then((r) => r.reportFailure({ what: 'start Mesh', cause, where: 'mesh.start' }))); /* same line: main.ts is at its line budget; the dynamic import keeps the top imports unchanged */ // Mesh, SWITCHED OFF by default: one guarded call (same line: main.ts is at its line budget); see mesh/boot-hook.ts
  // WHY after the index: the drainer reads the same store root; requests it
  // applies trigger the index rebuild through emitConversationMetaChanged.
  startOutboxDrain(outboxBroadcast);

  // The legacy session-end backup push (SyncService.pushSession) was removed in
  // sync-legacy-demolition. Conversations now travel via the sync-spaces
  // conversation store, so there is no session-exit backup hook here anymore.
  perfMark('main:post-window:done');
});

// The Browser: a conversation that ends closes its tabs (assistant-browser/browser-main.ts).
wireBrowserSessionCleanup(sessionManager);

// Every teardown step the app owns, in one place, run at most once.
//
// WHY THIS EXISTS AS A FUNCTION (2026-08-05): this body used to live inline in
// the `window-all-closed` handler, which was the app's ONLY quit-related
// listener — verified by a repo-wide search for `app.on('before-quit'|
// 'will-quit'|'quit')` and `process.on('SIGTERM'|'SIGINT')`, which returned
// exactly one hit, this one. Every quit route that does NOT go through
// window-all-closed therefore ran none of it:
//   - macOS Cmd+Q and dock-quit call app.quit() directly, which fires
//     before-quit/will-quit/quit but NOT window-all-closed.
//   - An OS shutdown/logout SIGTERM bypasses Electron's quit events entirely,
//     on every platform.
// What leaked on those routes: llama-server (holding its fixed port for the
// next launch to wrongly adopt), the hook relay's named pipe, the sync-spaces
// watchers and timers, the presence WebSocket — and, since the native-MCP
// work, every stdio MCP server's spawned subprocess, which is the one a user
// would actually notice still running after quitting.
//
// The idempotence guard is not defensive coding: before-quit fires again on the
// second pass below, and window-all-closed can fire alongside it, so this WILL
// be called more than once on a normal quit.
// Welcome back (design §4 step 5): whole-app quit wins over any close prompt
// still awaiting an answer. Called synchronously at the very top of
// shutdownApp() — before any await — so it runs in the same tick `shuttingDown`
// becomes non-null, for BOTH routes that reach shutdownApp (before-quit, and
// SIGTERM/SIGINT which skip before-quit entirely). Settling resolves each
// pending request as "keep tracked" (no untrack) and pushes
// window:close-request-cancelled so the renderer drops its dialog instead of
// describing a window that runShutdown() is about to tear down anyway.
function settlePendingCloseRequests(): void {
  closeRequests.settleAll((windowId, requestId) => {
    const win = windowId === UPDATE_REQUEST_KEY ? pickLiveWindow(null, mainWindow) : windowFromWcId(windowId); // the update prompt is shown in the main window
    if (win && !win.isDestroyed()) sendToRenderer(win.webContents, IPC.WINDOW_CLOSE_REQUEST_CANCELLED, [{ requestId }]);
  });
}

let shuttingDown: Promise<void> | null = null;
let shutdownComplete = false;
let systemShutdown = false; // the OS is shutting down / logging off (Windows session-end, powerMonitor 'shutdown')
function shutdownApp(): Promise<void> {
  if (shuttingDown) return shuttingDown;
  settlePendingCloseRequests();
  shuttingDown = runShutdown().finally(() => { shutdownComplete = true; });
  return shuttingDown;
}

async function runShutdown(): Promise<void> {
  // Restart to update, reopen:false: untrack NOW, once the unsaved-files gate has passed (a held Restart never
  // gets here, so its chats stay tracked) and before the flush below writes it (#183 rev 4 F6).
  for (const sid of takeUntrackForTeardown()) welcomeBackStore?.untrack(sid);
  // The install's prepare step (brake + re-hash) runs in parallel with the rest of teardown (#183 T3).
  const action = currentExitAction();
  const updatePrepared = action === 'install' || action === 'install-relaunch'
    ? shutdownStep('update-install', () => peekUpdateService()?.prepareExit(action, () => systemShutdown))
    : Promise.resolve();
  // Welcome back (design §1): flush the in-flight write BEFORE any other
  // teardown starts. runShutdown is the ONE function every exit route passes
  // through — including SIGTERM/SIGINT, which skip before-quit entirely — so
  // this is the only place that can guarantee a first-message track() or a
  // last-second untrack() actually reaches disk before the process ends.
  // Bounded to 1s (design §1): a wedged disk write must never hang quit, and
  // an unflushed write just means that one session's offer is a run stale,
  // not lost (the desktop-lifecycle `open` entry it came from is harmless).
  await Promise.race([
    // WHY remoteServer: the paired-phone list now saves in the background; quit waits for it like the other stores.
    Promise.all([welcomeBackStore?.flush(), hitchRecorder?.stop(), flushDebouncedJsonWrites(), remoteServer.flushPairedDevices()]),
    new Promise<void>((r) => setTimeout(r, 1_000)),
  ]).catch(() => {});
  // Office: a save mid-translation finishes (≤5 s), then the temp base goes; unsaved edits stay in their recovery journals. Awaited last.
  const officeQuit = shutdownStep('Office', quitOfficeSessions);
  const browserStopped = shutdownStep('browser', stopBrowserSupport);
  // Capture the engine-stop promise: cleanup() starts llama-server teardown and we
  // must let it finish before app.quit(), else the engine outlives the app and keeps
  // the fixed port bound for the next instance to wrongly adopt (2026-07-20 fix).
  const engineStopped = shutdownStep('runtime', () => cleanupIpcHandlers?.());
  // Sign in with ChatGPT: stop the usage poll and close any lingering sign-in
  // listener on 1455. Best-effort like the other teardowns here.
  const chatgptDisposed = shutdownStep('ChatGPT', () => chatgptAuth?.dispose());
  const socialStopped = shutdownStep('social', destroySocialHandlers);
  // Kill the speech engine's own program. WHY IT IS HERE and not in its own
  // `app.on('before-quit')`: this function IS the before-quit path (see the
  // header above — the app deliberately has exactly one teardown route, so that
  // an OS shutdown or a Cmd+Q cleans up the same things a window close does).
  // A second before-quit listener would run on only two of the three routes and
  // leave a 1.14 GB speech process behind on the third.
  try { shutdownVoiceHandlers(); } catch {}
  const sessionsStopped = shutdownStep('sessions', () => sessionManager.destroyAll());
  const hooksStopped = shutdownStep('hooks', () => hookRelay.stop());
  const remoteStopped = shutdownStep('remote', () => remoteServer.stop());
  const meshStopped = shutdownStep('Mesh', () => import('./mesh/boot-hook').then((m) => m.stopMeshForQuit(3_000)));   // bounded: a quit must not land mid-save
  // Stop the cross-device sync-spaces engine (clears its backup timer + watchers).
  // .catch, not try/catch: it's an async fn, so a failure arrives as a rejected
  // promise — the old `void` call left that rejection unhandled at quit.
  // WHY captured (2026-09-24): stopSyncSpaces() now also flushes the sync state
  // file's pending write (SpaceManager writes asynchronously). Joining the capped
  // race below means turning sync off and quitting at once can't be lost.
  const syncStopped = stopSyncSpaces().catch(() => {});
  // Stop the Conversation Store (Phase 2a) — unsubscribes the sync-spaces
  // listener, clears the periodic reconciler + pending debounce timers. Sync fn.
  try { stopConversationStore(); } catch {}
  try { stopChatsearchIndex(); } catch {}
  try { stopOutboxDrain(); } catch {}
  // Close the project file-watchers. Needed since they gained a grace period
  // (project-watcher.ts): a watcher is now deliberately alive after its last
  // window is gone, and its fs handles are ref'd. Sync fn.
  try { stopProjectWatchers(); } catch {}
  // Plan 2b Task 8: tear down the lease client so its per-session renew timers
  // don't linger past a hard quit (destroy clears all held timers). Sync fn.
  try { leaseClient?.destroy(); } catch {}
  // Stop sync service — clears timer, releases locks, removes .app-sync-active marker
  try { setSyncService(null); } catch {}
  // WHY: wait for every started cleanup even if a different service failed.
  // Six seconds covers Office's five-second drain and the engine's stop deadline;
  // a wedged helper must not keep quit pending forever.
  await Promise.race([
    Promise.allSettled([updatePrepared, engineStopped, chatgptDisposed, syncStopped, officeQuit, browserStopped, socialStopped, sessionsStopped, hooksStopped, remoteStopped, meshStopped]),
    new Promise<void>((r) => setTimeout(r, 6_000)),
  ]);
}

// Route 1: last window closed. Delegate to app.quit() rather than tearing down
// here, so there is exactly ONE teardown path (before-quit, below) instead of
// two that can drift apart.
app.on('window-all-closed', () => {
  if (holdOnAllWindowsClosed()) return; // the super-host keeps running with its tray icon (super-host-app.ts); every other computer quits as before
  app.quit();
});

// Route 2: app.quit() from anywhere — macOS Cmd+Q, dock quit, the menu, or
// window-all-closed above. before-quit is cancellable, which is what lets an
// async teardown finish before the process goes away; `quit`/`will-quit` are
// not reliably awaitable.
app.on('before-quit', (e) => {
  // Second pass: shutdownApp() already ran (or is running) and re-issued the quit below — let it
  // proceed (watchdog armed), unless a window has unsaved text edits (app-restart.ts, fix round 11).
  if (shuttingDown) {
    if (!quitAfterTeardown({ teardownComplete: () => shutdownComplete })) e.preventDefault();
    return;
  }
  peekUpdateService()?.refreshBrake(); // a quit begins: have a fresh "release not pulled" answer ready (#183 rev 4 F8)
  e.preventDefault(); // Unsaved files first: their list shows before any teardown (unsaved-quit.ts).
  void gatedQuit({ // app-restart.ts: also carries a pending restart through the gate (fix round 6, I-B)
    gate: () => !refuseQuitForUnsaved(),
    shutdown: () => shutdownApp(),
    quitInstallAllowed: () => !systemShutdown && !!peekUpdateService()?.quitInstallEligible(),
  }).catch(() => {});
});
registerInstallExit((relaunch, appRelaunch) => peekUpdateService()?.runExitInstall(relaunch, appRelaunch, systemShutdown));
app.on('will-quit', () => onWillQuit(() => app.relaunch())); // a restart relaunches only now (app-restart.ts)

// Route 3: OS shutdown, logout, `kill`, or Ctrl+C in a dev terminal. These
// never reach Electron's quit events at all, so they need their own hook.
// app.exit() (not app.quit()) because teardown has already run by then and
// re-entering the quit sequence would only add another wait.
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    void shutdownApp().finally(() => app.exit(0));
  });
}
