import { app, BrowserWindow, ipcMain, powerMonitor, Menu, protocol, session, webContents, dialog, net } from 'electron';
import { survivingMainWindow } from './surviving-main-window';
import { useFetchForNetworkCheck } from './network-check';
import { documentPrintService } from './office/html-to-pdf';
import { browserToolService, startBrowserSupport, stopBrowserSupport, wireBrowserSessionCleanup } from './assistant-browser/browser-main';
import path from 'path';
// A write to a closed stdout/stderr throws EPIPE, which with no listener kills the main process over a log line.
// Registered at import, before anything can log; the file logger is the durable record.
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
import { askRisk } from './ask-risk';
import { hookWindowTargets } from './hook-window-route';
import { WindowRegistry } from './window-registry';
import { PendingAcquireQueue } from './pending-acquire';
import { bindApp } from './ipc/app';
import { startDesktopAlerts } from './system-notifications-desktop';
import { bindWindow } from './ipc/window';
import { bringForward, pickLiveWindow } from './live-window';
import { bindDetach } from './ipc/detach';
import { registerIpcHandlers } from './ipc-handlers';
import { RemoteServer } from './remote-server';
import { createRuntime, type NativeRuntime } from './create-runtime';
import { agyAccountLocked } from './agy/account';
import { createElectronPlatform, sendSyncEventToWindows } from './electron-platform';
import { RemoteConfig } from './remote-config';
import { LocalSkillProvider } from './skill-provider';
import { shouldAutoApprove, shouldAutoApproveDocComment } from './permission-auto-approve';
import { trackOutsideComments, judgeCommentAsk } from './cc-outside-comments';
import { getPermissionOverrides, setForgetSessionAttention, untrackClosedChat } from './app-signals';
import { IPC, type SessionOwnershipAcquired } from '../shared/types';
import { log, rotateLog } from './logger';
import { applyWindowsUserToolsToEnv, userLocalToolsBinDir } from './prerequisite-installer';
import { isSmokeTest, reportWhenRendered } from './smoke-probe';
import { watchDrawingStatus } from './drawing-status';
import { hangDeps, installCrashDiagnostics, reportPreviousCrashes } from './crash-diagnostics';
import { canDeliverToRenderer, sendToRenderer } from './renderer-recovery';
import { cleanupLegacyYoucodedCore } from './legacy-cleanup';
import { destroySocialHandlers } from './social-handlers';
import { setSyncService } from './sync-state';
import {
  startCoreServices, runLaunchChores, startAnnouncements, startAccountServices,
  createConversationLeases, createChatGptAuth, createLateFirstRun, startBackgroundServices,
  installBuiltInsWhenSetupEnds,
} from './launch-chores';
import { registerThemeProtocol } from './theme-protocol';
import { safeOpenExternal } from './window-hardening';
// the table's Office channels reach the modules below through this (ipc/office.ts)
import { startOffice } from './office/office-boot';
import { WALL_SCHEME_PRIVILEGES, registerWallProtocol } from './wall/wall-protocol';
import { getWallRegistry } from './wall/wall-registry';
import { getOfficeSessions, quitOfficeSessions } from './office/office-session-registry';
import { flushOfficeComments } from './office/office-comments';
import { refuseCloseForUnsaved, refuseQuitForUnsaved, watchUnsavedEdits } from './unsaved-quit';
import { syncJournals } from './office/office-journal-sync';
import { createCloseGate } from './window-close-gate';
import { gatedQuit, onWillQuit, quitAfterTeardown, shutdownStep, requestInstallRestart, registerInstallExit, currentExitAction, takeUntrackForTeardown, reopenAfterExit, requestRestart } from './app-restart';
import { liftGpuCrashLimit, gateKeepingGpuLimit } from './quit-gpu-limit';
import { installSignalQuit } from './signal-quit';
import { builtAppUserData, handleSecondLaunch } from './single-instance';
import { relaunchApp } from './linux-relaunch';
import { createRestartNow, createRestartToUpdate, type RestartDeps } from './update-restart';
import { moveHost } from './mesh/move-bridge';
import { startMeshIfWanted } from './mesh-late';
import { askForRelayFile, isTestCopy, TEST_COPY_APP_ID } from './test-copy';
import { meshMoveInProgress } from './mesh/super-host-role';
import { holdOnAllWindowsClosed, runsWithoutWindow, startSuperHostApp, superHostStartsHidden } from './super-host-app'; // the super-host's background life (tray, hidden start, quiet update); inert on every other computer
import { bindUpdateRestart } from './ipc/update';
import { reportLaunchFailure } from './launch-failure';
import { FirstRunManager, healBackupConfig, type FirstRunNativeDeps } from './first-run';
import { bindFirstRunManager } from './ipc/first-run';
// The ChatGPT account object is built in createWindow and shared with the IPC layer and both first-run paths.
import type { ChatGptAuth } from './providers/chatgpt-auth';
import { getSecretStorage } from './providers/secret-storage';
// Cross-device sync spaces.
import { stopSyncSpaces, setSyncSpacesWindowBroadcaster } from './sync-spaces/service';
// The conversation lease: which device may append to a conversation.
import type { LeaseClient } from './conversations/lease-client';
// Imported statically so the non-async quit path can call stopConversationStore() directly.
import { stopConversationStore } from './conversations/service';
import { getPagesService } from './pages/pages-service';
import { getAutomationsService } from './automations/automations-service';
import { stopChatsearchIndex } from './chatsearch-index/index-service';
import { stopOutboxDrain, type OutboxBroadcast } from './chatsearch-index/outbox-drain';
import { stopProjectWatchers } from './artifacts/project-watcher';
// "Welcome back": the per-install list of chats open at last shutdown (userData, never synced).
import { createWelcomeBackStore, type WelcomeBackStore } from './welcome-back-store';
// The quit warning's request and answer state machine.
import { createCloseRequestManager, createUpdatePromptTracker, applyCloseAnswer, UPDATE_REQUEST_KEY } from './close-request-manager';
import { randomUUID } from 'crypto';
import { startVoice, shutdownVoiceHandlers } from './voice/voice-handlers';
import { shutdownTts, scheduleKokoroCleanup } from './voice/tts-handlers';
import type { BuddyWindowManager } from './buddy-window-manager';
import { startBuddy } from './buddy-boot';
import { buildAppWindow, type AppWindowOptions } from './app-window';
import { createWindowAttention } from './window-attention';
// The KDE script that lets the buddy move itself on a Wayland desktop, and
// the lookup that asks KDE how much of the screen the taskbar has taken.
import { getUpdateService, peekUpdateService } from './update-service';
import { startDailyHeartbeat } from './analytics-service';
import { loadConfigSync, setAppliedAtLaunch, setCachedGpu } from './performance-config';
import { perfMark, getPerfMarks } from './perf-marks';
import { startHitchRecorder, traceIpc, hitchLogDisabled, type HitchRecorder, type IpcTrace } from './hitch-recorder';
import { flushDebouncedJsonWrites } from './debounced-json-writer';

// perfMark() is a no-op unless YOUCODED_PERF_LOG is set. The names are parsed by the workspace's scripts/perf-lab,
// which times each step as the gap between marks: keep them in execution order and do not rename one alone.
// "imports-done": tsc emits CommonJS, so every import above has already run by this line.
perfMark('main:imports-done');

// The IPC trace must wrap ipcMain BEFORE any handler registers; the recorder starts in whenReady.
let hitchRecorder: HitchRecorder | null = null;
const hitchIpcTrace: IpcTrace | undefined = hitchLogDisabled() ? undefined : (() => { try { return traceIpc(ipcMain); } catch { return undefined; } })();

// A stray rejection would otherwise take the app and every open session down. Logged, not fatal; still fix it at the
// source. No uncaughtException handler on purpose: a synchronous throw can leave state corrupt.
process.on('unhandledRejection', (reason) => {
  log('ERROR', 'main', 'unhandled promise rejection', {
    reason: reason instanceof Error ? (reason.stack ?? reason.message) : String(reason),
  });
});

// Before app.whenReady(): Crashpad must be live before the processes it watches. Dumps stay on this machine.
installCrashDiagnostics();

// Menu launchers give a minimal PATH (macOS Finder, Linux Snap/Flatpak and some desktops), so add the usual places.
if (process.platform === 'win32') {
  // Windows too: Claude Code's native installer puts claude.exe in .local\bin without always adding it to PATH, and
  // both detection and session launch read this process's PATH.
  const localBin = path.join(os.homedir(), '.local', 'bin');
  const parts = (process.env.PATH ?? '').split(path.delimiter);
  if (!parts.includes(localBin)) {
    process.env.PATH = `${localBin}${path.delimiter}${process.env.PATH ?? ''}`;
  }
  // Setup unpacks Git and Node into the user's folder, so no system PATH names them.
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
    // Node installed by first-run without sudo, found again on later launches.
    extraPaths.unshift(
      `${home}/Library/Application Support/YouCoded/node/bin`,
    );
  } else {
    // Linux first-run installs Node here, and a menu launcher never reads .bashrc.
    extraPaths.unshift(`${home}/.youcoded/node/bin`);
  }
  // WHY: the GitHub CLI is installed into the YouCoded tools folder. Menu
  // launchers never read .bashrc, so without this `gh` vanishes after relaunch.
  extraPaths.push(userLocalToolsBinDir());
  process.env.PATH = `${extraPaths.join(path.delimiter)}${path.delimiter}${process.env.PATH}`;
}


let mainWindow: BrowserWindow | null = null;
// Module level so createAppWindow's 'closed' handler can reach the buddy, which is built later.
let buddyManagerRef: BuddyWindowManager | null = null;
let cleanupIpcHandlers: (() => Promise<void>) | null = null;
// WHY: a window can close after registering IPC; cancel only that webContents' pending attempts.
let cancelWindowHandoffs: (webContentsId: number) => void = () => {};
// Sign in with ChatGPT: module scope only so runShutdown can dispose it (stops
// the usage poll, closes a lingering sign-in listener). Assigned in createWindow.
let chatgptAuth: ChatGptAuth | null = null;
// Module level: registerIpcHandlers and the quit flush both reach it.
let welcomeBackStore: WelcomeBackStore | undefined;
// Module level and built eagerly (no disk), so any window's close handler can use it.
const closeRequests = createCloseRequestManager({
  genId: () => randomUUID(),
});
const updatePromptTracker = createUpdatePromptTracker(closeRequests);
// The window showing the Restart-to-update question, so a quit can withdraw it from that one.
let updateAskedIn: number | null = null;
// Built inside createWindow; the quit path and the post-window services read them.
let conversationLeases: ReturnType<typeof createConversationLeases> | null = null;
let leaseClient: LeaseClient | null = null;
// WHY lazy root: the dev userData override is applied later, before the first session; never stage into the built app's profile.
const sessionManager = new SessionManager({ claudeControls: new ClaudeControlBridge(() => path.join(app.getPath('userData'), 'claude-control')) });

// Multi-window session ownership and singleton leader tracking: see window-registry.ts.
const windowRegistry = new WindowRegistry();

// `send` to a window whose page has not mounted is dropped, so a tear-off's handoff is pulled (pending-acquire.ts).
const pendingAcquire = new PendingAcquireQueue<SessionOwnershipAcquired>();

// Registry ids are webContents ids, not BrowserWindow ids: BrowserWindow.fromId answers null for them.
function windowFromWcId(wid: number): BrowserWindow | null {
  const wc = webContents.fromId(wid);
  return wc ? BrowserWindow.fromWebContents(wc) : null;
}

// The window directory drives "Sessions in other windows"; it is re-broadcast on any window or ownership change.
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
const remoteConfig = new RemoteConfig();
const skillProvider = new LocalSkillProvider();
const commandProvider = startCoreServices(sessionManager, hookRelay, skillProvider);
// Built once in createWindow; RemoteServer reads it through an accessor (module order, see remote-server.ts).
let nativeRuntime: NativeRuntime | null = null;
const platform = createElectronPlatform();
const remoteServer = new RemoteServer(sessionManager, hookRelay, remoteConfig, skillProvider, {
  getNativeRuntime: () => nativeRuntime,
  // The installed app serves the phone its built copy; a dev window serves live code unless
  // run-dev.sh --phone-build made a fresh copy (see choosePhonePageSource).
  serveBuiltPage: app.isPackaged || process.env.YOUCODED_REMOTE_BUILT === '1',
  getFocusSessionId: () => windowRegistry.getFocusSessionId(),
  // Phones join the window registry as members with negative ids.
  audience: windowRegistry,
});

// Pushed because a bind failure happens once, early: a panel open now needs telling.
remoteServer.onStatusChange((status) => {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(IPC.REMOTE_STATUS, status);
  }
});

setSyncSpacesWindowBroadcaster(sendSyncEventToWindows); // module load: no sync event can precede it

// Opening the app again reaches this copy (single-instance.ts); a dev profile's own folder is already set there.
app.on('second-instance', () => handleSecondLaunch({
  closing: () => !!shuttingDown,
  reopenAfterExit,
  window: () => survivingMainWindow(mainWindow, windowRegistry, windowFromWcId),
  openIfRunningWithoutWindow: () => { if (runsWithoutWindow()) mainWindow = createAppWindow({ maximize: true }); },
}));

// Match the installer's AppUserModelID so the running app shares the pinned taskbar button; that button then wears
// the shortcut's icon, so theme icons reach it through windows-taskbar-icon.ts. Before any window.
if (process.platform === 'win32') {
  app.setAppUserModelId(isTestCopy() ? TEST_COPY_APP_ID : 'com.youcoded.desktop');
}

// Must be called before app.whenReady() — Electron requirement
protocol.registerSchemesAsPrivileged([
  // WHY: supportFetchAPI alone does not allow cross-origin fetch from the
  // renderer. Inline mascot rigs need the scheme in Chromium's CORS allowlist.
  { scheme: 'theme-asset', privileges: { bypassCSP: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
  // Office: a standard secure origin per document. No bypassCSP, service workers, CORS or stream: the editor only
  // fetches its own origin.
  { scheme: 'office', privileges: { standard: true, secure: true, supportFetchAPI: true } },
  // The walled-off address for pages and HTML previews (pages sharing task 18): the same standard+secure shape as office:, its own origin per document (wall/wall-protocol.ts).
  { ...WALL_SCHEME_PRIVILEGES },
]);


// A finished local model download hands setup on. Both first-run paths call this; the late one makes its manager
// afterwards, hence getManager.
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
  // The wizard's ChatGPT button uses the same account object as Settings.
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

  installBuiltInsWhenSetupEnds(firstRunManager, skillProvider);
  // Only signals completion; creating a session here would race the first-run screen's transition.
  firstRunManager.on('launch-wizard', () => {
    log('INFO', 'FirstRun', 'First-run complete, transitioning to normal app');
  });

  // The first-run channels are table entries; this hands them the manager.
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

const attention = createWindowAttention(() => buddyManagerRef);
setForgetSessionAttention(attention.forgetSession); // ipc-handlers reaches it through app-signals.ts

// Every window: built by app-window.ts, then wired here to the ownership registry and the close prompts.
function createAppWindow(opts?: AppWindowOptions): BrowserWindow {
  // Ends the chats a closing window's person agreed to end.
  const endSessions = {
    untrack: (sid: string) => untrackClosedChat(sid),
    endKeepingChat: (sid: string) => sessionManager.endForWindowClose(sid),
    releaseSession: (sid: string) => windowRegistry.releaseSession(sid),
  };
  const win = buildAppWindow(opts, {
    shuttingDown: () => !!shuttingDown,
    endWindowSessions: (id) => applyCloseAnswer({ close: true, reopen: true }, windowRegistry.sessionsForWindow(id), endSessions),
  });

  // Buddy windows register as 'buddy': not listed as "another window", but still able to subscribe.
  const wid = win.webContents.id;
  windowRegistry.registerWindow(wid, Date.now(), opts?.buddy ? 'buddy' : 'main');
  // Batch 2 (§2): the remote snapshot's focus follows the LAST focused main window
  // (the registry ignores buddies) — while someone is on the phone nothing is focused.
  win.on('focus', () => windowRegistry.noteFocused(wid));
  win.on('closed', () => {
    // First, while the registry still knows the window: chats are ended only once it is really gone (a page guard can
    // veto a close).
    closeGate.onClosed();
    cancelWindowHandoffs(wid);
    // Drop attention reports contributed by this window so stale session
    // states from a closed window don't persist in the aggregated summary.
    attention.forgetWindow(wid);
    pendingAcquire.forget(wid);
    nativeRuntime?.fills.forget(`w${wid}`); // a closed window is owed nothing
    windowRegistry.unregisterWindow(wid);
    // The buddy closes with the last main window, or window-all-closed never fires and the mascot is left floating
    // with no way to quit.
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

  // Closing a window that owns sessions asks first, in the app's own prompt. A reload or crash takes an open prompt
  // with it, so forget it or the window can never be closed. Main-frame, cross-document loads only.
  const forgetPage = () => {
    // WHY: page-specific work dies on reload, but session ownership must survive.
    closeRequests.dropFor(wid);
    updatePromptTracker.forget(wid); // its Restart-to-update prompt, if this window was showing it, died with the page
    pendingAcquire.suspend(wid);
    nativeRuntime?.fills.forget(`w${wid}`);
    cancelWindowHandoffs(wid);
    attention.forgetWindow(wid);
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
    // A quit already settled any pending prompt and will end every session, so ask nothing.
    shuttingDown: () => !!shuttingDown,
    refuseForUnsaved: () => refuseCloseForUnsaved(win),
    syncJournals: () => (getOfficeSessions()?.hasFor(win.webContents.id) ? syncJournals(win.webContents) : null), // Office edits to the recovery journal first (≤1.5 s)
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
      // WHY only the last window: closing one of several leaves the app running, and it goes on syncing
      const unsynced = windowRegistry.getMainWindowIds().every((id) => id === wid) && !holdOnAllWindowsClosed() && await (await import('./mesh/boot-hook')).sentBeforeQuit(true);
      // a menu quit during that moment asks nothing, as if the question had been open
      if (shuttingDown) return { close: true, reopen: true };
      return closeRequests.request(wid, count, (push) => {
        sendToRenderer(win.webContents, IPC.WINDOW_CLOSE_REQUEST, [push]);
      }, { unsynced });
    },
    // Only sessions owned at confirmation AND still owned: one dragged away meanwhile is never ended.
    apply: (answer, ids) => applyCloseAnswer(answer, ids, endSessions),
    isDestroyed: () => win.isDestroyed(),
    close: () => win.close(),
    ...hangDeps(win),
  });
  // A page's beforeunload veto cancelled the close. Observed only: preventDefault would override it.
  win.webContents.on('will-prevent-unload', () => closeGate.onUnloadPrevented());
  // A Windows logoff closes our windows; that quit must never also install an update.
  (win as unknown as { on(e: string, l: () => void): void }).on('session-end', () => { systemShutdown = true; });
  win.on('close', (ev) => { void closeGate.onClose(ev); });

  return win;
}

function createWindow(firstRunManager?: FirstRunManager, hidden = false): OutboxBroadcast {
  mainWindow = createAppWindow({ maximize: true, hidden });
  // Here, not in createAppWindow: that also builds tear-off and buddy windows, and the last mark wins.
  // Both calls after the mark are housekeeping: update downloads wait 60 s, and the old voice cleanup follows the window.
  mainWindow.webContents.once('did-finish-load', () => { perfMark('main:main-window:did-finish-load'); hitchRecorder?.noteMainWindowLoaded(); getUpdateService().onFirstWindowReady(); scheduleKokoroCleanup(); });
  // Installer launch check: did the main window render?
  if (isSmokeTest()) reportWhenRendered(mainWindow.webContents);

  conversationLeases = createConversationLeases(app.getPath('userData'), builtAppUserData());
  leaseClient = conversationLeases.leaseClient;

  // Built here, after the dev-profile userData override, never beside remoteServer: a dev instance would otherwise
  // read and write the built app's secrets.
  const chatgpt = createChatGptAuth({
    userData: app.getPath('userData'), secretStorage: platform.secretStorage,
    openExternal: (url) => safeOpenExternal(url).then(() => undefined),
  });
  chatgptAuth = chatgpt.chatgptAuth;
  const { chatgptEnabled } = chatgpt;

  // The one runtime both the computer's windows and phones use.
  nativeRuntime = createRuntime({ userDataDir: app.getPath('userData'), appVersion: app.getVersion(), platform, chatgptAuth, sessionManager, browser: browserToolService(), documents: documentPrintService(),
    agyAccountLocked: agyAccountLocked(app.isPackaged, process.env) });
  // Slice 4: a skills change keeps Antigravity's copy current (no-op until an Antigravity chat has ever started).
  { const runtimeForSkills = nativeRuntime; skillProvider.addCacheInvalidationListener(() => runtimeForSkills.agy.noteSkillsChanged()); }
  const ipcWiring = registerIpcHandlers(ipcMain, sessionManager, mainWindow, skillProvider, commandProvider, hookRelay, remoteConfig, remoteServer, windowRegistry,
    conversationLeases.wiring, nativeRuntime, welcomeBackStore);
  cleanupIpcHandlers = ipcWiring.cleanup;
  watchUnsavedEdits(); // unsaved files refuse a quit before teardown (unsaved-quit.ts)
  cancelWindowHandoffs = (id) => ipcWiring.handoffAttempts?.cancelOwner(`window:${id}`);
  const hasUsableProvider = ipcWiring.hasUsableProvider;

  if (firstRunManager) {
    registerFirstRunIpc(mainWindow, firstRunManager, chatgptAuth);
    wireSetupDownloadHandoff(() => firstRunManager, ipcWiring.firstRunDeps);
  } else {
    // Set up before, but Claude may be unable to sign in: reopen first-run at that step.
    const late = createLateFirstRun({
      side: 'Main',
      chatgptAuth,
      hasUsableProvider,
      antigravitySignedInLastTime: () => nativeRuntime!.agy.signedInLastTime(),
      claudeAccount: nativeRuntime.claudeAccount,
      askNow: true,
      onReopened: (manager) => {
        wireSetupDownloadHandoff(() => manager, ipcWiring.firstRunDeps);
        manager.on('state-changed', (state) => {
          try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(IPC.FIRST_RUN_STATE, state); } catch { /* benign: the window is closing */ }
        });
        installBuiltInsWhenSetupEnds(manager, skillProvider);
        manager.on('launch-wizard', () => {
          log('INFO', 'FirstRun', 'Late first-run complete, transitioning to normal app');
        });
      },
    });
    // The ChatGPT arm stays behind its kill switch, or it opens a browser tab and port 1455 with the feature off.
    bindFirstRunManager({ getManager: late.getManager, getState: late.getState, chatgptAuth: chatgptEnabled ? chatgptAuth : null });
  }

  // Each session's doc-comments MCP server has an unpredictable id, so a repo cannot ship a server that passes for it.
  // The id arrives on a main-process-only event; cleared on exit.
  const docCommentsServerIdsBySession = new Map<string, string>();
  sessionManager.on('doc-comments-mcp-attached', (sessionId: string, _cwd: string, _token: string, serverId: string) => {
    docCommentsServerIdsBySession.set(sessionId, serverId);
  });
  sessionManager.on('session-exit', (sessionId: string) => {
    docCommentsServerIdsBySession.delete(sessionId);
  });
  trackOutsideComments(sessionManager, hookRelay);

  // The windows' leg of a hook event (hook-window-route.ts); publish delivers the phones' leg and the record.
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
    // Bypass mode still asks for protected paths, some compound commands and AskUserQuestion. Title hooks are always
    // approved, the rest only per the Advanced settings overrides; AskUserQuestion always reaches the chat.
    if (event.type === 'PermissionRequest') {
      const toolName = event.payload?.tool_name as string;
      const toolInput = event.payload?.tool_input as Record<string, unknown> | undefined;
      const requestId = event.payload?._requestId as string;
      // Claude Code's live permission mode, from the hook payload. Absent means unknown: do not approve.
      const permissionMode = event.payload?.permission_mode as string | undefined;
      // Undefined means unverifiable, so never approve.
      const docCommentsServerId = docCommentsServerIdsBySession.get(event.sessionId);

      // The rules are in permission-auto-approve.ts. Never allow AskUserQuestion or ExitPlanMode: Claude Code ignores a
      // hook "allow" for them, so the card would vanish with its menu still live. A comment tool's 'ask' must beat the
      // rules below, which would wave a plain-file change through.
      const commentAsk = judgeCommentAsk(event);
      if (requestId && commentAsk !== 'ask' && (commentAsk === 'approve' || shouldAutoApproveDocComment(toolName, toolInput, permissionMode, docCommentsServerId) || shouldAutoApprove(toolName, toolInput, getPermissionOverrides()))) {
        hookRelay.respond(requestId, { decision: { behavior: 'allow' } });
        autoApproved = true;
      }
      const risk = autoApproved ? undefined : askRisk(toolName, toolInput, event.payload?.cwd as string | undefined);
      if (risk) event.payload.risk = risk;
    }

    // One publish numbers the ask, records it and delivers it to watching phones, whether or not remote access is on.
    ipcWiring.publish(event.sessionId, IPC.HOOK_EVENT, event, { windows: sendHookToOwner(autoApproved) });
  });

  // A held ask ended with no decision: 'app-timeout' (the app denied after 2 h) or 'hook-closed' (Claude Code's menu
  // may still be up, so the card keeps waiting).
  hookRelay.on('permission-expired', (sessionId: string, requestId: string, reason?: string) => {
    const evt = {
      type: 'PermissionExpired',
      sessionId,
      // Inside the payload, so the channel shape is unchanged and an older client just resolves the card.
      payload: { _requestId: requestId, _reason: reason },
      timestamp: Date.now(),
    };
    // Phones hear the expiry too. `_reason` rides inside the payload, so an older phone ignores it and resolves the card (safe).
    ipcWiring.publish(sessionId, IPC.HOOK_EVENT, evt, { windows: sendHookToOwner(false) });
  });
  return ipcWiring.outboxBroadcast; // for startOutboxDrain (chatsearch): its flag/note/tag pushes
}

// The window, detach and drag channels are table entries that act on this file's windows and queues.
function bindWindowPlumbing() {
  // The renderer's answer to a window:close-request push. closeRequests routes by requestId, so one hand-over serves every window.
  bindWindow({ answerClose: (answer) => closeRequests.answer(answer.requestId, { close: answer.close, reopen: answer.reopen }) });
  // The restart questions have their own request key, never sharing a slot with a window's close prompt.
  const allSessionIds = () => windowRegistry.getWindowIds().flatMap((id) => windowRegistry.sessionsForWindow(id));
  const askToRestart = (reason: 'update' | 'restart') => async (count: number, from?: number) => {
    // The window whose button was pressed, or the question waits behind it. WHY pickLiveWindow: window 1 may be
    // closed while another stays open; the dead reference hid the prompt.
    const win = pickLiveWindow(from === undefined ? null : webContents.fromId(from), mainWindow);
    if (!win || !canDeliverToRenderer(win.webContents)) return { close: false };
    bringForward(win);
    updateAskedIn = win.webContents.id;
    updatePromptTracker.shownIn(win.webContents.id);
    return closeRequests.request(UPDATE_REQUEST_KEY, count, (push) => sendToRenderer(win.webContents, IPC.WINDOW_CLOSE_REQUEST, [push]), { reason });
  };
  bindApp({ restartNow: createRestartNow({
    allSessionIds, ask: askToRestart('restart'), shuttingDown: () => !!shuttingDown,
    restart: (untrack) => requestRestart(() => app.quit(), untrack),
  }) });
  const restartDeps: RestartDeps = {
    service: () => getUpdateService(),
    allSessionIds, ask: askToRestart('update'),
    shuttingDown: () => !!shuttingDown,
    quitForUpdate: (untrack, installsAtExit) => requestInstallRestart(() => app.quit(), untrack, installsAtExit),
  };
  bindUpdateRestart(createRestartToUpdate(restartDeps));
  // WHY here: the super-host's tray, quiet update and login entry need the same restart deps and the window maker; every one of them stays idle unless this computer holds the role
  startSuperHostApp({ restartDeps, openWindow: () => { if (mainWindow && !mainWindow.isDestroyed()) { mainWindow.show(); mainWindow.focus(); } else mainWindow = createAppWindow({ maximize: true }); }, replyRunning: () => moveHost()?.anyReplyRunning?.() ?? false, moveInProgress: meshMoveInProgress });
  bindDetach({ windowRegistry, sessionManager, pendingAcquire, fills: nativeRuntime?.fills, createAppWindow, windowFromWcId });
}

// GPU preference, read synchronously before ready. A hint only; the OS may override. appliedAtLaunch tells Settings
// whether a restart is needed.
{
  const perf = loadConfigSync();
  if (perf.preferPowerSaving) {
    app.commandLine.appendSwitch('force-low-power-gpu');
  } else {
    app.commandLine.appendSwitch('force-high-performance-gpu');
  }
  setAppliedAtLaunch(perf.preferPowerSaving);
}

// Dev only (both gates): Chromium's remote-debugging port for scripts/cdp-eval.mjs, localhost only.
if (!app.isPackaged && process.env.YOUCODED_DEVTOOLS_PORT) {
  app.commandLine.appendSwitch('remote-debugging-port', process.env.YOUCODED_DEVTOOLS_PORT);
}

// Dev only: draw on the processor, as after a graphics reset, to reproduce it in a test copy.
if (!app.isPackaged && process.env.YOUCODED_SOFTWARE_DRAWING === '1') {
  app.disableHardwareAcceleration();
}

// Do NOT add --disable-features=EvictionThrottlesDraw for a transparent window: on native Wayland it freezes the
// window on its first blank frame. A probe silently on XWayland shows the opposite.

let windowReady = false;
void app.whenReady().then(async () => {
  perfMark('main:when-ready');
  // Drawing can fall back to the processor mid-run; every window is told so it can offer to reduce effects.
  watchDrawingStatus((withoutGpu) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(IPC.PERFORMANCE_DRAWING_CHANGED, { withoutGpu });
    }
  });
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
  powerMonitor.on('shutdown', () => { systemShutdown = true; }); // an OS shutdown must never also install an update
  powerMonitor.on('suspend', slept); powerMonitor.on('resume', slept); powerMonitor.on('lock-screen', slept); powerMonitor.on('unlock-screen', slept);
  await rotateLog();
  perfMark('main:chore:rotate-log:done');

  // After rotateLog so the line survives the trim, not before it.
  reportPreviousCrashes();

  // Never awaited; respects the opt-out; one ping per UTC day while the app stays open.
  startDailyHeartbeat();

  // Read once (1-2 s the first time): Settings shows the GPU choice only with more than one.
  app.getGPUInfo('complete').then((info: unknown) => {
    const list: string[] = [];
    // Device names are not always filled in, so fall back to vendor and device ids.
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
    await healBackupConfig(); // a damaged settings file with a saved copy must not read as a fresh install
    isFirstRun = FirstRunManager.isFirstRun();
    if (isFirstRun) firstRunManager = new FirstRunManager();
  } catch (e) {
    log('ERROR', 'Main', 'First-run detection failed, skipping', { error: String(e) });
    isFirstRun = false;
  }
  // Its own mark, or this work is timed as part of the next step.
  perfMark('main:chore:prelude:done');

  await runLaunchChores({
    // A test copy installs its hooks too: they live in its private home.
    side: 'Main', packaged: app.isPackaged, installHooks: !process.env.YOUCODED_PROFILE || isTestCopy(), sessionManager, hookRelay,
    afterHookRelay: () => {
      // The Browser: pushes to windows + the Claude Code relay, in the background (browser-main.ts).
      startBrowserSupport(sessionManager);
      // Older installs still have the youcoded-core clone; delete it, and the settings reconcile prunes its entries.
      try {
        const legacy = cleanupLegacyYoucodedCore();
        if (legacy.removed) log('INFO', 'Main', 'Legacy youcoded-core clone removed', { path: legacy.path });
        else if (legacy.error) log('WARN', 'Main', 'Legacy youcoded-core cleanup failed', { path: legacy.path, error: legacy.error });
      } catch (e) {
        log('ERROR', 'Main', 'Failed to run legacy cleanup', { error: String(e) });
      }
    },
  });
  startAnnouncements('Main');
  perfMark('main:chore:announcements:done');

  // Switches the withdrawn protection overrides off once, BEFORE anything can read or push defaults.
  // Packaged only: a dev instance shares ~/.claude and would rewrite the developer's real settings, one way.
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
  // Look for Tailscale as soon as the laptop wakes.
  powerMonitor.on('resume', () => remoteServer.startAfterWake());
  perfMark('main:chore:remote-server:done');



  // Remove the default menu bar (File, Edit, View, Window, Help)
  Menu.setApplicationMenu(null);

  // Separates the work above from the theme-protocol step's timing.
  perfMark('main:chore:ipc-prefs:done');

  registerThemeProtocol();
  perfMark('main:chore:theme-protocol:done');

  await startOffice(app); // sealed office:// origins, the office:* handlers and live comments (office/office-boot.ts)
  perfMark('main:chore:office-protocol:done');
  registerWallProtocol(getWallRegistry()); // ycwall:// documents for pages and HTML previews (wall/wall-protocol.ts)

  const marketplaceAuthStore = startAccountServices(app.getPath('userData'), skillProvider, windowRegistry, remoteServer);
  // Without this the voice:* channels have no handler and the microphone hangs.
  startVoice(app.getPath('userData'));
  // Covers the auth store and the marketplace, account, social and arcade handlers.
  perfMark('main:chore:accounts:done');

  // Started before the window exists and NOT awaited (handlers await its `ready`), so boot is never blocked.
  welcomeBackStore = createWelcomeBackStore(path.join(app.getPath('userData'), 'welcome-back.json'), fs.promises);
  void welcomeBackStore.startup();

  perfMark('main:create-window:start');
  // WHY awaited here: a hidden start must be decided before the window exists. A first run is never hidden.
  const outboxBroadcast = createWindow(isFirstRun ? firstRunManager : undefined, !isFirstRun && (await superHostStartsHidden()));
  perfMark('main:create-window:done');
  windowReady = true;
  bindWindowPlumbing();

  const buddyManager = await startBuddy({
    createBuddyWindow: (variant, { x, y, title }) => createAppWindow({ x, y, buddy: variant, buddyTitle: title }),
    registry: windowRegistry,
    mainWindow: () => mainWindow,
    survivingMainWindow: () => survivingMainWindow(mainWindow, windowRegistry, windowFromWcId),
    onWatchedSessionChanged: () => { attention.tellOwnerSeenInBuddy(); nativeRuntime?.replyAttention.buddyChanged(); },
  });
  buddyManagerRef = buddyManager; // for createAppWindow's 'closed' handler
  if (nativeRuntime) nativeRuntime.replyScreens.buddySession = () => buddyManager.watchedSession();
  if (nativeRuntime) {
    startDesktopAlerts({
      userData: app.getPath('userData'), runtime: nativeRuntime, sessionManager, windows: windowRegistry,
      buddySession: () => buddyManager.watchedSession(), mainWindow: () => mainWindow,
    });
  }

  // attention:report / attention:get-summary are table entries (ipc/app.ts).
  bindApp({ reportAttention: attention.report, attentionSummary: attention.summary });

  useFetchForNetworkCheck((url, init) => net.fetch(url, init)); // WHY: the online check goes through the system proxy (network-check.ts)
  // WHY before the background services: the saved switch-over phase says whether old sync may start (never both); same inputs as the Mesh start below. A failure to load it must never stop the app: old sync then starts as before.
  await import('./mesh/switchover/boot').then((m) => m.decideSwitchover({ userData: app.getPath('userData'), packaged: app.isPackaged })).catch((cause) => import('./report-failure').then((r) => r.reportFailure({ what: 'read the switch-over phase (old sync starts as before)', cause, where: 'main' })));
  startBackgroundServices({
    side: 'Main',
    userData: app.getPath('userData'),
    // Not Electron's safeStorage: on Linux its first wallet call would freeze the app (recoverable-safe-storage.ts).
    safeStorage: getSecretStorage(),
    authStore: marketplaceAuthStore,
    leaseClient: leaseClient!,
    machineId: conversationLeases!.machineIdentity?.id ?? null,
    devicePlatform: process.platform,
    remoteServer,
    outboxBroadcast,
  });

  // Mesh, SWITCHED OFF by default: one guarded call (see mesh/boot-hook.ts).
  // WHY Electron's own safeStorage, not getSecretStorage(): the mesh key sealer is synchronous and the Linux helper storage is async; only reached when the mesh switch is on.
  void import('electron').then(async (e) => { await askForRelayFile(e.dialog); return startMeshIfWanted({ userData: app.getPath('userData'), safeStorage: e.safeStorage, packaged: app.isPackaged }); }).catch((cause) => import('./report-failure').then((r) => r.reportFailure({ what: 'start Mesh', cause, where: 'mesh.start' })));
  perfMark('main:post-window:done');
}).catch((err) => {
  log('ERROR', 'main', 'launch failed', { error: err instanceof Error ? (err.stack ?? err.message) : String(err) });
  return reportLaunchFailure(err, windowReady);
});

// The Browser: a conversation that ends closes its tabs (assistant-browser/browser-main.ts).
wireBrowserSessionCleanup(sessionManager);

// Every teardown step, run at most once, for every quit route: Cmd+Q and dock quit skip window-all-closed, and an OS
// shutdown's SIGTERM skips Electron's quit events. It is called more than once on a normal quit.
// A quit beats any close prompt still waiting: settle them as "keep tracked" synchronously, before any await.
function settlePendingCloseRequests(): void {
  closeRequests.settleAll((windowId, requestId) => {
    const win = windowId !== UPDATE_REQUEST_KEY ? windowFromWcId(windowId)
      : pickLiveWindow(updateAskedIn === null ? null : webContents.fromId(updateAskedIn), mainWindow);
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
  // Recovery copies of typing live in the window's storage: ask for them on disk now.
  try { session?.defaultSession.flushStorageData(); } catch { /* benign: Chromium also writes them on its own */ }
  // WHY first: from here on, an automation run whose program ends was cut off by the app closing, not failed,
  // so it stays resumable and is not recorded as failed (AutomationRunner.beginQuit).
  try { getAutomationsService()?.beginQuit(); } catch { /* benign: no automations service yet, so there is no run to protect */ }
  // A page's helper programs run in their own process groups with their time limit held here: left alone they
  // would outlive the app and have no limit.
  try { getPagesService()?.stop(); } catch { /* benign: quitting */ }
  // Untrack only once the unsaved-files gate has passed, and before the flush below writes it.
  for (const sid of takeUntrackForTeardown()) welcomeBackStore?.untrack(sid);
  // The install's prepare step runs alongside the rest of teardown.
  const action = currentExitAction();
  const updatePrepared = action === 'install' || action === 'install-relaunch'
    ? shutdownStep('update-install', () => peekUpdateService()?.prepareExit(action, () => systemShutdown))
    : Promise.resolve();
  // Flush the open-chats list first; this is the one function every exit route runs. Capped at 1 s: a wedged disk must
  // not hang quit, and a lost write only makes one offer stale.
  await Promise.race([
    // WHY remoteServer: the paired-phone list now saves in the background; quit waits for it like the other stores.
    Promise.all([welcomeBackStore?.flush(), hitchRecorder?.stop(), flushDebouncedJsonWrites(), remoteServer.flushPairedDevices()]),
    new Promise<void>((r) => setTimeout(r, 1_000)),
  ]).catch(() => {});
  // Office: a save mid-translation finishes (≤5 s), then the temp base goes; unsaved edits stay in their recovery journals. Awaited last.
  const officeQuit = shutdownStep('Office', () => quitOfficeSessions().then(() => flushOfficeComments()));
  const browserStopped = shutdownStep('browser', stopBrowserSupport);
  // Awaited before app.quit(), or the model engine outlives the app and holds its port.
  const engineStopped = shutdownStep('runtime', () => cleanupIpcHandlers?.());
  // Sign in with ChatGPT: stop the usage poll and close any lingering sign-in
  // listener on 1455. Best-effort like the other teardowns here.
  const chatgptDisposed = shutdownStep('ChatGPT', () => chatgptAuth?.dispose());
  const socialStopped = shutdownStep('social', destroySocialHandlers);
  // Here, not in a second before-quit listener, which would miss the signal route and leave the speech engine running.
  try { shutdownVoiceHandlers(); } catch {}
  try { shutdownTts(); } catch {} // benign: quitting; the read-aloud voice process also ends with the app
  const sessionsStopped = shutdownStep('sessions', () => sessionManager.destroyAll());
  const hooksStopped = shutdownStep('hooks', () => hookRelay.stop());
  const remoteStopped = shutdownStep('remote', () => remoteServer.stop());
  const meshStopped = shutdownStep('Mesh', () => import('./mesh/boot-hook').then((m) => m.stopMeshForQuit(3_000)));   // bounded: a quit must not land mid-save
  // Also flushes the sync state file's pending write, so "sync off, then quit" is not lost.
  const syncStopped = stopSyncSpaces().catch(() => {});
  // Stop the Conversation Store: unsubscribes the sync-spaces listener, clears the reconciler and debounce timers. Sync.
  try { stopConversationStore(); } catch {}
  try { stopChatsearchIndex(); } catch {}
  try { stopOutboxDrain(); } catch {}
  // Watchers have a grace period, so they can be alive with no window left.
  try { stopProjectWatchers(); } catch {}
  // Clears the lease renew timers.
  try { leaseClient?.destroy(); } catch {}
  // Stop sync service — clears timer, releases locks
  try { setSyncService(null); } catch {}
  // Wait for every cleanup even if one failed, up to 6 s (Office drains for five).
  await Promise.race([
    Promise.allSettled([updatePrepared, engineStopped, chatgptDisposed, syncStopped, officeQuit, browserStopped, socialStopped, sessionsStopped, hooksStopped, remoteStopped, meshStopped]),
    new Promise<void>((r) => setTimeout(r, 6_000)),
  ]);
  // Office's own caps (saves 5 s, recovery 1 s, then waiting comments 3 s) add up past that race, which would cut
  // the comments off after a slow save. Each step is capped, so this wait is bounded.
  await officeQuit;
}

// One teardown path: route through before-quit.
app.on('window-all-closed', () => {
  if (holdOnAllWindowsClosed()) return; // the super-host keeps running with its tray icon (super-host-app.ts); every other computer quits as before
  app.quit();
});

// before-quit is cancellable, so the async teardown can finish first; will-quit and quit cannot be awaited.
app.on('before-quit', (e) => {
  liftGpuCrashLimit(app); // first: at a logout the helpers are already dying (quit-gpu-limit.ts)
  // Second pass: shutdownApp() already ran (or is running) and re-issued the quit below. Let it
  // proceed (watchdog armed), unless a window has unsaved text edits (app-restart.ts).
  if (shuttingDown) {
    if (!quitAfterTeardown({ teardownComplete: () => shutdownComplete })) e.preventDefault();
    return;
  }
  peekUpdateService()?.refreshBrake(); // a quit begins: have a fresh "release not pulled" answer ready
  e.preventDefault(); // Unsaved files first: their list shows before any teardown (unsaved-quit.ts).
  void gatedQuit({ // app-restart.ts: also carries a pending restart through the gate
    gate: gateKeepingGpuLimit(app, (goOn?: () => void) => !refuseQuitForUnsaved(undefined, undefined, { act: goOn })),
    shutdown: () => shutdownApp(),
    quitInstallAllowed: () => !systemShutdown && !!peekUpdateService()?.quitInstallEligible(),
  }).catch(() => {});
});
registerInstallExit((relaunch, appRelaunch) => peekUpdateService()?.runExitInstall(relaunch, appRelaunch, systemShutdown));
app.on('will-quit', () => onWillQuit(() => relaunchApp())); // a restart relaunches only now (app-restart.ts)

installSignalQuit({ app, shutdown: shutdownApp }); // a stop signal saves and exits (signal-quit.ts)
