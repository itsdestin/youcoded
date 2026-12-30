import { setBrowserAskListener } from './ipc/browser';
import { testCopyFolderRefusal } from './test-copy';
import { createTrustDeclined } from './trust-declined';
import { createSessionOpens, fileOpenStore } from './session-opens';
import { TRUST_PROMPT_TITLE } from '../shared/ink-select-parser';
import { setTravelledCopy } from './harness/image-support';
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
import { findResumeBoundary, chooseTranscriptPath } from './transcript-page-source';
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
import { bindMeshHost, meshHost, bindMeshWatcher, notifyPublish as notifyMeshPublish, notifyAfterExit as notifyMeshAfterExit, notifyTranscriptStart as notifyMeshTranscriptStart, shouldReportTranscriptStart } from './mesh/watch/app-bridge';
import { RemoteChats, bindRemoteChats, remoteChats as boundRemoteChats, PHONE_VIEW, phoneMessages } from './mesh-remote-chats';
import { makeMeshHostApp } from './mesh-host-app';
import { activeMeshUi, meshBootNoted, meshLoaded, meshStillLoading, meshSettled, ownConversation, settleSessionFolder, restoreViewWhenLoaded } from './mesh/active';
import { noteReopening, reopenOpenChats } from './reopen-open-chats';
import { createReadState } from './read-state-wiring';
import { chatKeysFor } from './ipc/session';
import { prepareTalkOnlySettings } from './talk-only-settings';
import { makeMoveHost, signInForTakeover, type NewChatOwn } from './mesh-move-host';
import { listPickerFolders } from './folders-service';
import { FirstStarts } from './first-start';
import { adoptChatModes, deviceModes, launchModesOf, launchable, rememberChatMode, setChatModes, chatModesOf } from './chat-modes';
import { SessionModeTrust } from './persisted-mode';
import { prepareFastSettings } from './launch-fast-settings';
import { mayLookAt } from './peer-folder';
import { lastChatMode, resolveResumeMode, sharesWithDevices, carriesMode } from './carried-start';
import { previewResumeSkip, resumeModeSources } from './resume-mode-sources';
import { isClaudeMode, isNativeMode } from './mesh/carried-mode';
import { claudeModels, claudeOwnNames, nativeModels, antigravityModels } from './host-models';
import { readSettingsLayers } from './claude-settings';
import { bindMoveHost, WOULD_NOT_END } from './mesh/move-bridge';
import { bindSkillsDeps } from './ipc/skills';
import { bindSyncSpacesDeps } from './ipc/sync-spaces';
import { createPeerTitleCache, loadPeerTitles } from './peer-sessions';
import { AgyCreateError, shouldTearDownAfterFailedStart } from './agy/manager';
import { formatAgyError } from '../shared/agy-errors';
import { bindSessionOps } from './ipc/session';
import { wireLimitResume } from './limit-resume-wiring';
import { subscribeClaudeControlReceipts } from './claude-control-receipts';
import { wireClaudeQueues } from './claude-queue-wiring';
import { onClosedChatInput, onUpdateNeeded } from './ipc/watched';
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
import { listPastSessions, readSessionTranscriptMeta } from './session-browser';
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
import { randomUUID } from 'crypto';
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
import { startNote } from './mesh/files/missing-words';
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
import { createTransferredExitGate } from './conversations/handoff-exit';
import { hubLeaseRequest, syncSpacesSyncNowAwaited } from './sync-spaces/service';
import type { RequesterTakeoverType } from './conversations/takeover';
import { createTerminalOutputRouter } from './terminal-output-router';
import { failureKind } from './agy/helpers';
import { meshKindOf, byKind } from '../shared/mesh-chat-kind';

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
  // Sessions the Mesh ended because their chat moved to another device (session id -> chat id). Their tab stays on screen:
  // it is told it was replaced (session:replaced), never that it was destroyed.
  const movedAway = new Map<string, string>();
  const toldMoved = new Set<string>();
  if (remoteServer) remoteServer.handOverOf = (id) => movedAway.get(id);
  /** The name the chat goes by, when it is not the session's own id. */
  const chatNameOf = (sessionId: string): string | undefined => { const chat = opens.nameOf(sessionId); return chat && chat !== sessionId ? chat : undefined; };
  if (remoteServer) remoteServer.chatNameOf = (id) => chatNameOf(id);
  // A visitor's terminal size goes back only while there is a window here to take it (a hidden one counts).
  if (remoteServer) remoteServer.hasOwnWindow = () => BrowserWindow.getAllWindows().some((w) => !w.isDestroyed() && windowRegistry?.getKind(w.webContents.id) !== 'buddy');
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
    // The Mesh's leg: devices watching a chat this device hosts (mesh/watch). A no-op loop unless the mesh service listens (test mode only today).
    toMesh: (sessionId, seq, push) => notifyMeshPublish(sessionId, seq, push),
  });
  /** Sessions ended because another device took their chat over. */
  const takenOver = new Set<string>();
  const announceEnded = (sessionId: string, exitCode: number, ...resume: unknown[]): void => {
    const chatId = movedAway.get(sessionId);
    if (chatId === undefined) {
      // Devices watching the chat hear of the end by the same rule as these screens. Not for a quit or a closed window (the chat was not closed: it comes back) or a take-over (the tab stays).
      if (!sessionManager.isShuttingDown() && !sessionManager.keptOpen?.has(sessionId) && !takenOver.has(sessionId)) notifyMeshAfterExit(sessionId, { type: IPC.SESSION_DESTROYED, payload: { sessionId, exitCode } });
      // WHY the chat's name too: words still in the tab's box are the chat's, and come back when it is opened again, whoever closed it.
      const chat = chatNameOf(sessionId);
      return void sendForSession(sessionId, IPC.SESSION_DESTROYED, chat ? [sessionId, exitCode, resume[0], chat] : [sessionId, exitCode, ...resume]);
    }
    if (toldMoved.has(sessionId)) return;
    toldMoved.add(sessionId);
    publish(sessionId, IPC.SESSION_REPLACED, { oldId: sessionId, newId: '', chatId }, { windowArgs: [sessionId, '', chatId], everyPhone: true });
  };

  // The computer's one reading of a Claude Code session's live facts (permission mode, /model, /compact, clear).
  const trustDeclined = createTrustDeclined();
  // WHY: closing the window or quitting on an unanswered trust question is not a "No": the chat must still reopen
  sessionManager.on('session-destroying', (id: string) => trustDeclined.started(id));
  const liveFacts = new SessionLiveFacts({
    onPromptShown: (id, title) => { log('INFO', 'prompt-card', 'shown', { sessionId: id, title }); if (title === TRUST_PROMPT_TITLE) trustDeclined.asked(id); },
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
  claudeQueues = wireClaudeQueues(sessionManager,runtime.records,screens,
    // a crashed chat's waiting messages turn "Not sent" after its record is gone: devices watching it are told directly
    (id, type, payload) => { publish(id, type, payload); if (crashedChats.has(id)) notifyMeshAfterExit(id, { type, payload }); },()=>app.getPath('userData'),
    // the chat's id, not a placed file's (see chatKeysFor)
    (id, paths) => { const claudeId = sessionIdMap.get(id); if (claudeId) activeMeshUi()?.keepAttachments('claude-code', claudeId, paths); });
  // "Continue when my limit resets": the computer's one timer, for every screen.
  const limitResume = wireLimitResume({
    userData: app.getPath('userData'), publish, records: runtime.records, sessions: sessionManager, claudeIds: sessionIdMap, screens,
    claudeQueue: claudeQueues ? (id, action) => claudeQueues!.action(id, action) : undefined,
    nativeContinue: (id) => runtime.nativeHost.continueTurn(id),
    chatgptStatus: () => runtime.chatgptAuth?.status() ?? null,
    // The wait goes with the chat: its key is "<kind>:<conversation>", and the Mesh keeps the chat's own name for it.
    share: (key, resetsAt) => {
      const [kind, conversation] = [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)];
      const ui = activeMeshUi(); const chat = ui?.chatKeyFor(kind === 'claude' ? 'claude-code' : 'native', conversation);
      if (ui && chat) void ui.setSetting(chat, 'limitWait', resetsAt === null ? '' : String(resetsAt)).catch((cause) => log('WARN', 'IPC', 'could not tell the other devices about the wait for the limit reset', { error: String(cause) }));
    },
  });
  runtime.records.onScreenNeedChange((id) => { screens.refresh(id); limitResume.refresh(id); });
  onClosedChatInput((sessionId, chatId) => publish(sessionId, IPC.SESSION_LIVE, { sessionId, kind: 'mesh-needs-continue', chatId }));
  onUpdateNeeded((sessionId, chatId) => publish(sessionId, IPC.SESSION_LIVE, { sessionId, kind: 'mesh-update-needed', chatId }));
  // Phone terminal replay keeps at most 4M units while remote is on; the host screen/input gate always receives every live chunk.
  sessionManager.setChunkNoter((id, data) => (remoteServer?.isRunning() ? runtime.records.notePty(id, data) : null));

  // Returned from this function for the chatsearch outbox, which changes flags and tags outside any window's request.
  const broadcastSessionMeta = (sessionId: string, payload: { flag: string; value: boolean } | { note: string } | { title: string }): void => {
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
  // in window 1. assignSession must stay before the handler's first await (window-request-ownership.test.ts).
  const startedIn = new Map<string, string>(); // each chat's folder, for the exit below: the record is gone by then
  sessionManager.on('session-created', (info) => {
    startedIn.set(info.id, info.cwd);
    opens.instanceOf(info.id);
    // Synchronous, so the record exists before any of the session's events.
    runtime.records.begin(info.id);
    if (isClaudeCode(info.provider)) runtime.records.expectStopList(info.id);
    // (a chat that moved back runs under a second id: the window is told its own, to hand it the words left in its box)
    process.nextTick(() => { const chat = opens.nameOf(info.id); sendForSession(info.id, IPC.SESSION_CREATED, [chat && chat !== (info.resumeSessionId ?? info.id) ? { ...info, draftChat: chat } : info]); });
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
  // WHY ONE shared folder for every talk-only chat (live run, round 3): Claude Code asks "Trust this folder?" for every new folder, and the question is false here (nothing in this folder can be read, changed or run). One folder
  // means the person is asked at most once, ever. Nothing mixes: a resume goes by conversation id, the transcript stays filed under the chat's own project (probed), this folder holds no conversation, and a chat with no tools
  // writes no notes into it. The folder is app-owned (under the app's data folder), empty, and named by no chat. `chat` stays in the signature for the callers.
  const talkOnlyScratchDir = async (_chat: string): Promise<string> => { await prepareTalkOnlySettings(app.getPath('userData')); /* throws talk-only-relay-missing: the start is refused where the person sees it */ const dir = path.join(app.getPath('userData'), 'talk-only', 'shared'); await fs.promises.mkdir(dir, { recursive: true }); return dir; };
  // Sessions running chat-only, and the mode each chat really has. WHY: what such a session shows is not the chat's mode, so it is never recorded or sealed over it.
  const chatOnlyModes = new Map<string, string | null>();
  // The mode of each Claude Code session as far as it may be KEPT (persisted-mode.ts): the badge's own value can come from text that only quotes a mode footer.
  const modeTrust = new SessionModeTrust();
  // WHY under the chat's id (not a tab's or a placed file's): the next resume asks by that id. A new chat's first seconds are kept under the tab id and adopted at SessionStart.
  const keepModeHere = (claudeId: string, mode: string): void => {
    // WHY nothing here may throw: it runs inside a start, and remembering a mode must never fail one
    const failed = (cause: unknown) => log('WARN', 'IPC', 'could not remember which permission mode a chat is in', { error: String(cause) });
    try {
      const conv = (activeMeshUi()?.chatKeyFor('claude-code', claudeId) ?? `claude-code:${claudeId}`).slice('claude-code:'.length);
      void rememberChatMode(conv, mode).catch(failed);
    } catch (cause) { failed(cause); }
  };
  const startSession = async (event: { sender: { id: number; isDestroyed?: () => boolean } } | null, rawOpts: Parameters<SessionManager['createSession']>[0], attemptCheck?: () => void, own?: NewChatOwn) => {
    // The window can close while admission or startup awaits. "No folder" becomes the app's empty folder here, before
    // anything sees a cwd.
    const checkWindow = () => { attemptCheck?.(); if (event?.sender.isDestroyed?.()) throw new Error('The window closed before this conversation opened.'); };
    checkWindow();
    // No session may exist before the admin capability is settled: its tool description would keep the placeholder for
    // good (prompt cache). Waits only in the first moments after launch.
    await adminCapabilityReady();
    checkWindow();
    let opts: typeof rawOpts & { conversationId?: string; startMode?: string; launchEffort?: string; launchFastSettings?: string; launchFast?: boolean } = resolveNoFolderCwd({ ...rawOpts, startMode: undefined, conversationId: undefined, launchEffort: undefined, launchFastSettings: undefined, launchFast: undefined } /* WHY: the carried mode and the chat's own modes below are the only ways to name these; a caller cannot */, app.getPath('userData'));
    if (opts.provider === 'shell') {
      // Second check beside the channel's phone guard: a terminal is only opened from this computer's own windows.
      if (!event) throw new Error('A terminal session can only be opened from the app itself.');
      opts = await prepareTerminalSession(opts);
      checkWindow();
    }
    // WHY a separate argument: a new chat a paired device asked for starts with the mode, effort and Fast it picked (mesh-move-host.ts); no screen or phone can name these.
    if (own && !opts.resumeSessionId) {
      const { effort } = launchable({ effort: own.effort });
      // WHY an id of our own: Claude Code reports one only after its start-up questions ("Trust this folder?") are answered, and the asking device has to watch the chat to answer them
      opts = { ...opts, ...(isClaudeCode(opts.provider) ? { conversationId: own.conversationId ?? randomUUID() } : { conversationId: own.conversationId }), ...(own.mode && !isNativeMode(own.mode) ? { startMode: own.mode } : {}), ...(effort ? { launchEffort: effort } : {}),
        ...(own.fast !== undefined ? { launchFast: own.fast, launchFastSettings: await prepareFastSettings(app.getPath('userData'), own.fast) } : {}) };
    }
    // WHY (reviewer item 1 and round 4, talk-only): every start the window makes itself (the Resume list, and "Continue here" which hands the window a resume target) is decided here from the chat's control log, in ONE place:
    // talk-only while the project folder is not on this device (never $HOME with tools), and the "files are back" note, once, when it is. Chats that are not talk-only, and a mesh that is off, are untouched.
    let afterStart: (() => Promise<void>) | undefined;
    // WHY (mesh move rebuild, step 2): THE one gate. Every resume a window or phone asks for comes through here (Resume list, Try again, Welcome back, search, model picker); a chat another device has is never started a second time.
    // The window answers this refusal by opening the chat where it runs (components/mesh/resume-elsewhere.ts). The Mesh's own starts are gated in move-follow.ts.
    const resumed = opts.resumeSessionId && !opts.meshStart && !opts.talkOnly && sharesWithDevices(opts.provider) ? { kind: meshKindOf(opts.provider), id: opts.resumeSessionId } : null;
    if (resumed) {
      // Just after launch the log is still loading; going on at once would start a chat another device runs.
      await meshLoaded();
      const elsewhere = await activeMeshUi()?.startGate(resumed.kind, resumed.id);
      checkWindow();
      if (elsewhere) throw new Error(`mesh-chat-elsewhere:${elsewhere}`);
      await activeMeshUi()?.restoreBeforeStart(resumed.kind, resumed.id);   // local disk only, time-limited, never throws; before anything looks for the chat's file
      // Past the limit nothing can put back a swept file, so a chat without its file is not started empty; it starts once the load ends.
      if (meshStillLoading() && !(await (await import('./mesh/chat-roots')).chatFileHere(resumed.kind, resumed.id))) throw new Error('mesh-start-check-failed');
      checkWindow();
      opts = await onCurrentFile(opts);   // (putting the chat's lines in place above can have given it a newer file)
    }
    if (opts.resumeSessionId && !opts.talkOnly && !opts.meshStart && !opts.contextNote && sharesWithDevices(opts.provider) && opts.cwd) {
      // WHY the alias first: the chat records the folder as the other device has it; a project copied to this device lives at this device's own place for it (and the chat resumes THERE)
      const local = (await activeMeshUi()?.localFolder(opts.cwd)) ?? opts.cwd;
      const here = await fs.promises.stat(local).then((st) => st.isDirectory(), () => false /* benign: no such folder = the project is not here */);
      // WHY a throw fails THIS start only, loudly and logged (reviewer round 5): the question is asked on every resume of a chat the Mesh knows; a broken answer must never take every resume down, and never quietly start the chat in the home folder.
      let t: Awaited<ReturnType<NonNullable<ReturnType<typeof activeMeshUi>>['startPlanFor']>> | undefined;
      try { t = await activeMeshUi()?.startPlanFor(meshKindOf(opts.provider), opts.resumeSessionId, here); }
      catch (cause) { log('ERROR', 'IPC', 'could not check how this chat should start on this device; this start was refused', { error: String(cause) }); throw new Error('mesh-start-check-failed'); }
      checkWindow();
      if (here && local !== opts.cwd) opts = { ...opts, cwd: local };
      // WHY a Mesh chat whose project is missing but is not talk-only is REFUSED here (never the home folder with every tool): the person's screens answer the same `project-missing` with the "Continue on this device" offer
      // (nor talk-only for Antigravity: agy has no way to run without files, so it never starts in a stand-in folder)
      if (t && ('refuse' in t || (t.talkOnly && opts.provider === 'antigravity'))) throw new Error('project-missing');
      if (t && t.talkOnly) opts = { ...opts, cwd: await talkOnlyScratchDir(t.chatId), meshStart: true, talkOnly: { transcriptCwd: opts.cwd }, contextNote: t.note };
      else if (t) { opts = { ...opts, contextNote: t.note }; afterStart = t.after; }
    }
    // A Claude Code chat in the app's own "No folder" folder is not asked "Trust this folder?" (mcp-reconciler.ts has WHY).
    // (compared with the folder itself: a moved or resumed chat arrives already naming it)
    if ((opts.provider ?? 'claude') === 'claude' && opts.cwd === path.join(app.getPath('userData'), NO_FOLDER_DIR_NAME)) {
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
    // WHY (Destin, 2026-12-18, effort and Fast mode are per chat; 2026-12-19 at launch, not typed): a chat that starts again is launched with its own effort and Fast mode (chat-modes.ts launchModesOf)
    if (isClaudeCode(opts.provider) && opts.resumeSessionId) {
      try {
        const conv = (activeMeshUi()?.chatKeyFor('claude-code', opts.resumeSessionId) ?? `claude-code:${opts.resumeSessionId}`).slice('claude-code:'.length);   // the chat's id, not a placed file's (see chatKeysFor)
        const own = await launchModesOf(conv);
        opts = { ...opts, ...(own.effort ? { launchEffort: own.effort } : {}), ...(own.fast !== undefined ? { launchFast: own.fast, launchFastSettings: await prepareFastSettings(app.getPath('userData'), own.fast) } : {}) };
      } catch (cause) { log('ERROR', 'IPC', 'could not read the chat\'s own effort / Fast mode; it starts with this device\'s', { error: String(cause) }); /* benign: the safe direction */ }
      checkWindow();
    }
    // Snapshot BEFORE spawn (a fallback page can otherwise include new turns); then a resume naming no model reopens on the conversation's own, for every screen and both doors (resume-model.ts).
    // WHY the talk-only chat's project path (not its scratch folder): the transcript stays filed under the chat's own project (Claude Code resumes by id from any folder and
    // appends to that same file), so the page boundary, and the file the watcher follows (chooseTranscriptPath), must name THAT file.
    const boundaryAt = Date.now();
    const resumeBoundary = opts.provider === 'claude' && opts.resumeSessionId
      // WHY findResumeBoundary for a normal resume (U1): a chat whose project was copied here is started in THIS device's folder but its file is under the other device's slug (transcript-page-source.ts findResumeBoundary)
      ? (opts.talkOnly ? (opts.talkOnly.transcriptCwd ? await findResumeBoundary(opts.talkOnly.transcriptCwd, opts.resumeSessionId) : null) : await findResumeBoundary(opts.cwd, opts.resumeSessionId)) : null;
    if (resumeBoundary) log('INFO', 'Start', 'start-file-read', { ms: Date.now() - boundaryAt });
    let keptMode: string | null = null;
    // WHY (re-review N2): when the chat's mode could not be read, what this start uses is only the device's default and is never saved as the chat's
    let modeUnread = false;
    // WHY here (Destin, 2026-12-21, "always reopen with same permissions settings"): every resume door comes through this function, so the chat's own permission mode is decided once, before anything is launched (carried-start.ts).
    if (opts.resumeSessionId && carriesMode(opts.provider)) {
      try {
        const native = byKind(meshKindOf(opts.provider), { 'claude-code': false, native: true, antigravity: false }); const ui = activeMeshUi();
        const from = resumeModeSources({
          ui, native, id: opts.resumeSessionId, folder: opts.talkOnly ? opts.talkOnly.transcriptCwd ?? undefined : opts.cwd,
          transcriptPath: resumeBoundary?.jsonlPath, logOnly: !!(opts.talkOnly || opts.contextNote),
          failed: (cause) => { modeUnread = true; log('ERROR', 'IPC', 'could not read the permission mode the chat had from the control log', { error: String(cause) }); },
        });
        const deps = {
          setNativeMode: (sid: string, mode: string | null) => nativeHost.setStartMode(sid, mode as NativePermissionMode | null),
          log: (what: string, f?: Record<string, unknown>) => log('INFO', 'IPC', what, f),
          skipAllowed: async () => (await readDefaults()).skipPermissions === true,
        };
        if (opts.talkOnly) {
          // WHY kept and not launched: a chat-only start has no tools and never skips (session-manager.ts). The chat's mode is noted so it comes back once the project is here.
          const own = await lastChatMode(native, from);
          keptMode = own && (native ? isNativeMode(own.mode) : isClaudeMode(own.mode)) ? own.mode : null;
          const chat = ui?.chatKeyFor(meshKindOf(opts.provider), opts.resumeSessionId);
          if (ui && chat && keptMode && !modeUnread) await ui.setSetting(chat, 'permissionMode', keptMode);
        } else opts = await resolveResumeMode(opts, from, deps);
        // Skip permissions is switched off on this device: the chat starts asking, and what it had is not written over.
        if ((opts as { skipHeld?: boolean }).skipHeld) modeUnread = true;
      } catch (cause) { modeUnread = true; log('ERROR', 'IPC', 'could not apply the permission mode the chat had; it starts the way this device starts any chat', { error: String(cause) }); /* benign: the safe direction */ }
      checkWindow();
    }
    opts = { ...opts, readDirs: undefined, startNote: undefined };   // only this function names them: never what a screen sent
    // said once after a chat moved here (main/mesh/move-mark.ts); handed to each assistant beside its conversation, never as typed words
    let movedNote: string | undefined;
    if (opts.resumeSessionId && sharesWithDevices(opts.provider)) {
      try { movedNote = await activeMeshUi()?.moveNote(meshKindOf(opts.provider), opts.resumeSessionId); }
      catch (cause) { log('WARN', 'IPC', 'could not tell the assistant that the chat moved', { error: String(cause) }); }
      if (movedNote && isClaudeCode(opts.provider)) opts = { ...opts, startNote: movedNote };
      checkWindow();
    }
    // WHY after the permission mode is decided: that step reads `contextNote` as "this is a moved or chat-only start", which this note does not make it
    if (opts.resumeSessionId && sharesWithDevices(opts.provider)) {
      // a reminder that cannot be made never fails a start
      try {
        const attached = await activeMeshUi()?.attachedNote(meshKindOf(opts.provider), opts.resumeSessionId);
        if (attached) opts = { ...opts, contextNote: [opts.contextNote, attached.note].filter(Boolean).join('\n\n'), ...(attached.dir ? { readDirs: [attached.dir] } : {}) };
      } catch (cause) { log('WARN', 'IPC', 'could not list the files attached on another device', { error: String(cause) }); }
      checkWindow();
    }
    // large files of this project that are not here (main/mesh/files): said once at start, only when there are some
    if (opts.provider === 'claude' && !opts.talkOnly && opts.cwd) {
      // a note that cannot be made never fails a start
      try {
        const missing = await activeMeshUi()?.missingAt(opts.cwd);
        if (missing?.rows.length) opts = { ...opts, contextNote: [opts.contextNote, startNote(missing.rows)].filter(Boolean).join('\n\n') };
      } catch (cause) { log('WARN', 'IPC', 'could not list the project files that are not on this device', { error: String(cause) }); }
      checkWindow();
    }
    // The thinking level of a built-in or Antigravity chat is the chat's own (Claude Code's went in at launch, above).
    let ownEffort: string | undefined;
    if (opts.resumeSessionId && sharesWithDevices(opts.provider) && !isClaudeCode(opts.provider)) {
      ownEffort = (await chatModesOf(ownConversation(opts.resumeSessionId)).catch((): { effort?: string } => ({}) /* benign: it starts on the model's own */)).effort;
      checkWindow();
    }
    opts = await withResumeModel(opts, resumeBoundary?.jsonlPath); await sessionManager.primeStartMode?.(opts.cwd); checkWindow(); // primeStartMode: the folder's own default permission mode, read before the start
    // The page's assistant (pages-finish step 3): a chat for a page gets its note and folder (page-assistant-session.ts).
    const prepared = await preparePageChat(opts, opts.resumeSessionId && isClaudeCode(opts.provider) ? activeMeshUi()?.earlierIds?.(opts.resumeSessionId) : undefined); opts = prepared.opts; checkWindow();
    const info = sessionManager.createSession(opts);
    // (set before the announcement goes out, on the next tick)
    if (typeof opts.launchPlace === 'number') info.launchPlace = opts.launchPlace;
    if (opts.conversationId && isClaudeCode(opts.provider)) chosenConversationIds.set(info.id, opts.conversationId);
    // A chat that arrives with "Continue when my limit resets" armed goes on waiting here.
    const ownChat = opts.resumeSessionId && sharesWithDevices(opts.provider) && opts.provider !== 'antigravity' ? activeMeshUi()?.chatKeyFor(meshKindOf(opts.provider), opts.resumeSessionId) : undefined;
    // the tab says which chat it runs when its file is named otherwise (renderer: shared/chat-identity.ts)
    if (ownChat && ownChat !== `${meshKindOf(opts.provider)}:${opts.resumeSessionId}`) info.chatId = ownChat;
    if (ownChat) void activeMeshUi()?.settingsOf(ownChat).then(async (s) => {
      const at = Number(s.limitWait || 0);
      if (at > 0 && sessionManager.getSession(info.id)) await limitResume.carry(info.id, at);
    }).catch((cause) => log('WARN', 'IPC', 'could not read the chat\'s wait for its limit reset', { error: String(cause) }));
    if (info.provider === 'claude' && opts.resumeSessionId) firstStarts.expect(info.id, opts.resumeSessionId);
    if (opts.talkOnly) chatOnlyModes.set(info.id, keptMode); else chatOnlyModes.delete(info.id);   // WHY the delete: an assistant chat keeps its id across reopens
    if (isClaudeCode(info.provider)) {
      modeTrust.start(info.id, info.permissionMode ?? null, !!info.skipPermissions || info.permissionMode === 'bypass', modeUnread);
      // WHY at the start (review F4): a session killed before Claude Code writes anything must still reopen as it was launched, e.g. with Skip permissions just turned off
      const launched = opts.talkOnly ? keptMode : modeTrust.current(info.id);
      if (launched && !modeUnread) keepModeHere(opts.resumeSessionId ?? info.id, launched);
    }
    // WHY after the session exists: the control log must never say "files are back" for a chat that did not start. A failed write is loud (the note would be sent again at the next start, which is the safe direction).
    // WHY the entry waits for the session to have really started (reviewer round 5): a Claude Code chat's first SessionStart report (a native chat: its resume succeeding) is the proof; a start that dies first leaves the log unchanged, so the next start sends the note again.
    // (the assistant records it when its resume succeeds, below; Antigravity never starts chat-only, so it has no note to record)
    if (afterStart && byKind(meshKindOf(info.provider), { 'claude-code': true, native: false, antigravity: false })) startAfter.set(info.id, afterStart);
    // WHY (Destin, 2026-12-18, effort and Fast mode are per chat): a chat that starts again gets its own back once Claude Code has started (see the SessionStart handler below)
    if (info.provider === 'claude' && opts.resumeSessionId) resumedWithOwnModes.add(info.id);   // WHY: its effort and Fast mode went in at launch (above); a NEW chat's are moved to its own id at its first SessionStart instead
    if (resumeBoundary) { pager.noteResumeBoundary(info.id, resumeBoundary); pager.rememberResumed(info.id, resumeBoundary.jsonlPath); } // WHY rememberResumed: a chat started by a move has no screen to say where its history is (TranscriptPageSources.rememberResumed)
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
    // session belongs to the leader window, and so does one no window asked for (back at launch, moved here, started
    // from another device or a phone): closing, notices, sounds and badges ask "whose window" and skip an unowned chat.
    if (windowRegistry) {
      const from = event?.sender.id;
      const targetId = from !== undefined && windowRegistry.getKind(from) !== 'buddy' ? from : windowRegistry.getLeaderId() ?? from;
      try { if (targetId !== undefined) windowRegistry.assignSession(info.id, targetId); }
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
          const resumed = await runtime.agy.resume(info.id, { ...told, cwd: info.cwd, ...(info.model ? { modelId: info.model } : {}), ...(opts.effort ?? ownEffort ? { effort: opts.effort ?? ownEffort } : {}) });
          settleSessionFolder(info, resumed.cwd); // the folder holding the saved chat (manager.ts), which may not be the one the Resume row passed
          if (movedNote) runtime.agy.noteForNextMessage(info.id, movedNote);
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
          if (opts.meshStart || opts.talkOnly) {
            // WHY a started-by-the-Mesh native chat has exactly ONE way to resume (talk-only engine): the transcript the mesh placed, under the chat's own project path.
            // The record lookup and the "start a fresh session under the same id" fallbacks below are how a chat could silently fork into an empty copy; they are not reachable from here.
            // A talk-only chat's store key is the project path although that folder is not on this device: the store names its files by that text, and no tool can use the folder.
            const key = opts.talkOnly ? opts.talkOnly.transcriptCwd : opts.cwd;
            if (!key || !nativeTranscriptExists(key, opts.resumeSessionId)) refusal = "This conversation's saved data is not on this device yet.";
            else resolvedCwd = key;
          } else if (opts.cwd && fs.existsSync(opts.cwd) && nativeTranscriptExists(opts.cwd, opts.resumeSessionId)) {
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

          if (resolvedCwd && !opts.talkOnly) refusal ??= testCopyFolderRefusal(resolvedCwd) ?? undefined;
          if (refusal) {
            throw new Error(refusal);
          } else if (resolvedCwd) {
            // WHY a talk-only chat keeps its scratch folder in the SessionInfo (the window shows a real folder); the host alone is told the store key
            if (!opts.talkOnly) settleSessionFolder(info, resolvedCwd); // fix the SessionInfo so downstream (noteSessionStarted, eager model, renderer) reads the validated cwd
            didResume = await nativeHost.resume(opts.resumeSessionId, resolvedCwd, opts.binding, opts.talkOnly || opts.contextNote ? { talkOnly: !!opts.talkOnly, note: opts.contextNote } : undefined);
            // Existence is not readability; false means no harness was started.
            if (!didResume) throw new Error('This conversation could not be resumed — its saved data could not be read.');
            if (movedNote) nativeHost.noteForNextMessage(info.id, movedNote);
            if (afterStart) void afterStart().catch((e) => log('ERROR', 'IPC', 'could not write the talk-only entry after the chat started', { error: String(e) }));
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
          if (own?.mode && isNativeMode(own.mode)) await nativeHost.setStartMode(info.id, own.mode as NativePermissionMode);
          await nativeHost.create({ sessionId: info.id, cwd: info.cwd, binding: opts.binding, presetId: opts.preset });
        }
        if (didResume && ownEffort) await nativeHost.setEffort(info.id, ownEffort);
        checkWindow();
        // The resolved preset id (a stored legacy id maps to the current one), for the badge and resume rows.
        info.harnessId = nativeHost.getHarnessId(info.id) ?? undefined;
        info.harnessName = nativeHost.getHarnessName(info.id) ?? undefined;
        // So a new session's first render knows whose plan it spends.
        info.providerType = bindingToPortableModel(nativeHost.getBinding(info.id), await providerRegistry.list())?.providerType;
        // WHY said as well as written: a resumed chat was announced before its saved model was read, so windows, phones and watching devices learn it here (no model, no model button)
        const bound = nativeHost.getBinding(info.id);
        if (bound) { info.model = bound.modelId; publish(info.id, IPC.SESSION_LIVE, { sessionId: info.id, kind: 'model', model: bound.modelId }); }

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
    // WHY not awaited: a move that landed while this was starting ends the session; the caller's answer does not wait for it
    if (resumed) void meshSettled().then(() => activeMeshUi()?.sessionAppeared(resumed.kind, resumed.id)).catch((cause) => log('WARN', 'IPC', 'could not check where a resumed chat runs', { error: String(cause) }));
    return info;
  };
  // Which OPEN of a session this is: a token minted the first time it is asked for and kept until the session ends. A restart, a resume or a move makes a NEW session, so a new token. Destin: closing a chat on one
  // device closes it everywhere; the close names the open it saw, so it can only ever end that one.
  const opens = createSessionOpens((sessionId) => ownConversation(sessionIdMap.get(sessionId) ?? chosenConversationIds.get(sessionId) ?? sessionManager.getSession(sessionId)?.resumeSessionId ?? sessionId),
    fileOpenStore(() => path.join(app.getPath('userData'), 'mesh-opens.json'), (cause) => log('WARN', 'Mesh', 'the record of which opening of each chat is the latest could not be read or saved', { error: failureKind(cause) })));
  const instanceOf = opens.instanceOf;
  // WHY (review): between a window asking to resume a conversation and the session reaching the session manager there are awaits (admission, waiting for an old process to stop). A start the Mesh makes in that gap would launch a
  // SECOND process on the same conversation. The conversation is registered here, before the first await, on every path (window, phone and Mesh all come through this function), and cleared when the start ends either way.
  const startingConversations = new Map<string, number>();
  // WHY: a screen may name a chat by a file it has since left (a page's chats, the reopen list, an ended tab). What starts is the chat's file here now; the older one lacks the newer turns.
  // Only the chat's own id and the older files the Resume list hides: a file holding messages the chat's file lacks has a row of its own and opens as itself.
  const onCurrentFile = async <O extends Parameters<SessionManager['createSession']>[0]>(o: O): Promise<O> => {
    const id = o.resumeSessionId;
    if (!id || o.meshStart || !isClaudeCode(o.provider)) return o;
    const ui = activeMeshUi(); const chat = ui?.chatKeyFor('claude-code', id); const now = chat ? ui!.placedSessionOf?.(chat) : null;
    if (typeof now !== 'string' || now === id) return o;
    const older = chat === `claude-code:${id}` || !!(await ui!.chatFacts?.(chat!))?.find((f) => f.chatId === chat)?.leftovers?.includes(id);
    return older ? { ...o, resumeSessionId: now } : o;
  };
  const createSession = async (event: { sender: { id: number; isDestroyed?: () => boolean } } | null, asked: Parameters<SessionManager['createSession']>[0], own?: NewChatOwn) => {
    if (!asked.resumeSessionId) return startSession(event, asked, undefined, own);
    const names = [asked.resumeSessionId];
    const starting = (conv: string, by: number): void => { const n = (startingConversations.get(conv) ?? 0) + by; if (n <= 0) startingConversations.delete(conv); else startingConversations.set(conv, n); };
    starting(names[0], 1);
    try {
      const opts = await onCurrentFile(asked);
      if (opts.resumeSessionId !== names[0]) { names.push(opts.resumeSessionId!); starting(names[1], 1); }
      return await createResumed(event, opts);
    } finally { for (const conv of names) starting(conv, -1); }
  };
  const createResumed = async (event: { sender: { id: number; isDestroyed?: () => boolean } } | null, opts: Parameters<SessionManager['createSession']>[0]) => {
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
  const dismissCrashed = (sessionId: string): void => {
    if (!crashedChats.delete(sessionId)) return;
    // To every window: the exit already dropped who owned it, so sendForSession would reach only the leader.
    send(IPC.SESSION_DESTROYED, sessionId, 0);
    remoteServer?.announceClosed?.(sessionId);
    untrackWelcomeBack(sessionId);
  };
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
    firstStarts.closing(sessionId); // WHY first: a chat closed while still starting is not a failed start (first-start.ts)
    // WHY: admission is keyed by CONVERSATION id; a Claude session's desktop id
    // differs. Capture it before teardown can drop the mapping.
    const conversationId = sessionIdMap.get(sessionId) ?? sessionId;
    opens.ended(sessionId);   // the open is over: a later session with this id (a native chat keeps its id) is a new open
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
      announceEnded(sessionId, 0);
      windowRegistry?.endSession(sessionId); // the session is over: windows' AND phones' interest ends (R5-3)
      // Only this path means "the person closed it": exit and quit also destroy, and must keep it for Welcome back.
      untrackWelcomeBack(sessionId);
    } else if (crashedChats.has(sessionId)) {
      dismissCrashed(sessionId); // Closing a chat that already crashed: the person is done with it, on every screen still showing it.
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
  sessionManager.on('pty-output', (sessionId: string, data: string) => firstStarts.output(sessionId, data));
  sessionManager.on('session-exit', (sessionId: string, exitCode: number) => {
    // "No, exit" on the trust question is the person closing the chat: every device closes it (read before the ids below are forgotten)
    if (trustDeclined.ended(sessionId)) {
      const conversation = sessionIdMap.get(sessionId) ?? chosenConversationIds.get(sessionId); const open = opens.peek(sessionId);
      opens.ended(sessionId);
      if (conversation && open) void activeMeshUi()?.userClosedChat(`claude-code:${conversation}`, open).catch((cause) => reportFailure({ what: 'tell the other devices this chat was closed', cause, where: 'mesh.chat-closed' }));
    }
    firstStarts.ended(sessionId, exitCode);
    opens.ended(sessionId);
    chatOnlyModes.delete(sessionId);
    modeTrust.end(sessionId);
    startAfter.delete(sessionId); resumedWithOwnModes.delete(sessionId); chosenConversationIds.delete(sessionId);
    void claudeQueues?.forget(sessionId).catch(error => {
      // WHY (shutdown noise): quitting closes every queue first, so each session's own tidy-up then finds its queue already gone ("Unknown queue"): the job is done, not failed
      if (sessionManager.isShuttingDown() && /Unknown queue/.test(String(error))) log('INFO','ClaudeQueue','Queue already closed during shutdown (expected)',{sessionId});
      else log('WARN','ClaudeQueue','Queue close failed',{error:String(error)});
    });
    // WHY the ids ride along on a crash: the screen keeps that chat and offers Resume, and only this process knows its
    // conversation (a later listener drops it).
    const conversation = sessionIdMap.get(sessionId);
    const projectPath = startedIn.get(sessionId);
    startedIn.delete(sessionId);
    if (exitCode !== 0) crashedChats.add(sessionId);
    const resume = exitCode !== 0 && conversation && projectPath ? [{ claudeSessionId: conversation, projectSlug: ccProjectSlug(projectPath), projectPath }] : [];
    announceEnded(sessionId, exitCode, ...resume);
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
  const readState = createReadState({
    mesh: activeMeshUi,
    runningChat: (id) => meshHost()?.chatIdForSession(id) ?? null,
    shownChat: async (id) => (await chatKeysFor(id)).meshChat,
    summary: (id) => runtime.records.summary(id),
    attention: runtime.replyAttention,
  });
  Object.assign(runtime.replyScreens, { marked: readState.marked, seen: readState.seen });
  runtime.records.addSummaryListener(readState.summaryChanged);
  sessionManager.on('session-exit', (id: string) => readState.closed(id, movedAway.has(id)));
  void runtime.replyAttention.start();
  // Input inside a page preview never reaches our page's listeners. Only our own windows count: the assistant drives
  // its Browser with the same events.
  setAppInputListener((id) => { if (windowRegistry?.getWindowIds().includes(id)) runtime.replyAttention.noteComputerInput(); });
  // WHY (2026-12-18, permission mode moves with the chat): the chat's latest mode goes into the Mesh as it changes, so a chat taken over while this device is off can still start in it (never looser than the new device's own default: mesh/carried-mode.ts).
  // Only a chat this device runs (it has a Mesh id here); a value that is not a known mode is never written.
  runtime.records.onModeChange((id, mode) => {
    if (chatOnlyModes.has(id)) return;   // chat-only: see chatOnlyModes
    // A Claude Code mode came off the screen: keep it only if it may be (review F3). An assistant chat's comes from its host.
    if (isClaudeMode(mode)) {
      if (!modeTrust.fromScreen(id, mode, liveFacts.modeSteppedAt(id), Date.now())) return;
      keepModeHere(sessionIdMap.get(id) || id, mode);
    }
    tellDevices(id, mode);
  });
  const tellDevices = (id: string, mode: string): void => {
    const chat = meshHost()?.chatIdForSession(id); const ui = activeMeshUi();
    if (!chat || !ui || !(isClaudeMode(mode) || isNativeMode(mode))) return;
    void ui.setSetting(chat, 'permissionMode', mode).catch((cause) => log('WARN', 'IPC', 'could not tell the other devices which permission mode a chat is in', { error: String(cause) }));
  };
  // Claude Code's own word for its mode, on its hooks: how a mode changed without a Shift+Tab (a plan approved) is kept. A helper's hook speaks for the helper, not the chat.
  hookRelay?.on('hook-event', (event: { sessionId: string; payload?: Record<string, unknown> }) => {
    if (chatOnlyModes.has(event.sessionId) || event.payload?.agent_id !== undefined) return;
    const mode = modeTrust.fromClaude(event.sessionId, event.payload?.permission_mode);
    if (!mode) return;
    keepModeHere(sessionIdMap.get(event.sessionId) || event.sessionId, mode);
    tellDevices(event.sessionId, mode);
  });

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
  /** Did a resumed session come up? A chat that moved here and exits at once is given back (first-start.ts). */
  const firstStarts = new FirstStarts(undefined, (event, f) => log('INFO', 'Start', event, f));
  /** Control-log writes that wait for a Claude Code session's first SessionStart report (see startSession). */
  const startAfter = new Map<string, () => Promise<void>>();
  /** Chats that started again and still need their own effort / Fast mode typed in (desktop id -> conversation id), done at the first SessionStart report. */
  const resumedWithOwnModes = new Set<string>();
  /** New chats started under a conversation id the app chose (desktop id -> id), until Claude Code's own report says which one it runs (the mapping every other reader uses). */
  const chosenConversationIds = new Map<string, string>();
  // Ids already told to the store, so only the first message writes.
  const welcomeBackTracked = new Set<string>();
  // skipPermissions: Welcome back reopens the chat with it still on.
  const trackWelcomeBack = (desktopId: string, conversationId: string, provider: WelcomeBackProvider, skipPermissions = false) => {
    if (!welcomeBackStore || welcomeBackTracked.has(desktopId)) return;
    welcomeBackTracked.add(desktopId);
    const info = sessionManager.getSession(desktopId);
    welcomeBackStore.track(desktopId, conversationId, provider, skipPermissions, instanceOf(desktopId), info?.projectNotHere ?? info?.cwd);
  };
  const untrackWelcomeBack = (desktopId: string) => {
    welcomeBackTracked.delete(desktopId);
    welcomeBackStore?.untrack(desktopId);
  };
  setUntrackClosedChat(untrackWelcomeBack); // main.ts's window close (app-signals.ts)
  const resumeAdmission = createResumeAdmission<SessionInfo>({
    acquire: async (id) => { const at = Date.now(); try { return await leaseWiring!.client.acquire(id); } finally { log('INFO', 'Start', 'start-lock', { ms: Date.now() - at }); } },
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
  const pager = createTranscriptPager({ nativeHost: runtime.nativeHost, agy: runtime.agy, transcriptWatcher, sessionManager,
    moveMarks: async (sessionId) => { const conversation = sessionIdMap.get(sessionId); return conversation ? (await activeMeshUi()?.moveMarks(meshKindOf(sessionManager.getSession(sessionId)?.provider), conversation)) ?? [] : []; } });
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
      takenOver.add(desktopId);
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
      untrackWelcomeBack: (id) => untrackWelcomeBack(id),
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
    // WHY (2026-12-17, names did not sync): the automatic title reached only this device's windows and phones; the other devices showed the chat's first message. Tell the Mesh as well, as its lowest-ranking
    // name (a person's rename always beats it). Only for a chat that runs here; a failure is reported, never thrown into the title path.
    const chat = meshHost()?.chatIdForSession(desktopId);
    if (chat) void activeMeshUi()?.titleGenerated(chat, title).catch((cause) => reportFailure({ what: 'tell the other devices the new automatic chat name (it shows on this one)', cause, where: 'mesh.chat-title' }));
  });

  const localModels = wireLocalModelPushes({ engineManager, modelManager, nativeHost, remoteServer, send, publish });

  // Native transcript events ride the SAME channel as CC's — the reducer
  // consumes an identical event shape regardless of runtime.
  setTravelledCopy(async (p, sessionId) => {
    const ui = activeMeshUi(); if (!ui?.attachmentCopy) return null;
    return (await ui.attachmentCopy(p, { chats: [ui.chatKeyFor('native', sessionId)], lookAtPath: false }))?.copy ?? null;
  });
  nativeHost.on('transcript-event', (event: TranscriptEvent) => {
    spendPrefill(sessionManager.getSession(event.sessionId), event);
    publish(event.sessionId, IPC.TRANSCRIPT_EVENT, event);
    limitResume.noteTranscript(event);
    notePageRequest(event); // a page chat's request saves the page first (page-assistant-session.ts)
    noteAutomationProposal(event);
    // WHY both lists: the chat names the file as attached, and the model's history is rebuilt from the shrunk copy when there is one
    if (event.type === 'user-message') {
      const d = event.data as { attachments?: string[]; modelAttachments?: string[] };
      if (d.attachments?.length) activeMeshUi()?.keepAttachments('native', event.sessionId, [...new Set([...d.attachments, ...(d.modelAttachments ?? [])])]);
    }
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

  // the session list and a later open say the switched model too
  nativeHost.on('model-changed', (e: { sessionId: string; model: string }) => { const s = sessionManager.getSession(e.sessionId); if (s) s.model = e.model; });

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
    // (a waiting message's files travel to the person's other computers like a sent one's: it may be continued there)
    const waitingFiles = e.queue.flatMap((q) => q.attachments ?? []);
    if (waitingFiles.length) activeMeshUi()?.keepAttachments('native', e.sessionId, waitingFiles);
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
      if (hookEventName === 'SessionStart') {
        if (resumedWithOwnModes.delete(desktopId)) { /* launched with its own modes: nothing to do */ } else void adoptChatModes(desktopId, claudeId).catch((e) => log('ERROR', 'IPC', 'could not move a new chat\'s effort / Fast mode to its own id', { error: String(e) }));
      }
      if (hookEventName === 'SessionStart') { firstStarts.up(desktopId); trustDeclined.started(desktopId); }
      if (hookEventName === 'SessionStart') { const after = startAfter.get(desktopId); if (after) { startAfter.delete(desktopId); void after().catch((e) => log('ERROR', 'IPC', 'could not write the talk-only entry after the chat started', { error: String(e) })); } }
      // WHY (reviewer round 5, talk-only backstop): a talk-only chat must stay on its own conversation id; a new one means rows would land under the scratch folder and reach no other device. End it (loudly), never remap it.
      if (hookEventName === 'SessionStart' && current && current !== claudeId && sessionManager.isTalkOnly(desktopId)) { sessionManager.endTalkOnlyDiverged(desktopId); return; }
      // A resumed CC identity is registered before spawn. Its matching first
      // SessionStart still must install transcript watchers, but not reacquire.
      // WHY captured here: the first-start mark is cleared further down; only a session's FIRST start can be the one that resumed the file the mesh placed (an in-session /resume or /clear is another conversation)
      const firstStartOfSession = awaitingFirstResumeHook.has(desktopId) || !current;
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
      opens.instanceOf(desktopId); // (the open is now known by the chat's own id)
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
        // WHY: paths only (no chat text). Lets a wrong-file watch (resume in another folder) be seen in desktop.log.
        if (hookEventName === 'SessionStart') log('INFO', 'TranscriptWatch', 'session start reported transcript path', { desktopId, claudeId, source, ccCwd, ccTranscriptPath });
        // WHY: see chooseTranscriptPath (resume in a folder other than the chat's own). Only a RESUME has a file it was started on.
        const startedOn = source === 'resume' ? pager.jsonlPathOf(desktopId) : undefined;
        transcriptWatcher.startWatching(desktopId, claudeId, ccCwd, chooseTranscriptPath(ccTranscriptPath, startedOn, claudeId));
        // Remember the watcher's own path for scroll-back after exit: a path built from our cwd can miss through a symlink.
        const watched = transcriptWatcher.pageSourceFor(desktopId);
        if (watched) pager.remember(desktopId, watched);
        // WHY (Mesh, run 12): a resumed session writes into a NEW file; the mesh binds the chat to it so a move names the chat's real newest copy. Desktop and Android both run this handler.
        if (shouldReportTranscriptStart({ hook: hookEventName, source, firstStart: firstStartOfSession, startedOn: startedOn ?? null }) && watched) notifyMeshTranscriptStart({ desktopId, claudeId, file: watched.jsonlPath, startedOn: startedOn as string });
        // Conversation Store (Phase 2a): tell the store this claude session's cwd
        // so its activity upserts carry projectName/originalPath (local truth).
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
    stopClaudeControlReceipts();
    stopThemeWatcher();
    statusFeed.stop();
    transcriptWatcher.stopAll();
    // Returns the engine-stop promise so quit can await it.
    return (async () => { await claudeQueues?.close(); await stopMediaRelay(); await runtime.cleanup(); })();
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
    resumeSkip: (id, projectPath) => previewResumeSkip(activeMeshUi(), id, projectPath),
    queueAction: claudeQueues ? (id,action) => claudeQueues!.action(id,action) : undefined,
    destroySession, signalTerminalReady, ackTerminalOutput, requestTerminalRepaint, transcriptPage: pager.page, canWriteStoreRecord, storeIdOf, publish, liveFacts, screens, limitResume, handStatusTo: statusFeed.handTo,
    naming,
  });
  // Last, so a table entry can never shadow a hand-written handler (Electron throws on a second one at startup).
  // What the mesh may ask of the app's sessions (watching a chat from another device). Only functions; nothing runs until the mesh service asks.
  const meshHostApp = makeMeshHostApp({
    isLive: (id) => { const i = sessionManager.getSession(id); return !!i && i.status !== 'destroyed'; },
    providerOf: (id) => sessionManager.getSession(id)?.provider,
    claudeIdOf: (id) => sessionIdMap.get(id) ?? chosenConversationIds.get(id),
    claudePairs: () => new Map([...chosenConversationIds, ...sessionIdMap]).entries(),
    startedAt: (id) => sessionManager.getSession(id)?.createdAt,
    resuming: () => sessionManager.listSessions().flatMap((i) => (i.status !== 'destroyed' && isClaudeCode(i.provider) && i.resumeSessionId ? [[i.id, i.resumeSessionId] as const] : [])),
    latestOpen: opens.latest, restarting: opens.restarting, forgetOpen: opens.forget, noteSaid: opens.said, saidOf: opens.saidIn, usedSince: opens.usedSince, takingOver: opens.takingOver, seenClose: opens.seenClose, outlived: opens.outlived,
    cwdOf: (id) => sessionManager.getSession(id)?.cwd,
    terminalScreen: (id) => screens.styledScreen(id),
    lendWidth: (id, cols) => sessionManager.lendWidth(id, cols),
    runtime: () => runtime,
    destroySession,
    instanceOf,
    info: (line) => log('INFO', 'Mesh', line),
    forgetWelcomeBack: (instance) => welcomeBackStore?.forgetInstance(instance),
    broadcast: (channel, payload) => { remoteServer?.broadcast({ type: channel, payload }); broadcastToAllWindows(channel, payload); },
  });
  bindMeshHost({ ...meshHostApp, dropCrashedTab: dismissCrashed });
  // "Run it there": the Mesh asks whether a reply is running, ends a session that moved away, and starts one that moved here (mesh/move-bridge.ts). Only functions; nothing runs until the mesh asks.
  bindMoveHost(makeMoveHost({
    busy: (id) => runtime?.records.busy(id) ?? { reply: false, waiting: false },
    busyWhy: (id) => runtime?.records.busyWhy(id) ?? '',
    unsure: (id) => runtime?.records.unsure(id) ?? false,
    holdWaiting: async (id) => { nativeHost.holdQueued(id); await claudeQueues?.hold(id); },
    pauseWaiting: async (id) => [...nativeHost.pauseQueued(id), ...await claudeQueues?.pause(id) ?? []],
    resumeWaiting: async (id, ids) => { await nativeHost.resumeQueued(id, ids); await claudeQueues?.resume(id, ids); },
    showHelpers: (id, kind, keys) => {
      const of = (re: RegExp): Set<string> => new Set(keys.flatMap((k) => re.exec(k)?.[1] ?? []));
      const events = kind === 'claude-code' ? transcriptWatcher.helperEvents(id, of(/(?:^|\/)subagents\/agent-([^/]+?)(?:\.meta\.json|\.jsonl)$/))
        : runtime?.nativeHost?.helperEventsAsync(id, keys.includes('own/delegations.json') ? null : of(/^helper\/([^/.]+)\.jsonl$/));
      // Drawn only: the steps are old, so nothing that counts, names or records a reply is told.
      void events?.then((list) => { for (const e of list) publish(e.sessionId, IPC.TRANSCRIPT_EVENT, e); }).catch((err) => log('WARN', 'ipc', 'arrived helper steps could not be shown', { error: String(err?.message ?? err) }));
    },
    liveSessionIds: () => sessionManager.listSessions().filter((i) => i.status !== 'destroyed').map((i) => i.id),
    // the one place a session ends BECAUSE the chat moved away: mark it so its tab is told it was replaced, not destroyed (announceEnded)
    // WHY proof first (rebuild step 3): an ordinary close only ASKS the program to end. If it has not, this throws, the Mesh keeps refusing messages for the chat and tries again (forcing it).
    destroySession: async (sid, chat) => {
      trustDeclined.started(sid); // ended by the Mesh, not by the person: an unanswered trust question is not a "No" here
      movedAway.set(sid, chat ?? ''); toldMoved.delete(sid);
      limitResume.movedAway(sid);
      try {
        const info = sessionManager.getSession(sid);
        if (info?.provider === 'claude' && info.status !== 'destroyed' && (await sessionManager.stopSessionForHandoff(sid)).status !== 'stopped') throw new Error(WOULD_NOT_END);
        const ended = await destroySession(sid);
        // WHY here too: a Claude Code program proven stopped is already gone, so destroySession finds nothing to close and would leave it listed for Welcome back
        untrackWelcomeBack(sid);
        return ended;
      } finally { setTimeout(() => { movedAway.delete(sid); toldMoved.delete(sid); }, 5000).unref?.(); }
    },
    // WHY the fallbacks (rig L11: "handover-session-ended window -1"): a session with no owning window (and nothing watching it) sends its events to the leader window (sendForSession's own rule). The move must name the same window, or nobody tells it which tab replaced the ended one
    // and the old tab waits out its whole linger (2.7 s) before the words are carried.
    ownerOf: (id) => windowRegistry?.getOwner(id) ?? windowRegistry?.resolveAudience(id).windowIds[0] ?? windowRegistry?.getLeaderId() ?? (!mainWindow.isDestroyed() ? mainWindow.webContents.id : null) ?? (remoteServer ? PHONE_VIEW : null),
    createSession: (opts, own) => createSession(null, opts, own as NewChatOwn | undefined),
    keepModes: (id, m) => setChatModes(id, m as Parameters<typeof setChatModes>[1]),
    sessionFacts: async (id) => {
      const info = sessionManager.getSession(id);
      const conversation = sessionIdMap.get(id) ?? chosenConversationIds.get(id);
      const modes = { ...(await chatModesOf(id)), ...(conversation ? { ...(await chatModesOf(conversation)), ...(await chatModesOf(ownConversation(conversation))) } : {}) };
      const cwd = info?.cwd && path.basename(info.cwd) !== NO_FOLDER_DIR_NAME ? info.cwd : null;
      return { cwd, model: info?.model ?? null, effort: modes.effort ?? null, fast: modes.fast ?? null };
    },
    projects: () => listPickerFolders(),
    deviceModes,
    skipAllowed: async () => (await readDefaults()).skipPermissions === true,
    ownFolders: [os.homedir(), path.join(app.getPath('userData'), NO_FOLDER_DIR_NAME)],
    isLive: (id) => { const i = sessionManager.getSession(id); return !!i && i.status !== 'destroyed'; },
    createNewSession: async (opts, own) => {
      const info = (await createSession(null, opts, own)) as { id: string };
      // the new chat keeps its effort and Fast mode as its own; saved under the session id, they move to Claude Code's id once it reports one
      if (own.effort !== undefined || own.fast !== undefined) await setChatModes(info.id, { ...(own.effort ? { effort: own.effort } : {}), ...(own.fast !== undefined ? { fast: own.fast } : {}) });
      return info;
    },
    antigravityRefusal: async () => {
      if (!runtime) return 'agy-missing';
      // WHY a fresh answer counts for a little while: asking starts agy, and one move asks this several times
      const seen = runtime.agy.status();
      if (seen.state !== 'ready' || Date.now() - seen.at > 30_000) await runtime.agy.account.status(true);
      const { state } = runtime.agy.status();
      if (state === 'not-installed') return 'agy-missing';
      if (state === 'signed-out') return 'agy-signed-out';
      return (await runtime.agy.notice()).needed ? 'agy-notice' : null;
    },
    cameUp: (conversationId) => firstStarts.outcome(conversationId),
    startWhy: (conversationId) => firstStarts.why(conversationId),
    settling: (sessionId) => firstStarts.pending(sessionId),
    unsent: async (rt, ids) => byKind(rt, {
      'claude-code': async () => (await claudeQueues?.unsent(ids)) ?? [],
      native: async () => (await Promise.all(ids.map(async (id) => (await runtime?.nativeHost.unsentOf(id)) ?? []))).flat().map((q) => ({ id: q.id, content: q.text, text: q.text, attachments: [...q.attachments], timestamp: q.at ?? 0 })),
      antigravity: async () => [],
    })(),
    dropUnsent: async (rt, ids, id) => byKind(rt, {
      'claude-code': async () => { await claudeQueues?.dropUnsent(ids, id); },
      native: async () => { for (const s of ids) await runtime?.nativeHost.dropUnsent(s, id); },
      antigravity: async () => {},
    })(),
    watchedWaiting: (chat) => boundRemoteChats()?.waitingOf(chat) ?? [],
    takeInWaiting: async (rt, id, rows) => byKind(rt, {
      'claude-code': async () => { await claudeQueues?.takeIn(id, rows); },
      native: async () => { await runtime?.nativeHost.takeInWaiting(id, rows.map((r) => ({ id: r.id, text: r.text, attachments: r.attachments, at: r.timestamp }))); },
      antigravity: async () => {},
    })(),
    // WHY under the app's own data folder, one folder per chat: a talk-only chat needs a real folder to run in that holds nothing of the person's (never $HOME). The name is a hash, never chat words.
    talkOnlyDir: talkOnlyScratchDir,
    // WHY a fresh read, never the 60 s memory (see signInForTakeover): the answer decides whether a chat may be taken over
    claudeSignIn: async () => { const at = Date.now(); claudeAccount.invalidate(); const s = await claudeAccount.status().catch(() => ({ state: 'unknown' as const })); log('INFO', 'Start', 'sign-in-check', { ms: Date.now() - at }); return signInForTakeover(s); },
    providerOf: (id) => runtime?.nativeHost.providerForSession(id) ?? null,
    // WHY the kept value for Claude Code (review F3): this one is sealed into a take-over and launched on the other device
    modeOf: (id) => (chatOnlyModes.has(id) ? chatOnlyModes.get(id)! : modeTrust.moveMode(id, runtime?.records.facts(id)?.permissionMode ?? null)),
    modelsFor: (rt, cwd) => byKind(rt, { 'claude-code': async () => ({ ...claudeModels(), claudeOwn: claudeOwnNames(await readSettingsLayers(cwd && mayLookAt(cwd) ? cwd : null), process.env) }), native: () => nativeModels(runtime), antigravity: () => antigravityModels(runtime) })(),
    startingFor: (conversationId) => startingConversations.has(conversationId) || sessionManager.listSessions().some((i) => i.status !== 'destroyed' && isClaudeCode(i.provider) && i.resumeSessionId === conversationId),
  }));
  // A window can show a chat another device runs (mesh-remote-chats.ts). Only functions: nothing happens until the mesh test-control route (or a later screen) opens one.
  if (runtime) {
    const remote = new RemoteChats({
      fills: runtime.fills,
      // phones are one more screen of a watched chat (a phone with its own backend has no other)
      phoneView: remoteServer ? PHONE_VIEW : undefined,
      toWindow: (id, channel, args) => { if (id !== PHONE_VIEW) sendToRenderer(webContents.fromId(id), channel, args); else remoteServer?.sendToPhoneViews(phoneMessages(channel, args), args, runtime.fills); },
      isLocalSession: (id) => !!sessionManager.getSession(id), defaultWindowId: () => windowRegistry?.getLeaderId() ?? (remoteServer ? PHONE_VIEW : null),
      // Destin, watching deck W-13: full parity. After /clear the window moves to the chat's new conversation through the same service that opened it.
      watchChat: (host, version) => { const ui = activeMeshUi(); if (!ui) throw new Error('mesh-off'); return ui.watchChat(host, version); },
      log: (line) => log('WARN', 'Mesh', line),
      viewOpened: (sessionId, chatId, provider, instance) => welcomeBackStore?.trackView(sessionId, chatId, provider, instance),
      viewClosed: (sessionId) => welcomeBackStore?.untrackView(sessionId),
      focusTab: (id, sessionId) => {
        const target = webContents.fromId(id);
        if (!target) return;
        target.send(IPC.SESSION_FOCUS_REQUEST, sessionId);
        const shownIn = BrowserWindow.fromWebContents(target);
        if (shownIn) bringForward(shownIn);
      },
      // A chat that moved to another device while this window watched it: show it again where it runs now (mesh-remote-chats.ts repoint).
      // WHY absence means deleted: the Resume list leaves deleted chats out (chat-facts.ts), so a watched chat missing from a list that exists was deleted; `complete` is the chat's own flag. No list (mesh off, one device) = not known.
      // WHY by the chat the VERSION belongs to (not the tab's session id, which is the running device's own and differs from the chat's id for a Claude Code chat): an unknown chat is "not known", never "deleted".
      chatEnded: async (_sessionId, version) => { const ui = activeMeshUi(); const chat = ui?.chatOfVersion(version); if (!ui || !chat) return null; const facts = await ui.chatFacts(chat); if (!facts) return null; const f = facts.find((c) => c.chatId === chat); return !f ? 'deleted' : f.flags?.complete ? 'complete' : null; },
      chatOfVersion: (version) => activeMeshUi()?.chatOfVersion(version) ?? null,
      info: (line) => log('INFO', 'Mesh', line),
      // (a window id that is not a desktop window, e.g. a phone's, counts as shown: nothing is known about it)
      untilVisible: (ids, signal) => new Promise<void>((resolve) => {
        const wins = ids.map((id) => BrowserWindow.fromId(id)).filter((w): w is BrowserWindow => !!w && !w.isDestroyed());
        if (wins.length === 0 || wins.some((w) => w.isVisible() && !w.isMinimized())) { resolve(); return; }
        const done = (): void => { for (const w of wins) { w.removeListener('show', done); w.removeListener('restore', done); w.removeListener('closed', done); } signal.removeEventListener('abort', done); resolve(); };
        for (const w of wins) { w.on('show', done); w.on('restore', done); w.on('closed', done); }
        signal.addEventListener('abort', done, { once: true });
      }),
      reopen: async (version, windowId, replaces) => { const ui = activeMeshUi(); if (!ui) return { ok: false, reason: 'not-available' }; const r = await ui.reopenVersion(version, windowId, replaces); return r.ok ? { ok: true, sessionId: r.sessionId } : { ok: false, reason: r.reason }; },
    });
    bindRemoteChats(remote);
    bindMeshWatcher({ show: async (proxy, o) => { const r = await remote.show(proxy, o); return r.ok ? { ok: true, sessionId: r.sessionId } : r; }, front: (id, w) => remote.front(id, w), close: (id) => remote.close(id), dropCardsOf: (device) => remote.dropCardsOf(device), closeWatchesOf: (chat, focus) => remote.closeWatchesOf(chat, focus),
      // one chat, one name (2026-12-23): a name that arrives from the other devices reaches every open tab of the chat, the ones it runs here and the ones only watching it
      renameTabsOf: (chat, title, how) => {
        remote.renameWatchesOf(chat, title);
        const here = meshHost()?.sessionIdForChat(chat);
        // a tab running here keeps its own automatic name unless the chat had none under this id
        if (here && (how.renamed || how.adopted) && sessionManager.getSession(here)?.name !== title) { sendForSession(here, IPC.SESSION_RENAMED, [here, title]); broadcastRename(here, title); }
      }, endedInto: (w, ended, focus) => { remote.endedInto(w, ended, focus, movedAway.get(ended)); // WHY publish (not a raw broadcast): the one door for a session's phone-side push. everyPhone: a phone that was watching the old tab must hear it whether or not it has opened the new one; `windows` is a no-op because endedInto above already told the window.
      publish(ended, IPC.SESSION_REPLACED, { oldId: ended, newId: focus, chatId: movedAway.get(ended) }, { everyPhone: true, windows: () => undefined }); } });
  }
  // Last: every door a start goes through is bound by now.
  // Not before the app has started the Mesh: only then can a start ask whether the chat runs on another device.
  if (welcomeBackStore) noteReopening(meshBootNoted().then(() => reopenOpenChats(welcomeBackStore, {
    start: (opts) => createSession(null, opts),
    past: async () => listPastSessions(undefined, await nativeHost?.listAsync(), undefined, await runtime?.agy.listSaved()),
    showElsewhere: async (chat) => activeMeshUi()?.openChat(chat, undefined, undefined, undefined, true),
    restoreView: restoreViewWhenLoaded,
  }))
    .catch((cause) => { log('ERROR', 'Reopen', 'the chats open at quit could not be reopened', { error: String(cause) }); return []; }));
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
