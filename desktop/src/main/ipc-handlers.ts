import { setBrowserAskListener } from './ipc/browser';
import { withOwnBrowserToken } from './assistant-browser/claude-code-browser-mcp';
import { spendPrefill } from '../shared/handoff-draft';
import type { AgySideUpdateEvent } from '../shared/agy-side-update';
import { createSessionNamingOps } from './session-naming-ops';
import { app, IpcMain, BrowserWindow, webContents } from 'electron';
import { DEFAULT_AUTOMATION_MODEL } from '../shared/propose-automation';
import { reportFailure } from './report-failure';
import { pickAutomationModel } from '../shared/automation-model';
import { claudeUnavailableReason } from '../shared/claude-account-types';
import { startAutomations, noteAutomationProposal } from './automations/start-automations';
import fs from 'fs';
import path from 'path';
import { NO_FOLDER_DIR_NAME } from '../shared/no-folder';
import { trustAppOwnedFolder } from './mcp-reconciler';
import os from 'os';
import { resolveNoFolderCwd } from './no-folder';
import { sessionDiscovery } from './session-discovery';
import { timeSessionSetup } from './session-setup-timing';
import { SessionManager, prepareTerminalSession } from './session-manager';
import { wireDocCommentsSessionLifecycle } from './doc-comments/session-lifecycle';
import { snapshotResumeBoundary } from './transcript-page-source';
import { createTranscriptPager } from './transcript-pager';
import { HookRelay } from './hook-relay';
import { IPC, type TranscriptEvent, type HookEvent, type SpecialistsEvent, type ShellEvent } from '../shared/types';
import { conversationModelOf } from '../shared/model-ids';
import { setPermissionOverrides, forgetSessionAttention, setUntrackClosedChat } from './app-signals';
import { LocalSkillProvider } from './skill-provider';
import { CommandProvider } from './command-provider';
import { IntegrationInstaller } from './integration-installer';
import { RemoteConfig } from './remote-config';
import { RemoteServer } from './remote-server';
import { TranscriptWatcher } from './transcript-watcher';
import { createStatusFeed } from './status-feed';
import { createWindowDelivery } from './window-delivery';
import { bringForward } from './live-window';
import { createKeepAwake, resumeKeepAwake } from './keep-awake';
import { createClaudeTopicWatch } from './claude-topic-watch';
import { nativeStoreSlug, ccProjectSlug } from './slug-encoding';
// The first-party harness: providers and keys, the model catalog, and the live sessions it owns and persists.
import type { NativeRuntime } from './create-runtime';
import { bindAppearance, settleThemeDefault, watchThemes } from './ipc/appearance';
import { bindWindow } from './ipc/window';
import { bindShell } from './ipc/shell';
import { bindApp } from './ipc/app';
import { bindDev } from './ipc/dev';
import { bindUi } from './ipc/ui';
import { bindIntegrations } from './ipc/integrations';
import { bindBuddy } from './ipc/buddy';
import { bindRemoteAdmin } from './ipc/remote-admin';
import { registerDesktopChannels } from './ipc/channel-table';
import { bindSkillsDeps } from './ipc/skills';
import { bindSyncSpacesDeps } from './ipc/sync-spaces';
import { createPeerTitleCache, loadPeerTitles } from './peer-sessions';
import { AgyCreateError, shouldTearDownAfterFailedStart } from './agy/manager';
import { formatAgyError } from '../shared/agy-errors';
import { bindSessionOps } from './ipc/session';
import { wireLimitResume } from './limit-resume-wiring';
import { subscribeClaudeControlReceipts } from './claude-control-receipts';
import { wireClaudeQueues } from './claude-queue-wiring';
import { bindThemeMarketplace } from './ipc/theme-marketplace';
import { bindFirstRunNative } from './ipc/first-run';
import type { OutboxBroadcast } from './chatsearch-index/outbox-drain';
// ChatGPT sign-in is built by main.ts (it needs userData after the dev profile is applied) and passed in.
import { noteAuthFailureFromEvent } from './providers/claude-account';
// "Welcome back": the per-install list of chats open at last shutdown, built in main.ts and passed in.
import type { WelcomeBackStore, WelcomeBackProvider } from './welcome-back-store';
import { reapplyStoredTitle, type ResumeTitleDeps } from './native-resume-title';
import { isRealSessionName, NEW_SESSION } from '../shared/session-title';
// Reads this machine only, so it needs no manager instance.
import { wireLocalModelPushes } from './local-model-pushes';
// startSession makes sure Node exists before a Claude Code or Terminal session: setup does not install it for everyone.
import { nodeRefusal } from './prerequisite-installer';
import { FirstRunManager, type FirstRunNativeDeps } from './first-run';
import { adminCapabilityReady } from './harness/admin-capability';
// Type-only: the payload the permissions:remove handler forwards to the host.
// The MCP servers ~/.youcoded/mcp.json configures, their per-session connection pool, and web search.
import type { NativePermissionMode } from '../shared/permission-types';
import { resolveMappingAction, findLiveSessionForConversation } from './session-id-mapping';
import { readSessionTranscriptMeta } from './session-browser';
import { ThemeMarketplaceProvider } from './theme-marketplace-provider';
import { installHelper, removeHelper } from './kwin-helper';
import { refreshBuddyHelperStatus, buddyShowRefusal } from './buddy-helper-status';
// Cross-device sync spaces: the folder-based sync engine.
import {
  getManagedRoots, isSyncSpacesEnabled,
} from './sync-spaces/service';
// Connect-GitHub modal (device-flow auth) — detectGh/installGh are step fns;
// createGithubConnect is the stateful orchestrator that owns the in-flight flow.
import { createGithubConnect, setGithubConnect } from './github-connect';
import { getGithubClient } from './github-client';
import { log } from './logger';
import { attachStartupDialogLog } from './startup-dialog-log';
// Analytics opt-out, the saved-folder store, and the description length cap shared with the synced project registry.
import { setPermissionOverridesSink, readDefaults } from './prefs-service';
import { withResumeModel } from './conversations/resume-model';
import type { SessionInfo } from '../shared/types';
import { PROVIDER_CAPS, isClaudeCode, providerOrLegacyClaude } from '../shared/session-capabilities';
import { createPublish } from './publish';
import { sendToRenderer } from './renderer-recovery';
import { SessionLiveFacts } from './session-live';
import { createMediaSupport } from './media/wiring';
import { mediaOsActions } from './media/os-actions';
import { installMediaSupport } from './media/service';
import { startMediaRelay, stopMediaRelay } from './media/media-relay-main';
import { RunningWorkTracker } from './running-work-tracker';
import { SessionScreens } from './session-screens';
import { setAppInputListener } from './social-handlers';
import { readLastMessageAt } from './last-message-time';
import { listProjects } from './artifacts/central-index';
import { initPagesService, getPagesService } from './pages/pages-service';
import { initPageSharingService } from './pages/sharing/sharing-service';
import { PageCatalog } from './pages/sharing/page-catalog';
import { pickPluginDir } from './pages/sharing/page-parts';
import { listInstalledPluginDirs } from './claude-code-registry';
import { pageFileDialogs } from './pages/page-file-dialogs';
import { preparePageChat, pageChatStarted, notePageRequest } from './pages/page-assistant-session';
import { PageConnectionsStore } from './pages/connections-store';
import { wireDocCommentsPush } from './doc-comments/ipc-handlers';
import { createAuthStore } from './marketplace-auth-store';
import { getMachineIdentity } from './device-identity';
// Shared with remote-server.ts — see that module's header for why these left
// this file (they were closures, so the remote transport could not reach them).
import { invalidateDiscoveryCache } from './artifacts/project-file-discovery';
import { initProjectWatchers, noteOwnWrite } from './artifacts/project-watcher';
import { initGitWatchers } from './git/git-watcher';
import { broadcastGitChanged } from './ipc/git';
// Artifact and Project View reads, shared with the phone door.
// Conversation Store intake (activity, cwd, title, flags), keyed by the CLAUDE session id.
import { noteTranscriptEvent, noteSessionStarted, noteSessionEnded,
  noteModelUsed, getConversationStore, flushSessionToSpace,
  buildLocalProjectResolver,
  pinHandoffDestination, publishStoppedHandoff, syncPublishedHandoff,
  importConfirmedHandoff, resolveHandoffProject, resolveSavedHandoffProject, HANDOFF_SYNC_TIMEOUT_MS,
} from './conversations/service';
import { requestChatsearchRefresh } from './chatsearch-index/index-service';
// A native session's live model as the store's portable { modelId, providerType, providerLabel }.
import { bindingToPortableModel } from './conversations/portable-model';
// Holder-side takeover: another device asks for a session this one holds.
import { createHolderTakeover } from './conversations/takeover';
import { createResumeAdmission } from './conversations/resume-admission';
import { createHandoffAttempts } from './conversations/handoff-attempt';
import { createHandoffTransport } from './conversations/handoff-transport';
import { bindHandoffRoute } from './ipc/handoff';
import { bindPermissionHooks } from './ipc/permissions';
import { wireInbox } from './inbox/inbox-wiring';
import { getInboxService } from './inbox/inbox-service';
import { createTransferredExitGate } from './conversations/handoff-exit';
import { hubLeaseRequest, syncSpacesSyncNowAwaited } from './sync-spaces/service';
import type { RequesterTakeoverType } from './conversations/takeover';
import { createTerminalOutputRouter } from './terminal-output-router';
import { failureKind } from './agy/helpers';

// Max age for clipboard paste images (1 hour)

// Root of ~/.claude — used by artifact handlers to locate the central index.
const CLAUDE_DIR = path.join(os.homedir(), '.claude');

// Does this cwd hold a native transcript for the id? Uses the frozen nativeStoreSlug, NOT ccProjectSlug
// (session-store.ts). Checked before resume so SessionManager's silent $HOME fallback never resumes an empty chat.
function nativeTranscriptExists(cwd: string, sessionId: string): boolean {
  return fs.existsSync(path.join(os.homedir(), '.youcoded', 'sessions', nativeStoreSlug(cwd), `${sessionId}.jsonl`));
}

export { resolveAskpassPaths } from './electron-platform';

export function registerIpcHandlers(
  ipcMain: IpcMain,
  sessionManager: SessionManager,
  mainWindow: BrowserWindow,
  skillProvider: LocalSkillProvider,
  commandProvider: CommandProvider,
  hookRelay?: HookRelay,
  remoteConfig?: RemoteConfig,
  remoteServer?: RemoteServer,
  // Multi-window ownership: when a session is created via IPC, assign it to
  // the calling renderer's window so subsequent per-session events route there.
  windowRegistry?: import('./window-registry').WindowRegistry,
  // Lease client, plus a setter that hands main.ts the holder-side takeover handler. Absent: no lease lifecycle at all.
  leaseWiring?: {
    client: import('./conversations/lease-client').LeaseClient;
    setHolderTakeover: (fn: (sessionId: string, from?: { deviceId: string; device: string }, transferNonce?: string) => void) => void;
    // The requester-side takeover flow, built in main.ts.
    requester: RequesterTakeoverType;
    // deviceId is per INSTALL (leases only: it tells a dev instance from the built app). machineId is per MACHINE
    // (device registry only; '' matches no row). Never swap them.
    deviceId: string;
    machineId: string;
    /** Test override; production uses the sync-space service flag. */
    syncEnabled?: () => boolean;
  },
  // The one native runtime, shared with RemoteServer. Carries ChatGPT sign-in with its kill switch already applied.
  runtime?: NativeRuntime,
  // Absent only in tests: every use is optional-chained.
  welcomeBackStore?: WelcomeBackStore,
) {
  // Optional in the signature only because earlier parameters are; a missing runtime fails loudly here.
  if (!runtime) throw new Error('registerIpcHandlers needs the runtime built by createRuntime()');
  // A window's request is one object, the same the phone sends, so one handler serves both and two strings cannot be
  // swapped (tests/wire-shape-parity.test.ts). The per-session maps below are one copy, owned by the runtime.
  const { sessionIdMap, lastModelSeen, topicWatchers, lastTopics, provisionalResumeTitles } = runtime.sessionState;

  // send reaches every window; anything about one session goes through sendForSession (window-delivery.ts).
  const { send, sendForSession, sendToAllMainWindows, broadcastToAllWindows } = createWindowDelivery(mainWindow, windowRegistry);

  // publish is the ONE way a session-scoped push leaves: windows by audience, every phone, the session's record
  // (ast-grep forbids a hand-written pair). A screen whose fill expired lost its held pushes, so it fills again:
  // a window is asked to, a phone is hung up on and refills on reconnect.
  runtime.fills.setExpireHandler((key, sessionId) => {
    const id = Number(key.slice(1));
    if (key[0] === 'w') sendToRenderer(webContents.fromId(id), IPC.SESSION_REFILL, [sessionId]);
    else remoteServer?.dropAudience(id, sessionId);
  });
  const publish = createPublish({
    records: runtime.records,
    fills: runtime.fills,
    toWindows: (sessionId, channel, args, hold) => sendForSession(sessionId, channel, args, hold),
    toSockets: (message, socketIds, hold) => remoteServer?.broadcast(message, socketIds, hold),
    socketsFor: (sessionId) => windowRegistry?.resolveAudience(sessionId).socketIds,
  });

  // The computer's one reading of a Claude Code session's live facts (permission mode, /model, /compact, clear).
  const liveFacts = new SessionLiveFacts({
    publish,
    records: runtime.records,
    currentMode: (id) => sessionManager.getSession(id)?.permissionMode,
    onModeRead: (id, mode) => { const info = sessionManager.getSession(id); if (info) info.permissionMode = mode; }, // WHY: see session-live.ts onModeRead
    // A Claude Code session: not native (its host says these things itself) and not a plain shell.
    isClaude: (id) => { const info = sessionManager.getSession(id); return !!info && isClaudeCode(info.provider); }, // WHY positive test: `!== native && !== shell` counted every new provider (Antigravity) as Claude Code and gave it a PTY screen reader
    // A confirmed Stop also withdraws the chat's media card (a Claude Code turn has no signal to abort).
    onStopConfirmed: (id) => mediaSupport.asks.clearChat(id, 'stop'),
  });

  // Media making: one runner for both chat kinds, with its ask book and chat keys. Installed here (desktop and phone) for
  // create-runtime's lazy `services.media` and ipc/media.ts.
  const mediaSupport = createMediaSupport({
    os: mediaOsActions,
    registry: runtime.providerRegistry,
    records: runtime.records,
    publishAsk: (id, ask) => liveFacts.mediaAsk(id, ask),
    publishJobs: (id, jobs) => liveFacts.mediaJobs(id, jobs),
    // These two resume under the same id, so it is the chat's lasting one; a Claude Code chat's id changes with each launch.
    ownsLastingId: (id) => { switch (sessionManager.getSession(id)?.provider) { case 'native': case 'antigravity': return true; default: return false; } },
    isClaude: (id) => { const info = sessionManager.getSession(id); return !!info && isClaudeCode(info.provider); }, // an Antigravity chat is not Claude Code
    log: (level, msg, data) => log(level, 'Media', msg, data as Record<string, unknown> | undefined),
  });
  installMediaSupport(mediaSupport);
  // The Claude Code half: a relay hands make_picture to the same runner. Stopped in cleanup().
  startMediaRelay(sessionManager, runtime.records);
  // What each Claude Code conversation has running in the background, from its own hooks: the status-bar chips read it.
  const runningWork = new RunningWorkTracker({
    publish: (id, work) => liveFacts.runningWork(id, work),
    onStopRead: (id, hasList) => runtime.records.noteStopRead(id, hasList),
    // WHY isClaudeCode (merge): master wrote `!== native && !== shell`, which would count an Antigravity chat as Claude Code.
    isClaude: (id) => { const info = sessionManager.getSession(id); return !!info && isClaudeCode(info.provider); },
  });

  // "3d Idle" on a chat reopened today: its last message's time is only in its file (last-message-time.ts). Never delays the resume.
  const seedLastMessageTime = (id: string, file: string): void => {
    void readLastMessageAt(file).then((at) => { if (at !== null) runtime.records.noteLastMessageAt(id, at); });
  };

  // The Browser's open question becomes a session fact, so a phone can draw it.
  setBrowserAskListener((id, prompt) => liveFacts.browserAsk(id, prompt));
  const stopClaudeControlReceipts = subscribeClaudeControlReceipts(sessionManager, runtime.records, liveFacts);
  // One host terminal reader drives cards, attention and positive queue input ownership; windows/phones consume its published verdicts.
  let onMainAttention: ((sessionId: string, state: 'ok' | 'stuck') => void) | null = null; // set once the status relay below exists
  let claudeQueues: ReturnType<typeof wireClaudeQueues>;
  const screens = new SessionScreens({
    records: runtime.records,
    live: liveFacts,
    isClaude: (id) => { const info = sessionManager.getSession(id); return !!info && isClaudeCode(info.provider); }, // WHY positive test: `!== native && !== shell` counted every new provider (Antigravity) as Claude Code and gave it a PTY screen reader
    size: (id) => sessionManager.getPtySize(id),
    onAttention: (id, state) => { onMainAttention?.(id, state); }, // Host readings fill the same tray/badge cache even with no window.
    onQueueInputReady: id => claudeQueues?.wake(id),
    onInputBlocked: (id, blocked) => { sessionManager.setInputBlocked(id, blocked); }, // WHY: main reads the terminal itself now (master's window reported this over a channel)
    // The held-message card names the sender by your title.
    peerTitles: createPeerTitleCache(() => loadPeerTitles(sessionManager.listSessions(), sessionIdMap)),
  });
  claudeQueues = wireClaudeQueues(sessionManager,runtime.records,screens,publish,()=>app.getPath('userData'));
  // "Continue when my limit resets": the computer's one timer, for every screen.
  const limitResume = wireLimitResume({
    userData: app.getPath('userData'), publish, records: runtime.records, sessions: sessionManager, claudeIds: sessionIdMap, screens,
    claudeQueue: claudeQueues ? (id, action) => claudeQueues!.action(id, action) : undefined,
    nativeContinue: (id) => runtime.nativeHost.continueTurn(id),
    chatgptStatus: () => runtime.chatgptAuth?.status() ?? null,
    inbox: getInboxService,
  });
  runtime.records.onScreenNeedChange((id) => { screens.refresh(id); limitResume.refresh(id); });
  // Phone terminal replay keeps at most 4M units while remote is on; the host screen/input gate always receives every live chunk.
  sessionManager.setChunkNoter((id, data) => (remoteServer?.isRunning() ? runtime.records.notePty(id, data) : null));

  // Returned from this function for the chatsearch outbox, which changes flags and tags outside any window's request.
  const broadcastSessionMeta = (sessionId: string, payload: { flag: string; value: boolean } | { note: string }): void => {
    // Windows get (sessionId, change); phones get {sessionId, ...change} — the two shapes the pair always sent.
    publish(sessionId, IPC.SESSION_META_CHANGED, { sessionId, ...payload }, { windowArgs: [sessionId, payload], everyPhone: true });
  };



  // Defined after broadcastToAllWindows exists.
  const broadcastTagsChanged = (): void => {
    remoteServer?.broadcast({ type: IPC.TAGS_CHANGED, payload: {} });
    broadcastToAllWindows(IPC.TAGS_CHANGED, {});
  };

  // --- Theme file watcher ---
  // Phones and remote browsers have no window here; without the broadcast a removed theme stays in their list.
  const stopThemeWatcher = watchThemes((slug) => remoteServer?.broadcast({ type: IPC.THEME_RELOAD, payload: { slug } }));

  // The channels are table entries; the theme favourites and window controls act on objects built here.
  bindAppearance(skillProvider.configStore);
  // Settle new-install versus existing theme default before any window reads the file or the wizard finishes.
  // Not awaited: appearance:get/set wait for it.
  void settleThemeDefault(FirstRunManager.isFirstRun());
  bindWindow({ getMainWindow: () => mainWindow, getDirectory: () => windowRegistry?.getDirectory((id) => sessionManager.getSession(id)) });
  bindShell({ getMainWindow: () => mainWindow });

  // The drag path and the consent test read the cached status, so it stays in this process and is handed to the table.
  bindBuddy({ helper: { refresh: refreshBuddyHelperStatus, showRefusal: buddyShowRefusal, install: installHelper, remove: removeHelper } });


  // The shared config store: theme installs are recorded for update tracking.
  const themeMarketplace = new ThemeMarketplaceProvider(skillProvider.configStore);
  bindSkillsDeps({ skillProvider, sessionManager, themeUpdates: () => themeMarketplace.listUpdates() });
  bindThemeMarketplace(themeMarketplace);
  // Integrations install as plugins, so it needs the marketplace lookup.
  const integrationInstaller = new IntegrationInstaller({
    getPluginEntryById: async (id: string) => {
      try {
        const entries = await skillProvider.listMarketplace();
        return entries.find((e) => e.id === id) ?? null;
      } catch {
        return null;
      }
    },
  });

  // Forwarded on nextTick so SESSION_CREATE can run assignSession first; otherwise a session made in window 2 lands
  // in window 1. assignSession must stay before the handler's first await (ipc-handlers-create-ownership.test.ts).
  const startedIn = new Map<string, string>(); // each chat's folder, for the exit below: the record is gone by then
  sessionManager.on('session-created', (info) => {
    startedIn.set(info.id, info.cwd);
    // Synchronous, so the record exists before any of the session's events.
    runtime.records.begin(info.id);
    if (isClaudeCode(info.provider)) runtime.records.expectStopList(info.id);
    process.nextTick(() => sendForSession(info.id, IPC.SESSION_CREATED, [info]));
  });
  attachStartupDialogLog(sessionManager, hookRelay, log, (id) => sessionManager.markStarted(id)); // desktop.log + SessionInfo.awaitingStart

  // The queue of pending docx/xlsx comment changes follows each session's lifecycle.
  wireDocCommentsSessionLifecycle(sessionManager);
  // The resume-time title re-apply uses the same two calls as the namer, and a pill updates only when both fire.
  // Planted opening-words names are not titles: the `hasTitle` checks look through them (create-runtime.ts).
  const resumeTitleDeps: ResumeTitleDeps = {
    // The store is null for the whole launch when the managed folders are unavailable; the next turn names the chat.
    getStoredTitle: async (sessionId) => (await getConversationStore()?.get('native', sessionId))?.title,
    onTitle: (sessionId, title, opts) => {
      if (opts?.provisional) provisionalResumeTitles.mark(sessionId, title);
      sendForSession(sessionId, IPC.SESSION_RENAMED, [sessionId, title]);
      broadcastRename(sessionId, title);
    },
    getOpeningTitle: (sessionId) => nativeHost.openingTitle(sessionId),
  };

  // WHY the code goes in the message: the screen switches on the code (shared/agy-errors.ts), and it survives the invoke and the phone's socket.
  const codedAgyError = (e: unknown): unknown => (e instanceof AgyCreateError ? new Error(formatAgyError(e.code, e.message, e.detail)) : e);
  const leasesEnabled = () => leaseWiring?.syncEnabled?.() ?? isSyncSpacesEnabled();
  // Session CRUD. The same operation serves Electron and the remote socket;
  // admission happens before createSession can spawn a writer on either path.
  const startSession = async (event: { sender: { id: number; isDestroyed?: () => boolean } } | null, rawOpts: Parameters<SessionManager['createSession']>[0], attemptCheck?: () => void) => {
    // The window can close while admission or startup awaits. "No folder" becomes the app's empty folder here, before
    // anything sees a cwd.
    const checkWindow = () => { attemptCheck?.(); if (event?.sender.isDestroyed?.()) throw new Error('The window closed before this conversation opened.'); };
    checkWindow();
    // No session may exist before the admin capability is settled: its tool description would keep the placeholder for
    // good (prompt cache). Waits only in the first moments after launch.
    await adminCapabilityReady();
    checkWindow();
    let opts = resolveNoFolderCwd(rawOpts, app.getPath('userData'));
    if (opts.provider === 'shell') {
      // Second check beside the channel's phone guard: a terminal is only opened from this computer's own windows.
      if (!event) throw new Error('A terminal session can only be opened from the app itself.');
      opts = await prepareTerminalSession(opts);
      checkWindow();
    }
    // A Claude Code chat in the app's own "No folder" folder is not asked "Trust this folder?" (mcp-reconciler.ts has WHY).
    if ((opts.provider ?? 'claude') === 'claude' && opts.cwd && opts.cwd !== rawOpts.cwd && path.basename(opts.cwd) === NO_FOLDER_DIR_NAME) {
      await trustAppOwnedFolder(opts.cwd);
      checkWindow();
    }
    // Refused before any Node check, so a provider that cannot launch says so instead of asking to install Node.
    if (!PROVIDER_CAPS[providerOrLegacyClaude(opts.provider)].launchable) {
      throw new Error(`The ${opts.provider} provider cannot start a session yet.`);
    }
    // WHY before anything else of the start: the refusal must leave no tab behind, and nothing may be installed or sent before the person accepted.
    if (opts.provider === 'antigravity') {
      await runtime.agy.requireNotice(opts.agyNoticeAccepted === true).catch((e) => { throw codedAgyError(e); });
      // WHY at once: a window that opens or reloads is handed the last status (session:list); one built before this answer would ask the person again.
      if (opts.agyNoticeAccepted === true) statusFeed.push();
      checkWindow();
    }
    // AGY-SILENT-DEFAULT: non-native => Node/Claude prerequisites; the `launchable` refusal just above stops every provider that is not claude/native/shell.
    if (providerOrLegacyClaude(opts.provider) !== 'native') {
      const refusal = await nodeRefusal('for this kind of session');
      if (refusal) throw new Error(refusal);
      checkWindow();
    }
    // A resume, or a quick New conversation, never passes the model picker's "Claude Code not installed" row.
    if (providerOrLegacyClaude(opts.provider) === 'claude') { await sessionManager.ensureClaudeCode?.(); checkWindow(); }
    // Snapshot BEFORE spawn (a fallback page can otherwise include new turns); then a resume naming no model reopens on the conversation's own, for every screen and both doors (resume-model.ts).
    const resumeBoundary = opts.provider === 'claude' && opts.resumeSessionId
      ? snapshotResumeBoundary(opts.cwd, opts.resumeSessionId) : null;
    opts = await withResumeModel(opts, resumeBoundary?.jsonlPath); await sessionManager.primeStartMode?.(opts.cwd); checkWindow(); // primeStartMode: the folder's own default permission mode, read before the start
    // The page's assistant (pages-finish step 3): a chat for a page gets its note and folder (page-assistant-session.ts).
    const prepared = await preparePageChat(opts); opts = prepared.opts; checkWindow();
    const info = sessionManager.createSession(opts);
    if (resumeBoundary) pager.noteResumeBoundary(info.id, resumeBoundary);
    if (resumeBoundary) seedLastMessageTime(info.id, resumeBoundary.jsonlPath);
    if (prepared.page) pageChatStarted(info, prepared.page, opts.resumeSessionId, (id, note) => nativeHost.setPageNote(id, note), (id, name) => provisionalResumeTitles.mark(id, name));
    // WHY: a holder takeover can arrive during the FIRST native await or before
    // CC emits SessionStart. Register the resumed identity synchronously now.
    if (opts.resumeSessionId) {
      writerGenerations.set(info.id, (writerGenerations.get(info.id) ?? 0) + 1);
      sessionIdMap.set(info.id, opts.resumeSessionId);
      if (leaseWiring && leasesEnabled()) admittedResumes.add(info.id);
      if (info.provider === 'claude') {
        awaitingFirstResumeHook.add(info.id);
        // A resumed conversation keeps its media chat key (and so its spending).
        void mediaSupport.chatKeys.onSpawn(info.id, opts.resumeSessionId).then(() => mediaSupport.republishJobs(info.id)).catch((e) => log('WARN', 'Media', 'chat key at spawn failed', { error: String(e) }));
      }
      // A resumed chat already has messages, so it counts as open at once; a new one only at its first message.
      if (info.provider !== 'shell') trackWelcomeBack(info.id, opts.resumeSessionId, info.provider, info.skipPermissions === true);
      // A resumed Claude Code pill shows "Resuming..." until the stored title (or the opening words, as the Resume list
      // shows them, still replaceable) is put back. Fire-and-forget: never delays or fails the resume.
      if (info.provider === 'claude') {
        const conversationId = opts.resumeSessionId;
        const jsonlPath = resumeBoundary?.jsonlPath;
        void reapplyStoredTitle({
          getStoredTitle: async () => (await getConversationStore()?.get('claude', conversationId))?.title,
          onTitle: resumeTitleDeps.onTitle,
          getOpeningTitle: async () => (jsonlPath ? (await readSessionTranscriptMeta(jsonlPath, true)).fallbackTitle ?? undefined : undefined),
        }, info.id);
      }
    }
    // Ownership BEFORE the first native await, or session-created (next tick) reaches the wrong window. A buddy's
    // session belongs to the leader window.
    if (windowRegistry && event) {
      let targetId = event.sender.id;
      if (windowRegistry.getKind(event.sender.id) === 'buddy') {
        const leader = windowRegistry.getLeaderId();
        if (leader != null) targetId = leader;
      }
      try { windowRegistry.assignSession(info.id, targetId); }
      catch (e) { log('WARN', 'IPC', 'assignSession failed', { error: String(e) }); }
    }
    // Antigravity chats have no PTY worker either: start `agy acp` through AgyManager now that createSession minted the SessionInfo.
    // A resume re-attaches through AgyManager.resume (saved header -> session/resume -> session/load -> re-seed); a fresh chat creates.
    if (info.provider === 'antigravity') {
      // A page chat's note: Antigravity takes it as instructions when it makes a conversation.
      const told = prepared.page ? { instructions: prepared.page.note } : {};
      try {
        // WHY announced before the first event: noteTranscriptEvent needs the cwd to build the record's project and transcript path.
        if (opts.resumeSessionId) {
          // An effort level picked on an unopened chat applies as it reopens.
          const resumed = await runtime.agy.resume(info.id, { ...told, ...(info.model ? { modelId: info.model } : {}), ...(opts.effort ? { effort: opts.effort } : {}) });
          info.cwd = resumed.cwd; // the saved chat's own folder wins over whatever the Resume row passed
        } else await runtime.agy.create(info.id, { ...told, cwd: info.cwd, ...(info.model ? { modelId: info.model } : {}) });
        noteSessionStarted(info.id, info.cwd, 'antigravity');
        sessionIdMap.set(info.id, info.id);
        runtime.records.followOwnTasks(info.id);
        if (opts.resumeSessionId) void runtime.agy.transcriptPathFor(info.id).then((file) => { if (file) seedLastMessageTime(info.id, file); }).catch(() => { /* benign: the idle time then counts from the reopening */ });
        checkWindow();
        // Antigravity names a conversation only once, so put the saved name back: the list's own (it holds a typed one),
        // our copy's, then the opening words, so it never says "Resuming..." for good.
        if (opts.resumeSessionId) void (async () => {
          const saved = await runtime.agy.savedName(info.id).catch((): { title?: string; opening?: string } => ({}) /* benign: an unreadable copy has no name to give; the chat then reads "New Session" */);
          const listed = (await getConversationStore()?.get('antigravity', info.id).catch(() => null /* benign: our own saved copy answers instead */))?.title;
          // WHY the live name is asked again: Antigravity may have named the chat while the saved names were being read.
          const unnamed = () => !isRealSessionName(sessionManager.getSession(info.id)?.name);
          const applied = await reapplyStoredTitle({
            getStoredTitle: async () => (isRealSessionName(listed) ? listed : saved.title),
            onTitle: resumeTitleDeps.onTitle,
            getOpeningTitle: async () => (unnamed() ? saved.opening : undefined),
          }, info.id);
          if (!applied && unnamed()) resumeTitleDeps.onTitle(info.id, NEW_SESSION, { provisional: true });
        })();
      } catch (e) {
        // WHY teardown on any failure (incl. a window closing mid-start): a record with no process must not linger as a dead tab.
        // WHY not for "already open": a duplicate create/resume reuses the live chat's id, so this teardown would kill the healthy chat.
        if (shouldTearDownAfterFailedStart(e)) {
          // A reopen that failed is not open: Welcome back must not offer it again.
          if (opts.resumeSessionId) untrackWelcomeBack(info.id);
          await runtime.agy.destroy(info.id);
          sessionManager.destroySession(info.id);
          windowRegistry?.endSession(info.id);
        }
        log('ERROR', 'IPC', 'antigravity session start failed', { sessionId: info.id, error: failureKind(e) });
        throw codedAgyError(e);
      }
      return info;
    }
    // Native sessions have no PTY worker: start or resume them in the host. info.id already equals a resumed id.
    if (info.provider === 'native') {
      nativeStarting.add(info.id);
      // Only a resume that really restored data may wear the stored name; one can refuse or start fresh under the id.
      let didResume = false;
      try {
        if (opts.resumeSessionId) {
          // Resolve the transcript's folder BEFORE resume(): with no cwd SessionManager falls back to $HOME (a blank chat).
          // The resume binding is applied inside resume(), before context and model profiling.
          let resolvedCwd: string | undefined;
          let refusal: string | undefined;
          if (opts.cwd && fs.existsSync(opts.cwd) && nativeTranscriptExists(opts.cwd, opts.resumeSessionId)) {
            // Happy path: the transcript is exactly where the caller said (same device).
            resolvedCwd = opts.cwd;
          } else {
            // No usable cwd: take the project folder from the synced record, as the Resume list does.
            const rec = await getConversationStore()?.get('native', opts.resumeSessionId);
            if (rec) {
              const folder = await buildLocalProjectResolver()(rec);
              if (folder && nativeTranscriptExists(folder, opts.resumeSessionId)) {
                resolvedCwd = folder;                       // located locally under a resolved folder
              } else if (folder) {
                // Folder is here but its transcript isn't — the record synced ahead
                // of the bytes (a peer created it; this device hasn't pulled it yet).
                refusal = "This conversation hasn't synced to this device yet — its messages aren't here.";
              } else {
                // The project folder itself isn't present on this device.
                refusal = `This conversation's project folder ('${rec.projectName}') isn't on this device.`;
              }
            }
          }

          if (refusal) {
            throw new Error(refusal);
          } else if (resolvedCwd) {
            info.cwd = resolvedCwd; // fix the SessionInfo so downstream (noteSessionStarted, eager model, renderer) reads the validated cwd
            didResume = await nativeHost.resume(opts.resumeSessionId, resolvedCwd, opts.binding);
            // Existence is not readability; false means no harness was started.
            if (!didResume) throw new Error('This conversation could not be resumed — its saved data could not be read.');
          } else {
            const resumed = await nativeHost.resume(opts.resumeSessionId, info.cwd, opts.binding);
            didResume = resumed;
            // Nothing stored: start fresh under the same id, so the screen is never left without a live session behind it.
            const fallbackBinding = opts.binding;
            // WHY: an EXISTING file with no readable header was never "not persisted" — create() appended a 2nd header.
            if (!resumed && nativeTranscriptExists(info.cwd, opts.resumeSessionId)) throw new Error('This conversation could not be resumed — its saved data could not be read.');
            if (!resumed && fallbackBinding) {
              await nativeHost.create({ sessionId: info.id, cwd: info.cwd, binding: fallbackBinding, presetId: opts.preset });
            } else if (!resumed && !opts.binding) {
              // The screen already shows an empty chat, so say why it cannot be resumed.
              throw new Error('This conversation could not be resumed — its saved data is missing.');
            }
          }
        } else {
          if (!opts.binding) throw new Error('A model is required to start this conversation.');
          await nativeHost.create({ sessionId: info.id, cwd: info.cwd, binding: opts.binding, presetId: opts.preset });
        }
        checkWindow();
        // The resolved preset id (a stored legacy id maps to the current one), for the badge and resume rows.
        info.harnessId = nativeHost.getHarnessId(info.id) ?? undefined;
        info.harnessName = nativeHost.getHarnessName(info.id) ?? undefined;
        // So a new session's first render knows whose plan it spends.
        info.providerType = bindingToPortableModel(nativeHost.getBinding(info.id), await providerRegistry.list())?.providerType;

        // Native has no CC hook; this identity mapping also powers holder teardown.
        writerGenerations.set(info.id, (writerGenerations.get(info.id) ?? 0) + 1);
        sessionIdMap.set(info.id, info.id);
        noteSessionStarted(info.id, info.cwd, 'native');
        // The screen shows "Resuming..." and the namer never renames a titled chat, so put the stored title back. Only for a
        // true resume, and fire-and-forget.
        if (didResume) {
          void reapplyStoredTitle(resumeTitleDeps, info.id);
          const saved = nativeHost.captureHandoffWriter(info.id)?.transcriptPath;
          if (saved) seedLastMessageTime(info.id, saved);
        }
        // Seed lastUsedModel: after noteSessionStarted (a no-op without it) and after the binding exists.
        void resolvePortableModel(info.id)
          .then((ref) => { if (ref) noteModelUsed(info.id, ref); })
          .catch(() => { /* best-effort — the first turn-complete catches up */ });
        // Resumes acquired before creation; fresh ones acquire here. A denial ends the session; offline stays usable.
        if (!opts.resumeSessionId && leaseWiring && leasesEnabled()) {
          const acquired = await leaseWiring.client.acquire(info.id).catch(() => null);
          if (acquired?.ok === false) {
            throw new Error('This chat is open on another device.');
          }
        }
        checkWindow();
        if (nativeExited.has(info.id)) throw new Error('This conversation ended before startup completed.');
      } catch (e) {
        // A failed destroy may leave a harness still appending: keep its identity and lease until teardown succeeds.
        try {
          await nativeHost.destroy(info.id);
          await resumeAdmission.waitForStop(opts.resumeSessionId ?? info.id);
          resumeAdmission.clearProtection(opts.resumeSessionId ?? info.id);
          sessionManager.destroySession(info.id);
          // Teardown succeeded, so this failed resume is not "open" and must not be offered at the next launch.
          if (opts.resumeSessionId) untrackWelcomeBack(info.id);
        } catch (cleanupError) {
          resumeAdmission.protect(opts.resumeSessionId ?? info.id);
          log('ERROR', 'IPC', 'native teardown after startup failure failed', { sessionId: info.id, error: String(cleanupError) });
          throw new Error(`This chat couldn’t start (${String(e)}), and it couldn’t be shut down cleanly (${String(cleanupError)}).`);
        } finally { nativeStarting.delete(info.id); nativeExited.delete(info.id); }
        sessionIdMap.delete(info.id);
        // endSession, not releaseSession: no phone should keep watching a session that never started.
        windowRegistry?.endSession(info.id);
        log('ERROR', 'IPC', 'native session start failed', { sessionId: info.id, error: String(e) });
        throw e;
      }
      nativeStarting.delete(info.id);
      nativeExited.delete(info.id);
      localModels.warm(info.id);   // load a local model now and read the chat's opening (see the function)
    } else if (info.provider === 'claude') {
      // Every chat says what the assistant started with; Claude Code has no host, so it is assembled here. After the
      // renderer has the session (nextTick), in a worker because the scans would freeze windows, and never fatal.
      void timeSessionSetup('claude-context', () => sessionDiscovery.claudeContext(info.cwd, info.model ?? null)).then((context) => {
        if (!sessionManager.getSession(info.id)) return; // closed during discovery
        publish(info.id, IPC.NATIVE_SESSION_CONTEXT, { sessionId: info.id, context });
      }).catch((err) => {
        log('ERROR', 'ipc-handlers', 'could not describe a Claude Code session context', { sessionId: info.id, error: String(err) });
      });
    }
    checkWindow();
    return info;
  };
  const createSession = async (event: { sender: { id: number; isDestroyed?: () => boolean } } | null, opts: Parameters<SessionManager['createSession']>[0]) => {
    if (!opts.resumeSessionId) return startSession(event, opts);
    let started = false;
    const result = await resumeAdmission.open(opts.resumeSessionId, () => {
      started = true;
      return startSession(event, opts);
    }, !!leaseWiring && leasesEnabled());
    if (result.status === 'lease-denied') return result;
    // A duplicate open is shown by the window that owns it. With no owner (started by a phone or a handoff) its events
    // go to the primary window, so that one is asked; if closed, none is.
    const owner = windowRegistry?.getOwner(result.id);
    let elsewhere = false;
    if (!started && event) {
      const target = owner != null ? webContents.fromId(owner)
        : (!mainWindow.isDestroyed() ? mainWindow.webContents : undefined);
      if (target) {
        target.send(IPC.SESSION_FOCUS_REQUEST, result.id);
        const shownIn = BrowserWindow.fromWebContents(target);
        if (shownIn) bringForward(shownIn);
        // Said in the reply so the asking window adds no tab of its own for a chat it will never be sent.
        elsewhere = target.id !== event.sender.id;
      }
    }
    return started ? result : { ...result, reused: true as const, ...(elsewhere ? { elsewhere: true as const } : {}) };
  };

  // Chats whose program ended with an error: still on screen, and theirs to close.
  const crashedChats = new Set<string>();
  // An ended chat keeps the id it is saved under, for what is still set on its leftover tab. null = it ended before
  // it had one, and saving under the screen's own id would seed a junk record that syncs to every device.
  const endedChats = new Map<string, string | null>();
  const storeIdOf = (sessionId: string): string | null => {
    const live = sessionIdMap.get(sessionId);
    if (live) return live;
    const ended = endedChats.get(sessionId);
    return ended === undefined ? sessionId : ended;
  };

  // The teardown behind session:destroy (table entry, main/ipc/session.ts): the computer's windows AND a
  // phone run this one body, so a phone's close also releases the hold and forgets it for Welcome back.
  const destroySession = async (sessionId: string): Promise<boolean> => {
    // WHY: admission is keyed by CONVERSATION id; a Claude session's desktop id
    // differs. Capture it before teardown can drop the mapping.
    const conversationId = sessionIdMap.get(sessionId) ?? sessionId;
    // Idempotent + no-op for non-native ids: flushes/tears down the native
    // HarnessSession if this id is live, otherwise returns immediately.
    await nativeHost.destroy(sessionId);
    // Idempotent + no-op for ids that are not Antigravity chats: ends the `agy acp` child and expires its open permission cards.
    await runtime.agy.destroy(sessionId);
    await resumeAdmission.waitForStop(conversationId);
    // WHY: an earlier direct destroy may have left this Claude writer unproven.
    // A later IPC destroy cannot clear its protection without PTY-exit proof.
    const recoveredWriter = handoffAttempts?.hasSession(sessionId) ? false : resumeAdmission.clearProtection(conversationId);
    // Drop the namer's state for this session.
    sessionNamer.forget(sessionId);
    // Dropped on close, not on exit: an ended conversation stays on screen and must still scroll back.
    pager.forget(sessionId);
    // Destroy emits session-exit before the PTY is killed. A transferred writer keeps its pin until the worker proves
    // the exit, even if the tab closes.
    const pinnedClaude = handoffAttempts?.hasSession(sessionId) && sessionManager.getSession(sessionId)?.provider === 'claude';
    const stopProof = pinnedClaude ? await sessionManager.stopSessionForHandoff(sessionId) : null;
    if (pinnedClaude && stopProof?.status !== 'stopped') resumeAdmission.protect(conversationId);
    // WHY: a proven stop already removed the manager entry, so destroySession
    // finds nothing; that is still a successful close, not a failure.
    const result = sessionManager.destroySession(sessionId) || (!!pinnedClaude && stopProof?.status === 'stopped');
    // No SessionManager entry remains to emit exit after a failed startup.
    if (recoveredWriter && !result) resumeAdmission.end(conversationId);
    if (result && !pinnedClaude) handoffAttempts?.ended(sessionId);
    if (result) {
      // Explicit user-initiated destroy → treat as clean exit (0). The
      // reducer no-ops clean exits unless a turn was in flight.
      sendForSession(sessionId, IPC.SESSION_DESTROYED, [sessionId, 0]);
      windowRegistry?.endSession(sessionId); // the session is over: windows' AND phones' interest ends (R5-3)
      // Only this path means "the person closed it": exit and quit also destroy, and must keep it for Welcome back.
      untrackWelcomeBack(sessionId);
      getInboxService()?.chatClosed(sessionId, conversationId);
    } else if (crashedChats.delete(sessionId)) {
      getInboxService()?.chatClosed(sessionId, storeIdOf(sessionId));
      // Closing a chat that already crashed: the person is done with it, on every screen still showing it. To every
      // window: the exit already dropped who owned it, so sendForSession would reach only the leader.
      send(IPC.SESSION_DESTROYED, sessionId, 0);
      remoteServer?.announceClosed?.(sessionId);
      untrackWelcomeBack(sessionId);
    }
    return result;
  };

  // session:list / :selected / :switch are table entries now (main/ipc/session.ts); the window-scoped list
  // and the per-window selection cache read windowRegistry through bindSessionOps.




  // model:read-last is a table entry too (main/ipc/model.ts).

  // The defaults channels are table entries; every read and save also refreshes main.ts's override cache (the permission
  // hook reads it), including a save from a phone.
  setPermissionOverridesSink(setPermissionOverrides);

  bindUi({ getCommands: () => commandProvider.getCommands(), emitUiAction: (action) => sessionManager.emit('ui-action', action) });
  bindIntegrations(integrationInstaller);

  // --- Remote access settings ---
  const applyKeepAwake = createKeepAwake(remoteConfig);

  bindRemoteAdmin({ config: remoteConfig, server: remoteServer, applyKeepAwake });
  if (remoteConfig) {
    resumeKeepAwake(remoteConfig, applyKeepAwake);
    // remote:rehydrate is connection housekeeping: the phone's answer is in remote-server.ts, and a window is the copy.
    ipcMain.handle(IPC.REMOTE_REHYDRATE, async () => ({ ok: false, code: 'not-remote' }));

    // A screen action sent by a phone reaches the windows.
    sessionManager.on('ui-action', (action: any) => {
      send(IPC.UI_ACTION_RECEIVED, action);
    });
  }

  // session:browse / :history / :input / :resize are table entries (main/ipc/session.ts).

  // Flow control must agree exactly with where output is routed, so both read this one rule.
  const routeTargets = (sessionId: string): number[] => {
    const ids = windowRegistry ? [...windowRegistry.resolveAudience(sessionId).windowIds] : [];
    if (ids.length === 0 && !mainWindow.isDestroyed()) ids.push(mainWindow.webContents.id);
    return ids;
  };
  // Registered BEFORE the router's own pty-output listener, so the computer's readings see each chunk first.
  sessionManager.on('pty-output', (sessionId: string, data: string) => {
    // One reading of the permission-mode footer, not one per screen.
    liveFacts.noteOutput(sessionId, data);
    screens.noteOutput(sessionId, data); // the computer's own copy of the terminal
  });
  // The worker's repaint nudge resizes without session:resize, so the computer's terminal copy follows these reports.
  sessionManager.on('pty-size', (sessionId: string, cols: number, rows: number) => screens.noteResize(sessionId, cols, rows));
  const terminalOutput = createTerminalOutputRouter({
    sessionManager, windowRegistry, routeTargets,
    sendForSession: (sessionId, channel, args) => sendForSession(sessionId, channel, args),
    fromId: (id) => webContents.fromId(id) as any,
  });
  // Renderer signals terminal is mounted and listening; `windowId` is the window that said so (ctx.sender.id).
  const signalTerminalReady = (sessionId: string, windowId?: number): void => terminalOutput.ready(sessionId, windowId);
  // Flow control + repaint (desktop windows only; table entries in main/ipc/session.ts refuse a phone's copy silently).
  const ackTerminalOutput = (sessionId: string, windowId: number | undefined, chars: number): void => terminalOutput.ack(sessionId, windowId, chars);
  const requestTerminalRepaint = (sessionId: string, windowId?: number): void => terminalOutput.repaint(sessionId, windowId);

  // Forward session exit events — exitCode is piped through to the renderer
  // so the reducer can distinguish clean shutdowns from 'session-died' cases.
  sessionManager.on('session-exit', (sessionId: string, exitCode: number, _provider?: string, ended?: SessionInfo) => {
    void claudeQueues?.forget(sessionId).catch(error => log('WARN','ClaudeQueue','Queue close failed',{error:String(error)}));
    // WHY the ids ride along on a crash: the screen keeps that chat and offers Resume, and only this process knows its
    // conversation (a later listener drops it).
    const conversation = sessionIdMap.get(sessionId);
    const projectPath = startedIn.get(sessionId);
    startedIn.delete(sessionId);
    if (exitCode !== 0) crashedChats.add(sessionId);
    // A move to another device stops the program on purpose.
    if (exitCode !== 0 && ended && isClaudeCode(ended.provider) && !handoffAttempts?.hasSession(sessionId)) {
      getInboxService()?.crashed({ id: sessionId, conversationId: conversation ?? null, name: ended.name, cwd: ended.cwd, provider: 'claude' });
    }
    const resume = exitCode !== 0 && conversation && projectPath ? [{ claudeSessionId: conversation, projectSlug: ccProjectSlug(projectPath), projectPath }] : [];
    sendForSession(sessionId, IPC.SESSION_DESTROYED, [sessionId, exitCode, ...resume]);
    if (resume[0]) remoteServer?.noteCrashResume?.(sessionId, resume[0]);
    limitResume.forget(sessionId); // a closed chat cancels its wait
    // Before the record goes, so withdrawing the media card publishes its clear.
    mediaSupport.asks.clearChat(sessionId, 'exit');
    mediaSupport.chatKeys.forget(sessionId);
    runtime.records.drop(sessionId); // the session is over: its record goes with it
    liveFacts.forget(sessionId);
    runningWork.forget(sessionId);
    screens.forget(sessionId);
    terminalOutput.end(sessionId);
    windowRegistry?.endSession(sessionId); // over: windows' AND phones' watches go (a window merely releasing keeps phones', R5-3)
  });

  // Delete .context-* files a crash left behind (normally removed at session exit).
  try {
    const claudeDir = path.join(os.homedir(), '.claude');
    const entries = fs.readdirSync(claudeDir);
    for (const entry of entries) {
      // Prune orphaned context + session-stats files from crashed sessions
      if (entry.startsWith('.context-') || entry.startsWith('.session-stats-')) {
        fs.unlink(path.join(claudeDir, entry), () => {});
      }
    }
  } catch { /* directory doesn't exist or unreadable — fine */ }

  // The 10 s status push and the session summaries, with what they remember (status-feed.ts).
  const statusFeed = createStatusFeed({ sessionIdMap, sessionManager, runtime, mainWindow, windowRegistry, remoteServer, send });
  // What "is anybody looking at this reply?" and the "response ready" chime need from windows and phones.
  Object.assign(runtime.replyScreens, {
    showing: (door: 'desktop' | 'remote', id: number) => {
      if (door === 'remote') return windowRegistry?.isSocket(id) === true;
      const wc = webContents.fromId(id);
      const win = wc && !wc.isDestroyed() ? BrowserWindow.fromWebContents(wc) : null;
      return !!win && !win.isDestroyed() && win.isVisible() && !win.isMinimized();
    },
    chime: () => {
      // One window only, or two open windows chime twice for one reply.
      const id = windowRegistry?.getLastFocusedMainId();
      sendToRenderer(id != null ? webContents.fromId(id) : (!mainWindow.isDestroyed() ? mainWindow.webContents : null), IPC.ATTENTION_CHIME, []);
      remoteServer?.broadcast({ type: IPC.ATTENTION_CHIME, payload: {} });
    },
  });
  void runtime.replyAttention.start();
  // Input inside a page preview never reaches our page's listeners. Only our own windows count: the assistant drives
  // its Browser with the same events.
  setAppInputListener((id) => { if (windowRegistry?.getWindowIds().includes(id)) runtime.replyAttention.noteComputerInput(); });

  // The first hook event means a session is live: push at once.
  let sentInitialStatus = false;
  hookRelay?.on('hook-event', () => {
    if (sentInitialStatus) return;
    sentInitialStatus = true;
    statusFeed.push();
  });

  // The Auto-Title hook names files by Claude's session id; hook events carry both ids, which is how they are mapped.
  const topicDir = path.join(os.homedir(), '.claude', 'topics');
  // (sessionIdMap — desktop session ID → Claude Code session ID — now lives in the runtime's
  // session-state.ts, shared by every handler group; see the destructure at the top.)
  const nativeStarting = new Set<string>();
  const nativeExited = new Set<string>();
  const admittedResumes = new Set<string>();
  const awaitingFirstResumeHook = new Set<string>();
  // Ids already told to the store, so only the first message writes.
  const welcomeBackTracked = new Set<string>();
  // skipPermissions: Welcome back reopens the chat with it still on.
  const trackWelcomeBack = (desktopId: string, conversationId: string, provider: WelcomeBackProvider, skipPermissions = false) => {
    if (!welcomeBackStore || welcomeBackTracked.has(desktopId)) return;
    welcomeBackTracked.add(desktopId);
    welcomeBackStore.track(desktopId, conversationId, provider, skipPermissions);
  };
  const untrackWelcomeBack = (desktopId: string) => {
    welcomeBackTracked.delete(desktopId);
    welcomeBackStore?.untrack(desktopId);
  };
  // main.ts's window close (app-signals.ts). The Inbox is not told: its saved questions and snoozes outlast a window,
  // whether or not the chat is offered again at launch.
  setUntrackClosedChat(untrackWelcomeBack);
  const resumeAdmission = createResumeAdmission<SessionInfo>({
    acquire: (id) => leaseWiring!.client.acquire(id),
    release: (id) => leaseWiring!.client.release(id),
    // "Is this conversation open here": the id map, a native session by its own id (before the map is written), or a
    // Claude resume still waiting for its first hook.
    getLive: (id) => {
      for (const [desktopId, claudeId] of sessionIdMap) {
        if (claudeId === id) {
          const info = sessionManager.getSession(desktopId);
          if (info) return info;
        }
      }
      return findLiveSessionForConversation(id, sessionManager.listSessions?.() ?? [],
        (desktopId) => sessionIdMap.get(desktopId) ?? sessionManager.resumedConversationOf?.(desktopId));
    },
  });
  // Transport attaches to this same admission owner: releasing a lease alone never means the data is fresh.
  const handoffAttempts = leaseWiring ? createHandoffAttempts({
    deviceId: leaseWiring.deviceId, admission: resumeAdmission,
    validate: (context, opts: Parameters<SessionManager['createSession']>[0]) =>
      opts.resumeSessionId === context.sessionId && opts.provider === context.provider &&
      typeof opts.name === 'string' && opts.name.length <= 512 && typeof opts.skipPermissions === 'boolean' &&
      (opts.model === undefined || typeof opts.model === 'string') &&
      (opts.binding === undefined || (typeof opts.binding === 'object' && opts.binding !== null)),
    query: (id) => leaseWiring.client.query(id),
    takeover: (id, nonce) => leaseWiring.client.takeover(id, nonce),
    // WHY: only the hub's atomic compare-and-swap may grant separate force consent.
    forceIfHolder: (id, expected) => hubLeaseRequest('force-acquire-if-holder', id, leaseWiring.deviceId, undefined, expected),
    releaseForced: (id) => leaseWiring.client.release(id),
    sync: () => syncSpacesSyncNowAwaited('personal', HANDOFF_SYNC_TIMEOUT_MS),
    confirm: importConfirmedHandoff, pin: pinHandoffDestination, project: resolveHandoffProject,
    savedProject: resolveSavedHandoffProject,
    delay: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    start: (owner, context, cwd, check, opts: Parameters<SessionManager['createSession']>[0]) => {
      check();
      if (opts.resumeSessionId !== context.sessionId || opts.provider !== context.provider)
        throw new Error('Handoff create options do not match the verified transcript.');
      const sender = owner.startsWith('window:') ? webContents.fromId(Number(owner.slice(7))) : null;
      if (owner.startsWith('window:') && !sender) throw new Error('The requesting window closed.');
      return startSession(sender ? { sender } : null, { ...opts, cwd }, check);
    },
    dispose: async (info: SessionInfo) => {
      // destroySession only asks for a PTY kill; wait for the worker's exit proof before giving up the lease.
      // AGY-SILENT-DEFAULT: non-claude => native host teardown; handoff attempts begin() only claude/native, so no other provider reaches this.
      if (info.provider === 'claude') {
        if ((await sessionManager.stopSessionForHandoff(info.id)).status !== 'stopped')
          throw new Error('Canceled writer stop is unproven.');
      } else {
        await nativeHost.destroy(info.id);
        if (!sessionManager.destroySession(info.id)) throw new Error('Attempt writer could not be stopped.');
      }
      sessionIdMap.delete(info.id);
      windowRegistry?.endSession(info.id); // the attempt's writer is gone: nothing left to watch (R5-3)
    },
  }) : null;
  const handoffRoute = createHandoffTransport(handoffAttempts);
  bindHandoffRoute(handoffRoute); // handoff:* are table entries for windows and phones.
  remoteServer?.setHandoffRoute?.(handoffRoute);
  const transferredExit = createTransferredExitGate(resumeAdmission,
    (sessionId) => handoffAttempts?.hasSession(sessionId) ?? false,
    (sessionId) => handoffAttempts?.ended(sessionId));
  const transcriptWatcher = new TranscriptWatcher();
  const pager = createTranscriptPager({ nativeHost: runtime.nativeHost, agy: runtime.agy, transcriptWatcher, sessionManager });
  // WHY: expected exit removes the map, but a /clear remap (including a
  // round-trip) must permanently invalidate a captured writer generation.
  const writerGenerations = new Map<string, number>();
  const handoffExpectedExits = new Set<string>();

  // Holder-side takeover: interrupt, flush the last turn to the space, release the lease, tell the screens, end the
  // session. Here because it needs the reverse id map.
  if (leaseWiring) {
    const pushMoved = (desktopId: string, device?: string) => {
      // Read while the session still exists (destroy comes next): both ids and the cwd, so "Resume on this device" needs
      // no second lookup.
      const claudeSessionId = sessionIdMap.get(desktopId);
      const info = sessionManager.getSession(desktopId);
      const projectPath = info?.cwd;
      const projectSlug = projectPath ? ccProjectSlug(projectPath) : undefined;
      // Without the provider a moved native chat would resume as Claude Code and find no file.
      const provider = info?.provider;
      const payload = { sessionId: desktopId, device, claudeSessionId, projectSlug, projectPath, provider };
      // Every main window, not sendForSession: an unowned session would reach only the primary window, and the chat would
      // seem to vanish from another. Windows not showing it ignore the push.
      sendToAllMainWindows(IPC.SESSION_MOVED, payload);               // every main renderer window
      remoteServer?.broadcast({ type: IPC.SESSION_MOVED, payload }); // remote clients
    };
    const holderTakeover = createHolderTakeover({
      sessionManager, sessionIdMap, leaseClient: leaseWiring.client,
      markExpectedExit: (id) => handoffExpectedExits.add(id),
      clearExpectedExit: (id) => { handoffExpectedExits.delete(id); },
      flushSessionToSpace, pushMoved,
      withAdmissionHandoff: (id, teardown) => resumeAdmission.handoff(id, teardown),
      senderDeviceId: leaseWiring.deviceId,
      pinSnapshot: pinHandoffDestination,
      protectUnsafe: (id) => resumeAdmission.protect(id),
      publishSnapshot: publishStoppedHandoff,
      syncPublished: syncPublishedHandoff,
      captureWriter: (desktopId, conversationId) => {
        const info = sessionManager.getSession(desktopId);
        if (!info || sessionIdMap.get(desktopId) !== conversationId ||
            (info.provider !== 'claude' && info.provider !== 'native')) return null;
        const provider = info.provider;
        // AGY-SILENT-DEFAULT: the refusal above admits claude/native only, so these `=== 'native'` picks cannot see another provider; revisit with slice 2.
        const native = provider === 'native' ? nativeHost.captureHandoffWriter(desktopId) : null;
        const watched = provider === 'claude' ? transcriptWatcher.pageSourceFor(desktopId) : null;
        const source = provider === 'native' ? native?.transcriptPath : watched?.jsonlPath;
        const projectCwd = provider === 'native' ? native?.projectCwd : watched?.cwd;
        if (!source || !projectCwd) return null;
        const generation = writerGenerations.get(desktopId) ?? 0;
        return {
          provider, sessionId: conversationId, transcriptPath: source, projectCwd,
          persisted: () => provider === 'claude' || !!native?.persisted(),
          current: () => {
            if ((writerGenerations.get(desktopId) ?? 0) !== generation) return false;
            const live = sessionManager.getSession(desktopId);
            if (live) return live.provider === provider && sessionIdMap.get(desktopId) === conversationId &&
              (provider === 'native' ? nativeHost.captureHandoffWriter(desktopId)?.transcriptPath === source &&
                nativeHost.captureHandoffWriter(desktopId)?.projectCwd === projectCwd :
                transcriptWatcher.pageSourceFor(desktopId)?.jsonlPath === source &&
                transcriptWatcher.pageSourceFor(desktopId)?.cwd === projectCwd);
            // Only the captured session's ordinary exit may remove its mapping.
            return handoffExpectedExits.has(desktopId) && !sessionIdMap.has(desktopId);
          },
        };
      },
      // Provider of a live desktop id — drives the holder's step-3 branch (native
      // sessions quiesce their HarnessSession; CC sessions get the ESC byte).
      getProvider: (id) => sessionManager.getSession(id)?.provider,
      // A native session has no PTY to send Escape to: abort the turn and wait, so nothing appends after the flush.
      quiesceNative: (id) => nativeHost.quiesce(id),
      // Idempotent + no-op for non-native ids, so the holder flow calls it
      // unconditionally without needing to know the provider.
      destroyNative: (id) => nativeHost.destroy(id),
      endQuiesceNative: (id) => nativeHost.endQuiesce(id),
      // A taken-over chat is no longer open here.
      // Also forgets what it asked: the chat carries on where it went.
      untrackWelcomeBack: (id) => { untrackWelcomeBack(id); getInboxService()?.chatClosed(id, sessionIdMap.get(id) ?? id); },
    });
    // Fire-and-forget from a hub event — the handler never throws (each step is
    // try/caught inside createHolderTakeover), so void is safe.
    leaseWiring.setHolderTakeover((sid, from, transferNonce) => { void holderTakeover(sid, from, transferNonce); });
  }

  // Ticket rewording without Claude Code: the default model, else an open chat's, else the one that names chats.
  // Never a provider the person has not picked for something; `onlyDefault` stops at the first of the three.
  bindDev({
    ownModel: async (prompt, onlyDefault) => {
      const start = (await readDefaults()).startModel;
      // Only a default from the person's own providers carries one; only the app's own chats have a binding.
      const chosen = start && 'providerId' in start ? { providerId: start.providerId, modelId: start.modelId } : null;
      const binding = chosen ?? (onlyDefault ? null
        : sessionManager.listSessions().map((s) => runtime.nativeHost.getBinding(s.id)).reverse().find((b) => !!b)
          ?? runtime.namingSettings.read().model);
      return binding ? runtime.generateOnce(binding, prompt, 30_000) : null;
    },
  });

  // A window reports its sessions' attention state and presence.
  bindApp({
    presence: (door, id, said) => {
      runtime.replyAttention.report(door, id, said);
      if (said.hello) statusFeed.resendSummaries();
    },
    attentionChanged: (payload) => {
      if (!payload?.sessionId) return;
      // The record holds the same relayed value.
      runtime.records.noteReportedAttention(payload.sessionId, payload.state);
      statusFeed.noteAttention(payload.sessionId, payload.state);
      statusFeed.pushSummaries(); // the summary carries the same attention value
    },
  });
  // The computer's own "may be stuck" reading feeds the same cache, so dots are right with no window open.
  onMainAttention = statusFeed.noteAttention;

  // (lastModelSeen — last model id written per CLAUDE session id — lives in session-state.ts.)

  // A running workflow's progress: a live fact, so the computer and a phone draw the same steps.
  transcriptWatcher.on('workflow-progress', (sessionId: string, toolUseId: string, progress: import('../shared/workflow-plan').WorkflowProgress) => {
    liveFacts.workflow(sessionId, toolUseId, progress);
  });
  transcriptWatcher.on('transcript-event', (sourceEvent: TranscriptEvent) => {
    // WHY: certify the operation before the record and screens consume a live
    // CC summary, without mutating the saved transcript line.
    const event = liveFacts.prepareTranscript(sourceEvent);
    spendPrefill(sessionManager.getSession(event.sessionId), event);
    notePageRequest(event); // a page chat's request saves the page first (page-assistant-session.ts)
    noteAutomationProposal(event);
    publish(event.sessionId, IPC.TRANSCRIPT_EVENT, event);
    if (event.type === 'background-task') runningWork.noteEnded(event.sessionId, event.data.backgroundTask?.taskIds ?? [], event.data.backgroundTask?.status);
    liveFacts.noteTranscript(event.sessionId, event); // a refused /model, a card Claude Code has moved past (R5-4a)
    limitResume.noteTranscript(event);
    // Live events only (history is paged), so an old "login expired" line never marks today's login refused.
    noteAuthFailureFromEvent(claudeAccount, event);
    // The store is keyed by CLAUDE id. Skipped until a hook event maps it; the reconciler backfills.
    const claudeId = sessionIdMap.get(event.sessionId);
    if (claudeId) noteTranscriptEvent(claudeId, event, 'claude');
    // A new chat counts for Welcome back from its first message.
    if (claudeId && event.type === 'user-message') trackWelcomeBack(event.sessionId, claudeId, 'claude', sessionManager.getSession(event.sessionId)?.skipPermissions === true);
    // 'turn-complete' only fires once tool use has stopped, so twenty tool calls count as one reply.
    sessionNamer.noteEvent(event);
    // Store the model a Claude turn ran on, so it travels with a synced record that has no local transcript.
    // 'claude-code' is deliberately not a native provider type: the resume prefill must never match it.
    if (claudeId && event.type === 'assistant-text') {
      const model = conversationModelOf(event.data); // null for a helper agent's message or a placeholder
      // Written only when it changes (each write syncs). Never a `<synthetic>` notice's or a helper's model: this value
      // overrides the Resume list on every device.
      if (model && lastModelSeen.get(claudeId) !== model) {
        lastModelSeen.set(claudeId, model);
        noteModelUsed(claudeId, { modelId: model, providerType: 'claude-code', providerLabel: 'Claude Code' });
      }
    }
  });

  // The runtime is built once and shared with the phone door.
  const {
    secretsStore, engineManager,
    providerRegistry, openRouterSignIn, claudeAccount,
    nativeHost, modelManager,
    sessionNamer, applyAutomaticTitle, publishNamingMode, resolvePortableModel,
    stampProviderTypes,
  } = runtime;
  runtime.onTitleApplied((desktopId, title) => {
    sendForSession(desktopId, IPC.SESSION_RENAMED, [desktopId, title]);
    broadcastRename(desktopId, title);
  });

  const localModels = wireLocalModelPushes({ engineManager, modelManager, nativeHost, remoteServer, send, publish });

  nativeHost.on('cut-off', (sessionId: string, midChange: boolean) => getInboxService()?.cutOff(sessionId, midChange));

  // Native transcript events ride the SAME channel as CC's — the reducer
  // consumes an identical event shape regardless of runtime.
  nativeHost.on('transcript-event', (event: TranscriptEvent) => {
    spendPrefill(sessionManager.getSession(event.sessionId), event);
    publish(event.sessionId, IPC.TRANSCRIPT_EVENT, event);
    limitResume.noteTranscript(event);
    notePageRequest(event); // a page chat's request saves the page first (page-assistant-session.ts)
    noteAutomationProposal(event);
    // The turn resets on every screen; the divider itself comes only from the record's own `clear` line.
    if (event.type === 'context-clear') { liveFacts.nativeCleared(event.sessionId, event.uuid, event.timestamp); mediaSupport.asks.clearChat(event.sessionId, 'transcript'); }
    // This line is what puts native conversations in the store. A native id IS the store's record id.
    noteTranscriptEvent(event.sessionId, event, 'native');
    if (event.type === 'user-message') trackWelcomeBack(event.sessionId, event.sessionId, 'native');
    // Feed the SAME event stream into the namer. Pure/injected logic — see
    // session-namer.ts — never throws synchronously.
    sessionNamer.noteEvent(event);
    if (event.type === 'turn-complete') {
      // The model can change mid-session, so refresh it each turn.
      void resolvePortableModel(event.sessionId)
        .then((ref) => { if (ref) noteModelUsed(event.sessionId, ref); })
        .catch(() => { /* best-effort — never block the transcript-event listener */ });
    }
  });

  // Native permission asks use the same channel as Claude Code's; their 'native-' ids route the answer. A screen that
  // opens later learns of waiting asks from session-open.ts.
  nativeHost.on('hook-event', (event: HookEvent) => {
    publish(event.sessionId, IPC.HOOK_EVENT, event);
  });

  // Antigravity output leaves through the same channels as native's. Its app tools come from the same set-up Claude
  // Code chats use.
  runtime.agy.bindAppTools(async (sessionId, cwd) => {
    let nodePath = 'node';
    try { nodePath = await (require('which') as (cmd: string) => Promise<string>)('node'); } catch { /* benign: bare 'node' is found through PATH */ }
    // WHY checked right before the set-up, with no await between: attaching starts this chat's comment queue, and only the chat's own
    // exit stops it. A chat closed while we looked for Node has already exited, so its queue would run until the app quits.
    if (!sessionManager.getSession(sessionId)) return null;
    const tools = sessionManager.attachAppTools(sessionId, cwd, nodePath);
    return { ...tools, ...withOwnBrowserToken(tools.servers, sessionId) };
  });
  void runtime.agy.sweepToolFiles();
  runtime.agy.bindPublishers({
    transcript: (sessionId, event) => {
      spendPrefill(sessionManager.getSession(sessionId), event);
      notePageRequest(event); // a page chat's request saves the page first (page-assistant-session.ts)
      noteAutomationProposal(event);
      publish(sessionId, IPC.TRANSCRIPT_EVENT, event);
      // WHY the conversation record is fed from this one line, like native's: it is what makes the chat a Conversation Store row (Resume list,
      // search metadata, sync). The desktop id IS the record id (identity-mapped, like native), so no id lookup is needed.
      noteTranscriptEvent(sessionId, event, 'antigravity');
      // Named from its opening words, as other chats are; a title Antigravity sends still replaces them. Only the
      // message is fed: scheduled reviews would ask a model on Antigravity's behalf.
      if (event.type === 'user-message') sessionNamer.noteEvent(event);
      void runtime.usage?.noteSpent(event, { modelId: 'Antigravity', providerType: 'antigravity' });
      // Welcome back: a chat with a message in it comes back after "Resume on Next Launch". Its own id is the conversation id (identity-mapped).
      if (event.type === 'user-message') trackWelcomeBack(sessionId, sessionId, 'antigravity');
      // The "Conversation cleared" line comes from the computer's record on every screen, exactly as for the built-in assistant above.
      if (event.type === 'context-clear') liveFacts.nativeCleared(sessionId, event.uuid, event.timestamp);
    },
    compaction: (sessionId, phase) => liveFacts.noteNativeCompaction({ sessionId, ...phase, ownerEnds: true }),
    hook: (event) => publish(event.sessionId, IPC.HOOK_EVENT, event),
    side: (sessionId, update) => {
      // Saved under the CHAT's id, never agy's own: any other id makes a second, empty conversation that also syncs.
      if (update.kind === 'title') {
        if (update.title.trim()) {
          sessionNamer.invalidate(sessionId); // an opening-words name still being written must not beat Antigravity's own
          void runtime.applyAutomaticTitle(sessionId, sessionId, 'antigravity', update.title.trim())
            .catch((e) => log('WARN', 'IPC', 'antigravity title could not be applied', { sessionId, error: failureKind(e) }));
        }
        return;
      }
      const pushed: AgySideUpdateEvent = { sessionId, update };
      publish(sessionId, IPC.AGY_SIDE_UPDATE, pushed);
    },
    usage: () => statusFeed.push(), // newer limits show at once, not on the next 10 s tick
    // "What the assistant was given": the same push the other engines use, so the session record keeps it for phones and windows opened later.
    context: (sessionId, context) => publish(sessionId, IPC.NATIVE_SESSION_CONTEXT, { sessionId, context }),
  });

  nativeHost.on('specialists-event', (event: SpecialistsEvent) => {
    publish(event.sessionId, IPC.SPECIALISTS_EVENT, event);
  });

  nativeHost.on('session-context', (event: { sessionId: string; context: unknown }) => {
    publish(event.sessionId, IPC.NATIVE_SESSION_CONTEXT, event);
  });

  // G-1: one background command's run record changed. Same shape as specialists:event — push-only; there is no request
  // handler, and a screen that opens later gets the latest run per command from the host (session-open.ts).
  nativeHost.on('shell-event', (event: ShellEvent) => {
    publish(event.sessionId, IPC.NATIVE_SHELL_EVENT, event);
  });



  // Pushed, so every screen draws the same queue (and can cancel it) and gates the same unsent draft while starting.
  // Permission mode is pushed too: a screen that read early would otherwise keep a stale chip.
  nativeHost.on('queue-changed', (e: { sessionId: string; queue: { queueId: string; content: string; timestamp: number; attachments?: string[] }[] }) => {
    publish(e.sessionId, IPC.SESSION_LIVE, { sessionId: e.sessionId, kind: 'queue', queue: e.queue });
  });
  // Startup readiness is a retained host fact, so every window/phone gates the same unsent draft.
  nativeHost.on('startup-state', (e: { sessionId: string; state: import('../shared/native-startup').NativeStartupState }) => {
    publish(e.sessionId, IPC.SESSION_LIVE, { sessionId: e.sessionId, kind: 'native-startup', state: e.state });
  });
  // A native compaction began or ended without a summary (stopped or failed): the spinner on every screen.
  nativeHost.on('compaction', liveFacts.noteNativeCompaction);
  nativeHost.on('permission-mode', (e: { sessionId: string; mode: NativePermissionMode }) => {
    publish(e.sessionId, IPC.NATIVE_PERMISSION_MODE, e);
  });
  // Update SessionInfo and tell phones about a new name.
  function broadcastRename(desktopId: string, name: string) {
    const session = sessionManager.getSession(desktopId);
    if (session) session.name = name;
    getInboxService()?.schedule();
    remoteServer?.broadcast({ type: 'session:renamed', payload: { sessionId: desktopId, name } });
    remoteServer?.setLastTopic(desktopId, name);
    // The buddy and other session lists read names from the window directory, which 'changed' rebuilds and pushes.
    windowRegistry?.emit('changed');
  }

  const topics = createClaudeTopicWatch({ topicDir, topicWatchers, lastTopics, applyAutomaticTitle });
  // The topic and transcript watchers of one chat end together: a /clear remap or an exit.
  function teardownSessionWatchers(desktopId: string): void {
    topics.stop(desktopId);
    transcriptWatcher.stopWatching(desktopId);
  }

  // Listen for hook events to extract the desktop→claude session ID mapping
  // Is another live chat writing this conversation? Then it stays open whatever this one does.
  const writtenElsewhere = (desktopId: string, conversationId: string): boolean =>
    [...sessionIdMap.entries()].some(([did, cid]) => did !== desktopId && cid === conversationId && !!sessionManager.getSession(did));

  if (hookRelay) {
    hookRelay.on('hook-event', (event: { sessionId: string; payload: Record<string, unknown> }) => {
      runningWork.noteHook(event.sessionId, event.payload ?? {});
      const desktopId = event.sessionId; // _desktop_session_id (set by parseHookPayload)
      const claudeId = event.payload?.session_id as string;
      if (!desktopId || !claudeId) return;
      // Hooks outlive a close (the exit is announced before Claude is dead); mapping one would rebuild the closed chat's watchers.
      if (!sessionManager.getSession(desktopId)) return;

      // Claude Code rotates its session id on /clear, so follow it, but ONLY from SessionStart (tool hooks carry child
      // ids). A `startup` on a mapped session is a foreign Claude that inherited our env var (session-id-mapping.ts).
      const current = sessionIdMap.get(desktopId);
      const hookEventName = event.payload?.hook_event_name as string | undefined;
      const source = event.payload?.source as string | undefined;
      // A resumed CC identity is registered before spawn. Its matching first
      // SessionStart still must install transcript watchers, but not reacquire.
      const firstAdmittedStart = awaitingFirstResumeHook.has(desktopId) && current === claudeId
        && hookEventName === 'SessionStart';
      if (!firstAdmittedStart && resolveMappingAction(current, claudeId, hookEventName, source) !== 'adopt') {
        // Only a refused remap is logged: it is the one trace of a chat view nearly repointed at another conversation.
        if (current && current !== claudeId && hookEventName === 'SessionStart') {
          log('WARN', 'SessionMap', 'refused session-id remap', {
            desktopId, from: current, to: claudeId, source,
          });
        }
        return;
      }
      if (current && current !== claudeId) {
        log('INFO', 'SessionMap', 'remapping session id', {
          desktopId, from: current, to: claudeId, hookEventName, source,
        });
        // Claude Code's own `source: "clear"` says this rotation is a /clear, so every screen draws "Conversation cleared".
        liveFacts.noteSessionStart(desktopId, source, claudeId);
        void claudeQueues?.identityChanged(desktopId,source ?? 'unknown',claudeId).catch(error => log('WARN','ClaudeQueue','Identity transition paused',{error:String(error)}));
      }

      // Close the old watchers before starting new ones, or they leak and keep renaming from the old topic.
      // This assumes the new transcript starts empty (/clear) or is meant to be replayed (/resume); another source of
      // rotation onto a non-empty file would append into a filled chat.
      awaitingFirstResumeHook.delete(desktopId);
      if (current && current !== claudeId) {
        runtime.records.startNewTranscript(desktopId); // /clear or an in-session /resume: the pre-rotation messages are no longer what a screen shows
        mediaSupport.asks.clearChat(desktopId, 'transcript'); // no media card outlives its conversation
        admittedResumes.delete(desktopId);
        teardownSessionWatchers(desktopId);
        // /clear fires no session-exit, so release the old id's lease here or its renew timer runs until quit.
        if (leaseWiring) resumeAdmission.end(current);
      }

      writerGenerations.set(desktopId, (writerGenerations.get(desktopId) ?? 0) + 1);
      sessionIdMap.set(desktopId, claudeId);
      // Nor is the old conversation open any more (unless another chat writes it): other devices' copies may land again.
      if (current && current !== claudeId && !writtenElsewhere(desktopId, current)) noteSessionEnded(current);
      // A page's chat (pages-finish step 3) learns which saved conversation it is, so the page can reopen it.
      void getPagesService()?.assistantChats.conversationKnown(desktopId, claudeId).catch(() => {}); // benign: only the page's chat list misses this update; the chat itself is unaffected
      welcomeBackStore?.remap(desktopId, claudeId);
      topics.start(desktopId, claudeId);
      // Media chat key: the first conversation id is the chat's key, and a /clear writes an alias so spending follows
      // the chat (an empty new transcript counts as a clear when `source` is missing).
      {
        const tp = typeof event.payload?.transcript_path === 'string' ? event.payload.transcript_path : undefined;
        // The stat runs inside the per-session queue, so a slow one cannot reorder two SessionStarts.
        void mediaSupport.chatKeys.onSessionStart(desktopId, claudeId, source, async () => {
          if (!tp) return true;
          try { return (await fs.promises.stat(tp)).size === 0; } catch { return true; }
        }).then(() => mediaSupport.republishJobs(desktopId)).catch((e) => log('WARN', 'Media', 'chat key at SessionStart failed', { error: String(e) }));
      }

      // Start watching the transcript file for this session
      const sessionInfo = sessionManager.getSession(desktopId);
      if (sessionInfo) {
        // Prefer the payload's cwd (the exact string Claude Code slugged; ours can differ through a symlink), and its
        // transcript_path, both only if really strings.
        const payloadCwd = typeof event.payload?.cwd === 'string' ? event.payload.cwd : undefined;
        const ccCwd = payloadCwd || sessionInfo.cwd;
        const ccTranscriptPath = typeof event.payload?.transcript_path === 'string' ? event.payload.transcript_path : undefined;
        transcriptWatcher.startWatching(desktopId, claudeId, ccCwd, ccTranscriptPath);
        // Remember the watcher's own path for scroll-back after exit: a path built from our cwd can miss through a symlink.
        const watched = transcriptWatcher.pageSourceFor(desktopId);
        if (watched) pager.remember(desktopId, watched);
        // Tell the Conversation Store this session's cwd, so activity upserts carry projectName/originalPath.
        noteSessionStarted(claudeId, ccCwd, 'claude');
        // Resumes acquired before spawn. New ids acquire here; a denial stops the writer, offline is allowed.
        if (leaseWiring && !admittedResumes.has(desktopId) && leasesEnabled()) {
          void leaseWiring.client.acquire(claudeId)
            .then((res) => {
              if (res && res.ok === false) {
                log('WARN', 'Lease', 'stopping session denied its lease', { claudeId, holder: res.holder });
                if (sessionIdMap.get(desktopId) === claudeId && sessionManager.getSession(desktopId)) {
                  sessionManager.destroySession(desktopId);
                }
              }
            })
            .catch(() => { /* never-block */ });
        }
      }
    });
  }

  // WHY: a PTY exit frame, not the early session-exit from destroySession,
  // is the proof needed to release a transferred Claude writer's pin.
  sessionManager.on('session-stopped', transferredExit.onStopped);
  // Stop watching when a session is destroyed
  // The provider arrives with the event: the chat is already removed, so it cannot be looked up here.
  sessionManager.on('session-exit', (sessionId: string, _exitCode: number, provider?: string) => {
    // A page's chat ended: the page reopens it by resuming its saved conversation next time.
    void getPagesService()?.assistantChats.ended(sessionId).catch(() => {}); // benign: only the page's chat list misses this update; the chat itself is unaffected
    if (nativeStarting.has(sessionId)) nativeExited.add(sessionId);
    teardownSessionWatchers(sessionId);
    // Exit can happen without SESSION_DESTROY, so tear down here too; a failed native stop keeps the lease.
    void runtime.agy.destroy(sessionId).catch((e) => log('ERROR', 'IPC', 'antigravity teardown on session-exit failed', { sessionId, error: failureKind(e) }));
    const stop = nativeHost.destroy(sessionId);
    void stop.then(() => { if (provider === 'native') handoffAttempts?.ended(sessionId); },
      (e) => log('ERROR', 'IPC', 'native teardown on session-exit failed', { sessionId, error: String(e) }));
    sessionNamer.forget(sessionId);
    // Clean up context + session stats cache files
    const claudeId = sessionIdMap.get(sessionId);
    if (claudeId) {
      fs.unlink(path.join(os.homedir(), '.claude', `.context-${claudeId}`), () => {});
      fs.unlink(path.join(os.homedir(), '.claude', `.session-stats-${claudeId}.json`), () => {});
      // Releases the store's materialize guard so a waiting peer version applies now.
      noteSessionEnded(claudeId);
      // A session that just ended has new turns to index. Debounced, and it runs
      // after noteSessionEnded's own quiescence-gated materialize.
      requestChatsearchRefresh();
      // Release the lease, unless another live session writes this conversation or a handoff owns the release.
      if (!writtenElsewhere(sessionId, claudeId) && !resumeAdmission.isHandingOff(claudeId)) {
        // WHY: all destroy callers share this event. Its early emission by
        // SessionManager must not release a transferred writer's hub lease.
        if (!transferredExit.onExit(sessionId, claudeId, stop) && leaseWiring)
          resumeAdmission.markExit(claudeId, stop);
      }
      lastModelSeen.delete(claudeId);
    }
    if (claudeId || !endedChats.has(sessionId)) endedChats.set(sessionId, claudeId ?? null);
    sessionIdMap.delete(sessionId);
    admittedResumes.delete(sessionId);
    awaitingFirstResumeHook.delete(sessionId);
    localModels.forget(sessionId);
    // The window attention summary only forgets what a window reports, so forget here too.
    forgetSessionAttention(sessionId);
    statusFeed.forget(sessionId);
  });

  // A store write for an unknown id seeds a record, mislabelled and synced for good. So write only when the id is
  // mapped, or names no live session (a saved conversation id).
  const canWriteStoreRecord = (sessionId: string): boolean => {
    return sessionIdMap.has(sessionId) || !sessionManager.getSession(sessionId);
  };


  // session:menu-lock / :set-flag / :set-tag are table entries (main/ipc/session.ts).

  const naming = createSessionNamingOps({
    runtime, storeIdOf, topicDir,
    isShell: (id) => sessionManager.getSession(id)?.provider === 'shell',
    onRenamed: (desktopId, name) => {
      sendForSession(desktopId, IPC.SESSION_RENAMED, [desktopId, name]);
      broadcastRename(desktopId, name);
    },
  });
  publishNamingMode();

  // session:set-note / :get-meta / :reopen-list / :forget-reopen are table entries (main/ipc/session.ts).

  // The channels are table entries; their dependencies and the GitHub sign-in flow are built here.
  bindSyncSpacesDeps({ sessionManager, leaseWiring });

  // One orchestrator holds the single sign-in; its done push goes to windows and phones. The token is never in it.
  const githubConnect = createGithubConnect((payload) => {
    send(IPC.GITHUB_CONNECT_DONE, payload);
    remoteServer?.broadcast({ type: IPC.GITHUB_CONNECT_DONE, payload });
  });
  // Register as the process-wide singleton so remote clients drive the SAME flow.
  setGithubConnect(githubConnect);
  // The request/response side (status, connect-start/cancel, install-gh, disconnect) is main/ipc/github.ts.

  bindPermissionHooks(hookRelay);


  // Only the change pushes, the watchers and the pages service are built here.

  // Changes made at the computer go to every window, never to a phone.
  const sendToWindows = (channel: string, payload: unknown) =>
    webContents.getAllWebContents().forEach((wc) => wc.send(channel, payload));

  // Folder watchers are counted per window (project-watcher.ts). Events use the CHANGED push with by:'external'.
  initProjectWatchers((evt, subscriberIds) => {
    // Created/deleted files must show up in the next file-list fetch.
    if (evt.kind !== 'edit') invalidateDiscoveryCache(evt.projectRoot);
    // Only windows watching this folder. A phone's id resolves to nothing here; the broadcast below serves it.
    // Guarded because a throw would also skip that broadcast.
    const byId = typeof webContents.fromId === 'function' ? webContents.fromId.bind(webContents) : () => undefined;
    for (const id of subscriberIds) {
      try {
        const wc = byId(id);
        if (wc && !wc.isDestroyed()) wc.send(IPC.ARTIFACTS_CHANGED, evt);
      } catch { /* benign: a window closing mid-send must not cost the others their event */ }
    }
    // A phone is not a webContents: without this its file list never updates while the assistant works.
    remoteServer?.broadcast({ type: IPC.ARTIFACTS_CHANGED, payload: evt });
    // A change under a known project's Pages/ is a pages change too (F8).
    getPagesService()?.onProjectChange(evt);
  });

  // YouCoded Pages: one store over every Pages/ folder, one debounced push to windows and phones.
  // ── Automations (pages-finish step 4): main/automations/start-automations.ts ──
  const automationsService = startAutomations({
    createSession: (o) => nativeHost.createAutomationSession(o),
    nativeBinding: (id) => nativeHost.getBinding(id) ?? undefined,
    showProposal: (draft) => {
      webContents.getAllWebContents().forEach((wc) => wc.send(IPC.AUTOMATIONS_PROPOSED, draft));
      remoteServer?.broadcast({ type: IPC.AUTOMATIONS_PROPOSED, payload: draft });
    },
    broadcast: (jobs) => {
      webContents.getAllWebContents().forEach((wc) => wc.send(IPC.AUTOMATIONS_CHANGED, jobs));
      remoteServer?.broadcast({ type: IPC.AUTOMATIONS_CHANGED, payload: jobs });
    },
  });

  const pagesService = initPagesService({
    personalRoot: () => getManagedRoots()?.personalRoot ?? null,
    listProjects: async () => (await listProjects(CLAUDE_DIR)).map((p) => ({ name: path.basename(p.path), path: p.path })),
    // The BUILT app's identity, like main.ts: a dev instance shares it and the
    // live app's pins (PITFALLS → Shared state); null → local, unsynced pins.
    deviceId: () => getMachineIdentity(app.getPath('userData'))?.id ?? null,
    localFallbackDir: () => app.getPath('userData'),
    noteOwnWrite,
    automationsForDeletedPage: (pageId, del) => automationsService.pageDeleted(pageId, del),
    automationsListed: true,
    inboxListed: true,
    // An unpackaged Electron is a dev copy; the Android backend is unpackaged too but shares nothing.
    inboxPinUnsaved: !app.isPackaged && !!process.versions.electron,
    // Approvals and key POINTERS live beside the model-provider keys in userData, never a sync space (a key is machine-bound ciphertext).
    // officeListed: the built-in Office page is listed and pinnable only where the add-on is installed (pages-store.ts).
    // A page's files (pages-finish step 2): this computer's Open / Save / Choose folder windows and its bin.
    fileDialogs: pageFileDialogs,
    connections: new PageConnectionsStore(app.getPath('userData'), secretsStore), officeListed: async () => (await import('./office/office-root')).officeAvailable(),
    // A new reader each call: the store caches, and would keep the token from before a sign-in or sign-out.
    youcodedToken: () => createAuthStore(app.getPath('userData')).getToken(),
    githubToken: async () => (await getGithubClient()?.getToken())?.token ?? null,
    broadcast: (pages) => {
      webContents.getAllWebContents().forEach((wc) => wc.send(IPC.PAGES_CHANGED, pages));
      remoteServer?.broadcast({ type: IPC.PAGES_CHANGED, payload: pages });
    },
  });
  // ── Pages sharing (task 16): share, add and update pages. The pageshare:* channels are table entries
  // (main/ipc/page-sharing.ts); this only builds the service they call, with the real GitHub, folders and windows,
  // and wires its one push (a newer version of a page you added exists) to every window and every phone.
  // WHY one catalog object: the listing lookup (Add from the marketplace, update checks), the install count and the listing page all
  // read the same hour-long saved copy, in the same folder the skills catalog is saved in.
  const pageCatalog = new PageCatalog({ fetchFn: (...a) => fetch(...a), cacheDir: path.join(os.homedir(), '.claude', 'youcoded-marketplace-cache') });
  initPageSharingService({
    catalog: pageCatalog,
    lookupListing: async (id) => {
      const r = await pageCatalog.lookup(id);
      return r ? { id: r.id, contentId: r.contentId, sourceCommit: r.sourceCommit, owner: r.owner, fileHashes: r.fileHashes } : null;
    },
    listingInstalls: (id) => pageCatalog.installs(id),
    pages: { pageDir: (id) => pagesService.store.pageDir(id), listIds: async () => (await pagesService.store.list()).map((p) => p.id), versions: pagesService.versions },
    userDataDir: () => app.getPath('userData'),
    personalPagesDir: () => { const r = getManagedRoots()?.personalRoot; return r ? path.join(r, 'Pages') : null; },
    // WHY a lookup by name: a request names a project, never a path, so a crafted call cannot aim a write.
    projectPagesDir: async (name) => { const p = (await listProjects(CLAUDE_DIR)).find((x) => path.basename(x.path) === name); return p ? path.join(p.path, 'Pages') : null; },
    github: () => getGithubClient(),
    fetchFn: (...a) => fetch(...a),
    appVersion: app.getVersion(),
    sharer: () => ({ homeDir: os.homedir(), osUser: os.userInfo().username }),
    // The same Open and Save windows a page's own files use (page-file-dialogs.ts).
    dialogs: { showOpen: (sender, o) => pageFileDialogs.showOpen!(sender, o), showSave: (sender, o) => pageFileDialogs.showSave!(sender, o) },
    saveAutomationDraft: async (draft) => { await automationsService.save(draft); },
    // The same choice New automation makes on screen; the last-used model lives only in the window, so it is not known here.
    automationModel: async () => {
      try {
        const [d, status, providers] = await Promise.all([readDefaults(), claudeAccount.status(), providerRegistry.list()]);
        return pickAutomationModel({
          startModel: d.startModel, claudeAlias: d.model, claudeUsable: !claudeUnavailableReason(status),
          providers, catalog: await runtime.modelCatalog.get(providers), last: null,
        });
      } catch (e) {
        reportFailure({ where: 'pages', what: 'choose a model for a suggested automation', cause: e });
        return DEFAULT_AUTOMATION_MODEL;
      }
    },
    // WHY by manifest identity, and null when two plugins claim it (code review, finding 7): the folder name alone can match two plugins.
    pluginDirOf: (pluginId) => pickPluginDir(listInstalledPluginDirs(), pluginId),
    broadcastUpdates: (list) => {
      webContents.getAllWebContents().forEach((wc) => wc.send(IPC.PAGESHARE_UPDATE_CHANGED, list));
      remoteServer?.broadcast({ type: IPC.PAGESHARE_UPDATE_CHANGED, payload: list });
    },
  }).start().catch(() => {}); // benign: leftover staging stays until the next start; sharing itself still works
  wireDocCommentsPush({
    getAllWebContents: () => webContents.getAllWebContents(),
    remoteBroadcast: (msg) => remoteServer?.broadcast(msg),
  });

  initGitWatchers((evt) => broadcastGitChanged((channel, payload) => {
    sendToWindows(channel, payload);
    remoteServer?.broadcast({ type: channel, payload });
  }, evt.repoRoot));

  // `cleanup` returns the engine-stop promise so quit can await it, or the engine is orphaned holding its port.
  // `hasUsableProvider` keeps an install with a working provider and no Claude login from being locked at sign-in.
  // main.ts also asks ChatGPT sign-in directly, for when its kill switch removes the row.
  const hasUsableProvider = async (): Promise<boolean> => {
    try { return (await providerRegistry.list()).some((p) => p.ready); }
    catch { return false; }
  };
  const cleanup = function cleanup(): Promise<void> {
    limitResume.stop(); // first: chats closing on quit must not erase a saved wait
    const inboxSaved = inbox.stop(); // likewise before any chat closes, or saved questions are erased
    stopClaudeControlReceipts();
    stopThemeWatcher();
    statusFeed.stop();
    transcriptWatcher.stopAll();
    // Returns the engine-stop promise so quit can await it.
    return (async () => { await inboxSaved; await claudeQueues?.close(); await stopMediaRelay(); await runtime.cleanup(); })();
  };
  // What first-run needs for a key, a model app or a download. `installed` is the registry's own answer.
  const firstRunDeps: FirstRunNativeDeps = {
    providers: providerRegistry,
    engine: { installed: () => engineManager.registryHook().installed(), install: () => engineManager.install() },
    models: modelManager,
  };
  // The wizard's manager arrives later from main.ts (bindFirstRunManager).
  bindFirstRunNative({ nativeDeps: firstRunDeps, openRouterSignIn, providerRegistry, claudeAccount, engineManager, modelManager });
  // These bodies need this function's ownership and teardown state.
  bindSessionOps({
    sessionManager, sessionIdMap, nativeHost, stampProviderTypes, windowRegistry, welcomeBackStore,
    createSession: (sender, opts) => createSession(sender ? { sender } : null, opts),
    queueAction: claudeQueues ? (id,action) => claudeQueues!.action(id,action) : undefined,
    destroySession, signalTerminalReady, ackTerminalOutput, requestTerminalRepaint, transcriptPage: pager.page, canWriteStoreRecord, storeIdOf, publish, liveFacts, screens, limitResume, handStatusTo: statusFeed.handTo,
    naming,
  });
  // The Inbox: one list of what is waiting, for every screen (main/inbox/).
  const inbox = wireInbox({
    userData: app.getPath('userData'), records: runtime.records, sessions: sessionManager, claudeIds: sessionIdMap, screens,
    claudeQueue: claudeQueues ? (id, action) => claudeQueues!.action(id, action) : undefined,
    nativeHost, agy: runtime.agy,
    limit: limitResume,
    createSession: (opts) => createSession(null, opts),
    push: (snapshot) => {
      remoteServer?.broadcast({ type: IPC.INBOX_CHANGED, payload: snapshot });
      broadcastToAllWindows(IPC.INBOX_CHANGED, snapshot);
    },
  });
  // Last, so a table entry can never shadow a hand-written handler (Electron throws on a second one at startup).
  registerDesktopChannels(ipcMain, () => runtime, (channel, payload) => {
    // Every screen: the phones, then this computer's own windows (the same pair tagsChanged fires).
    remoteServer?.broadcast({ type: channel, payload });
    broadcastToAllWindows(channel, payload);
  }, () => ({
    sessionManager, sendToWindows,
    sendToPhones: (message) => remoteServer?.broadcast(message),
    sessionRoots: () => sessionManager.listSessions().filter((s) => s.status !== 'destroyed').map((s) => s.cwd),
  }));
  return {
    cleanup, hasUsableProvider, firstRunDeps, openRouterSignIn, handoffAttempts, publish,
    outboxBroadcast: { sessionMeta: broadcastSessionMeta, tagsChanged: broadcastTagsChanged } satisfies OutboxBroadcast,
  };
}
