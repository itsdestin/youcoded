// create-runtime.ts — builds the assistant's runtime (the "core") with no Electron in reach.
//
// main.ts builds it once and gives the SAME result to the window door and the phone door. Plain Node
// only: host-OS abilities arrive through `platform`. Pinned by tests/create-runtime.test.ts.
import { registerPrefRows, keptIn } from './synced-prefs/bus';
import { namingRow } from './synced-prefs/rows';
import { ownConversation } from './mesh/active';
import type { ToolServices } from './harness/tools/types';
import { createNamingIdentity } from './naming-identity';
import { returnToApp } from './headless/host-bridge';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { hasRealTitle } from '../shared/session-title';
import type { SessionProvider } from '../shared/types';
import { isLocalEndpoint, type ModelBinding } from '../shared/provider-types';
import { ENGINE_PORT } from '../shared/ports';
import { NativeHome } from './native-home';
import { SecretsStore } from './providers/secrets-store';
import { ProviderRegistry, OPENROUTER_BASE_URL } from './providers/provider-registry';
import { OpenRouterHealth } from './providers/openrouter-health';
import { OpenRouterSignIn } from './providers/openrouter-oauth';
import { ClaudeAccount } from './providers/claude-account';
import { UsageService, type SpentBy } from './usage-service';
import type { TranscriptEvent } from '../shared/types';
import type { ChatGptAuth } from './providers/chatgpt-auth';
import { createSessionNamer } from './session-namer';
import { NamingSettings } from './naming-settings';
import { ModelCatalog } from './providers/model-catalog';
import { EngineManager } from './engine/engine-manager';
import { engineHardware } from './models/gpu-detector';
import { ModelManager } from './models/model-manager';
import { SessionStore } from './harness/session-store';
import { NativeSessionHost } from './harness/native-session-host';
import { createSkillCatalog } from './harness/skills/skill-catalog';
import { sessionDiscovery } from './session-discovery';
import { startAdminPassword } from './harness/admin-password-startup';
import { AcceptedHistoryStore } from './harness/accepted-history-store';
import { installFileVersions } from './artifacts/file-versions';
import { recordDeletedFiles } from './artifacts/record-deleted';
import { ImagePreparer } from './harness/image-prepare';
import { IMAGE_CACHE_DIR_NAME } from './harness/image-support';
import { createResizeService } from './image-resize-service';
import { SpecialistCatalog } from './harness/specialists/catalog';
import type { ProfileProviderType } from './harness/capability-profile';
import { helperReasoning, optionsKeyOf } from './harness/reasoning';
import type { ReasoningFacts } from '../shared/reasoning-types';
import { PermissionStore } from './harness/permission-store';
import { StepGuardSettings } from './harness/step-guard-settings';
import { ContextSettingsStore } from './harness/context-settings-store';
import { McpRegistry } from './harness/mcp/mcp-registry';
import { McpManager } from './harness/mcp/mcp-manager';
import { McpConnections } from './harness/mcp/mcp-connections';
import { SearchKeyStore } from './harness/search/search-key-store';
import { SearchService } from './harness/search/search-service';
import { SearchChain } from './harness/search/search-chain';
import { exaBackend } from './harness/search/backends/exa';
import { ddgBackend } from './harness/search/backends/ddg';
import { tavilyBackend } from './harness/search/backends/tavily';
import {
  noteTitleChanged, getConversationStore, getNamingRecord, mutateNamingRecord,
} from './conversations/service';
import { createTitleQueue, mayPublishAutomaticName } from './conversations/naming-store';
import { bindingToPortableModel } from './conversations/portable-model';
import type { PortableModelRef } from './conversations/store-core';
import type { SessionInfo } from '../shared/types';
import type { Platform } from './platform';
import { createSessionState, type SessionState } from './ipc/session-state';
import { holdsWaiting } from './ipc/watched';
import { SessionRecords } from './session-record';
import { setOutsideCommentsModeLookup } from './cc-outside-comments';
import { setBrowserModeLookup } from './assistant-browser/browser-client';
import { AudienceFills } from './audience-fill';
import { mediaServiceFor } from './media/service';
import { hostOs } from './headless/host-bridge';
import { pageToolsService } from './pages/page-tools-native';
import { ReplyAttention, type ScreenDoor, type Unseen } from './reply-attention';
import { createDebouncedJsonWriter } from './debounced-json-writer';
import { AgyManager } from './agy/manager';
import { AgySkillsSync } from './agy/skills-sync';
import { AgyUsageReader } from './agy/usage';
import { AgyReporterPlugin } from './agy/reporter-plugin';
import { AgyReportChannel } from './agy/report-channel';
import { onPluginRegistryChanged } from './claude-code-registry';
import { AgyModelCache, AGY_MODELS_FILE } from './agy/model-cache';
import { AGY_LAST_STATE_FILE } from './agy/last-state';
import { AgyStore } from './agy/store';
import { AgyOrphanGroups, AGY_GROUPS_DIR } from './agy/orphan-groups';
import { log } from './logger';

export interface CreateRuntimeDeps {
  /** The profile folder (Electron's userData in the app). Every private file lives under it. */
  userDataDir: string;
  /** Injected once into the native system prompt (the host cannot import Electron's `app`). */
  appVersion: string;
  /** What only the host OS can do. */
  platform: Platform;
  /** Sign in with ChatGPT account; the kill switch is applied here, not in main.ts. */
  chatgptAuth?: ChatGptAuth | null;
  /** False only for the installed app; absent = a test copy or the phone backend, which may not change the computer's Antigravity sign-in. */
  agyAccountLocked?: boolean;
  /** The session list, read for names only (title checks). Structural so this file needs
   *  no import of session-manager (which pulls in Electron). */
  sessionManager: {
    getSession(id: string): Pick<SessionInfo, 'name' | 'provider'> | undefined | null;
    /** Optional so test fakes need not provide it; the askpass socket repair hooks in here. */
    on?(event: 'session-created', cb: () => void): unknown;
  };
  /** Runs Browser tools in a worker; injected by main.ts (Electron-bound), absent without a Browser. */
  browser?: ToolServices['browser'];
  /** Prints a page to PDF; injected by main.ts (Electron-bound). Absent: no document tool. */
  documents?: ToolServices['documents'];
}

/** The slice of the runtime the phone door (RemoteServer) reads. */
export type RemoteNativeRuntime = Pick<NativeRuntime,
  'nativeHost' | 'agy' | 'providerRegistry' | 'modelCatalog' | 'engineManager' | 'modelManager' | 'searchKeyStore'
  | 'searchService' | 'permissionStore' | 'stepGuardSettings' | 'contextSettings' | 'specialistCatalog'
  | 'chatgptAuth' | 'claudeAccount' | 'openRouterSignIn' | 'resolvePortableModel' | 'mcpConnections'
  // sessionState: artifact channels match a session's files to its conversation through the one id map.
  | 'sessionState'
  // records, fills: the phone fills a screen from the record (session:open), holding its pushes meanwhile.
  | 'records' | 'fills'
  // replyAttention: a phone reports what it shows, as a window does.
  | 'replyAttention'
  // imagePreparer: a phone's picture attachment needs the same shrink-before-send.
  | 'imagePreparer'
  // usage: the usage view's figures (its channels answer the computer's window only).
  | 'usage'>;

type TitleAppliedListener = (desktopId: string, title: string) => void;

/** The parts of "is anybody looking?" only the window layer knows. */
interface ReplyScreens {
  showing(door: ScreenDoor, id: number): boolean;
  buddySession(): string | null;
  chime(): void;
  /** Computer alerts (system-notifications-desktop.ts). */
  ended(sessionId: string, kind: 'reply' | 'note' | 'question'): void;
  moved(): void;
  /** A chat waits unread, or was looked at (read-state-wiring.ts). */
  marked?(sessionId: string, unseen: Unseen): void;
  seen?(sessionId: string): void;
}

export interface NativeRuntime {
  nativeHome: NativeHome;
  permissionStore: PermissionStore;
  stepGuardSettings: StepGuardSettings;
  contextSettings: ContextSettingsStore;
  secretsStore: SecretsStore;
  engineManager: EngineManager;
  /** ChatGPT account with the YOUCODED_CHATGPT=0 kill switch applied (null = feature off). */
  chatgptAuth: ChatGptAuth | null;
  providerRegistry: ProviderRegistry;
  openRouterSignIn: OpenRouterSignIn;
  /** Settings → Connections: what chats' tool connections are made through. */
  mcpConnections: McpConnections;
  modelCatalog: ModelCatalog;
  claudeAccount: ClaudeAccount;
  searchKeyStore: SearchKeyStore;
  searchService: SearchService;
  /** Shrinks pictures too big for the session's model to a cached copy; native:send
   *  awaits it for attachments, and the Read tool reaches it as services.images. */
  imagePreparer: ImagePreparer;
  specialistCatalog: SpecialistCatalog;
  nativeHost: NativeSessionHost;
  /** What was used, by day, provider and model. null on a phone's own backend (the view is desktop only). */
  usage: UsageService | null;
  /** Antigravity (`agy`) chats: no PTY, no native host. Owned here so the computer's door and a phone's reach the same instance. */
  agy: AgyManager;
  modelManager: ModelManager;
  namingSettings: NamingSettings;
  sessionNamer: ReturnType<typeof createSessionNamer>;
  /** One short answer from a chosen model, outside any chat (chat names, ticket rewording). */
  generateOnce: (binding: ModelBinding, prompt: string, timeoutMs: number) => Promise<string>;
  applyAutomaticTitle: (
    desktopId: string, storeId: string, provider: SessionProvider, title: string,
    expectedAutoAt?: string, opening?: boolean,
  ) => Promise<boolean>;
  queueTitle: ReturnType<typeof createTitleQueue>;
  publishNamingMode: () => void;
  resolvePortableModel: (sessionId: string) => Promise<PortableModelRef | null>;
  stampProviderTypes: (rows: SessionInfo[]) => Promise<SessionInfo[]>;
  /** The per-session maps every door shares — ONE copy, owned here. */
  sessionState: SessionState;
  /** The computer's record of each session: epoch, numbered event ring, open asks, live facts (session-record.ts). */
  records: SessionRecords;
  /** Which finished replies nobody has seen yet, and when to chime (reply-attention.ts). */
  replyAttention: ReplyAttention;
  /** What it must ask the window layer. Quiet answers until ipc-handlers.ts / main.ts fill them in. */
  replyScreens: ReplyScreens;
  /** Pushes held for a screen that is being filled with a session (audience-fill.ts). */
  fills: AudienceFills;
  /** A door subscribes to hear an automatic title land (window push + phone push). */
  onTitleApplied(listener: TitleAppliedListener): void;
  /** Runtime half of app quit. Joins native teardown and engine stop for the caller. */
  cleanup(): Promise<void>;
}

export function createRuntime(deps: CreateRuntimeDeps): NativeRuntime {
  const { userDataDir, appVersion, platform, sessionManager } = deps;
  // Not module-level: a second createRuntime (tests) must not share state.
  const sessionState = createSessionState();
  const titleListeners: TitleAppliedListener[] = [];
  const topicDir = path.join(os.homedir(), '.claude', 'topics');
  // Looks through the placeholder names planted on resumed sessions.
  const liveNameForTitleCheck = (desktopId: string): string | undefined =>
    sessionState.provisionalResumeTitles.forTitleCheck(desktopId, sessionManager.getSession(desktopId)?.name);

  // --- Native runtime stack ---
  // NativeHome is the single writer for ~/.youcoded/; API keys stay in encrypted userData,
  // never in that syncable folder.
  const nativeHome = new NativeHome();
  // One store: the permissions handlers read what the host writes through.
  const permissionStore = new PermissionStore(nativeHome);
  const stepGuardSettings = new StepGuardSettings(nativeHome);
  const contextSettings = new ContextSettingsStore(nativeHome);
  const secretsStore = new SecretsStore(userDataDir, platform.secretStorage);
  // The local engine. ENGINE_PORT is shifted in dev so the two apps never share one llama-server.
  const engineManager = new EngineManager(nativeHome, userDataDir, ENGINE_PORT, { hardware: engineHardware });
  // Brings an installed engine up to the pinned version (never a first install); else the
  // on-disk version is served forever and newer models look broken.
  void engineManager.autoUpdateOnLaunch();
  // So the first Settings open does not wait on a drive.
  engineManager.warmFolders();
  // Kill switch YOUCODED_CHATGPT=0: every surface sees null and answers signed-out, but stored
  // tokens are left alone (a fast revert, not a sign-out).
  const chatgptForUi: ChatGptAuth | null = process.env.YOUCODED_CHATGPT !== '0' ? (deps.chatgptAuth ?? null) : null;
  // What OpenRouter last said about this profile's key: kept in userData, not shared ~/.youcoded.
  const openRouterHealth = new OpenRouterHealth({ dir: userDataDir });
  const providerRegistry = new ProviderRegistry(nativeHome, secretsStore, engineManager.registryHook(), chatgptForUi, openRouterHealth);
  // A failed seed write (disk full) must not be an unhandled rejection; list() reads what is there.
  void providerRegistry.init().catch((err) => console.warn('[providers] seeding built-ins failed:', err));
  // So a key that died while idle reads as dead before a send; no request without OpenRouter and a key.
  setTimeout(() => { void providerRegistry.refreshOpenRouter(); }, 5_000).unref?.();
  setInterval(() => { void providerRegistry.refreshOpenRouter(); }, 5 * 60_000).unref?.();
  // The key from sign-in is checked first, and saved only if OpenRouter didn't refuse it.
  const openRouterSignIn = new OpenRouterSignIn({
    openExternal: (url) => platform.openExternal(url),
    // Brings YouCoded back from the phone's browser; a no-op unless the Android app started this backend.
    onBrowserDone: returnToApp,
    acceptKey: async (key, stillWanted) => {
      const check = await providerRegistry.testConnection('openrouter', key);
      // Cancel or the timeout may have landed during the check.
      if (check.verdict !== 'rejected' && stillWanted()) await providerRegistry.setKey('openrouter', key, 'browser');
      return check;
    },
  });
  const modelCatalog = new ModelCatalog(userDataDir, undefined, {
    // Read at resolution time; never mutate budgets of active sessions.
    contextPreferences: () => contextSettings.read(),
    localModels: () => engineManager.catalogModels(),
    // Absent under the kill switch, so the catalog has nothing for 'chatgpt'.
    ...(chatgptForUi ? { chatgptModels: () => chatgptForUi.models() } : {}),
    // A custom endpoint's own /models list is asked with its saved key (model-catalog endpointModels).
    endpointKey: (id) => providerRegistry.endpointKey(id),
    // "Check for new models" also asks the ChatGPT plan for its current list.
    ...(chatgptForUi ? { refreshChatgpt: () => chatgptForUi.refreshModels({ asked: true }) } : {}),
  });
  // One instance for the process: its cache saves repeat `claude auth status` spawns, and a
  // paired browser gets the desktop's real answer.
  const claudeAccount = new ClaudeAccount();
  const searchKeyStore = new SearchKeyStore(nativeHome, secretsStore);
  const searchService = new SearchService(
    new SearchChain(userDataDir),
    searchKeyStore,
    { exa: exaBackend, ddg: ddgBackend, tavily: tavilyBackend },
  );
  // Construction is side-effect-free: servers connect only in acquire(), per session, so an install
  // without mcp.json creates and spawns nothing.
  const mcpRegistry = new McpRegistry(nativeHome, secretsStore);
  const mcpConnections = new McpConnections({ registry: mcpRegistry, secrets: secretsStore, openExternal: (url) => platform.openExternal(url) });
  // Through mcpConnections, so a chat sends the sign-in made on the Connections screen.
  const mcpManager = new McpManager({ registry: mcpRegistry, connectionFactory: (server) => mcpConnections.connectionFor(server) });
  // One instance for the app: its per-source state lets only a changed folder be re-read.
  const specialistCatalog = new SpecialistCatalog({ home: nativeHome });
  // Accepted-history continuation is profile-private: userData, never the syncable NativeHome.
  // The startup sweep drops sidecars whose transcript is gone (nothing else deletes them).
  const acceptedHistory = new AcceptedHistoryStore(userDataDir);
  void acceptedHistory.cleanupOrphans().catch(() => { /* best-effort cleanup */ });
  // Shrunk copies of too-big pictures, in userData. Resize workers are per-job: nothing to stop at quit.
  const imagePreparer = new ImagePreparer(path.join(userDataDir, IMAGE_CACHE_DIR_NAME), createResizeService().resize);
  // Startup sweep: nothing else deletes the copies.
  void imagePreparer.sweepStale().catch(() => { /* best-effort cleanup */ });
  // What the catalogs say about how a model thinks, or null. cacheOnly: read per request and by the
  // picker, never worth a network wait.
  const reasoningFactsFor = async (binding: ModelBinding): Promise<ReasoningFacts | null> => {
    try { return await modelCatalog.reasoningFactsFor(binding, await providerRegistry.list(), { cacheOnly: true }); } catch { return null; }
  };
  const fileVersions = installFileVersions(userDataDir);
  const nativeHost = new NativeSessionHost(
    new SessionStore(nativeHome),
    // Pass the per-turn opts (e.g. serialToolCalls for small local models) straight through.
    (binding, opts) => providerRegistry.languageModel(binding, opts),
    // Context window AND slot count from one call: two closures sharing a reading would let concurrent
    // session starts read each other's. Hosted models report totalSlots: null.
    async (binding, mode) => {
      const providers = await providerRegistry.list();
      const p = providers.find((x) => x.id === binding.providerId);
      if (p?.type === 'local-engine') return engineManager.effectiveContextWindow(binding.modelId);
      // ChatGPT and OpenRouter chats keep their own size (`mode`); without one, the default for new
      // chats applies and is reported back so the host saves it.
      const contextMode = p?.type === 'chatgpt' || p?.type === 'openrouter' ? (mode ?? contextSettings.read()[p.type]) : undefined;
      // Custom endpoint: a session start never waits on its model list; an unknown window is assumed.
      const cacheOnly = p?.type === 'openai-compatible';
      const contextLength = await modelCatalog.contextLengthFor(binding, providers, { cacheOnly, mode: contextMode });
      // For providers/output-cap.ts, same cache rule.
      const maxOutputTokens = await modelCatalog.maxOutputTokensFor(binding, providers, { cacheOnly });
      // A custom endpoint on this computer (Ollama, LM Studio): its unknown window is assumed 32k, not 250k.
      if (p?.type === 'openai-compatible' && p.baseUrl) return { contextLength, totalSlots: null, maxOutputTokens, onThisComputer: isLocalEndpoint(p.baseUrl) };
      return { contextLength, totalSlots: null, maxOutputTokens, contextMode };
    },
    // Picks the CapabilityProfile; null (unknown provider) gets a cloud-safe default.
    async (binding) => {
      const p = (await providerRegistry.list()).find((x) => x.id === binding.providerId);
      return (p?.type as ProfileProviderType) ?? null;
    },
    // What the catalog says the model takes. OpenRouter, the local engine and added services report pictures (same field);
    // unknown is read as no pictures (a wrong yes fails the turn) and yes tools (nearly every model).
    async (binding) => {
      const providers = await providerRegistry.list();
      const p = providers.find((x) => x.id === binding.providerId);
      if (!p) return null;
      const asks = p.type === 'openrouter' || p.type === 'local-engine';
      // An added service's rows carry models.dev's picture flag too.
      const pictures = asks || p.type === 'openai-compatible';
      // `[p]`, not the whole list: get() fetches upstream for any listed provider, and 'openrouter' is
      // enabled by default, so the full list would make an offline local session start wait. The others read
      // only what is already loaded (the window lookup above ran first).
      const models = await modelCatalog.get([p], { cacheOnly: !asks });
      const hit = models.find((m) => m.providerId === binding.providerId && m.id === binding.modelId);
      return { vision: pictures ? hit?.supportsVision : undefined, tools: hit?.supportsTools };
    },
    // Price, from the SAME catalog the picker shows. Local models skip it (the host stamps them
    // `free`); null means no published price, never a guessed zero.
    async (binding) => {
      const providers = await providerRegistry.list();
      const p = providers.find((x) => x.id === binding.providerId);
      if (p?.type === 'local-engine') return null;
      // `[p]` for the same reason as the vision lookup; cacheOnly as for the context window.
      const models = await modelCatalog.get(p ? [p] : [], { cacheOnly: p?.type === 'openai-compatible' });
      const hit = models.find((m) => m.providerId === binding.providerId && m.id === binding.modelId);
      return hit?.pricing ?? null;
    },
    // Remembered "Always allow" rules, and the app version (the host cannot import Electron's `app`).
    permissionStore,
    appVersion,
    // Services handed to every native tool's ToolContext.
    {
      search: searchService,
      // Keeps what Write and Edit replace; a helper's change is listed under the chat that hired it.
      // Return type written out: without it the build's type check sees nativeHost referring to itself.
      fileVersions: {
        keep: (p: string, before: Buffer, sessionId: string, reason?: 'deleted'): Promise<boolean> => fileVersions.keep(p, before, nativeHost.rootChatOf(sessionId), reason),
        recordDeleted: (root: string, files: string[], sessionId: string): Promise<boolean> => recordDeletedFiles(root, nativeHost.rootChatOf(sessionId), files),
      },
      // Its presence attaches the Browser tools (syncBrowserTools).
      ...(deps.browser ? { browser: deps.browser } : {}),
      // The page tools a Claude Code chat has, for chats on the app's own models. No Pages on an iPhone.
      ...(hostOs() === 'ios' ? {} : { pages: pageToolsService(path.join(userDataDir, 'native-page-tools')) }),
      // Its presence attaches MakeDocument (syncDocumentTool).
      ...(deps.documents ? { documents: deps.documents } : {}),
      // Its presence attaches make_picture (syncMediaTools); registerIpcHandlers installs the real runner
      // later, and until then a call answers "not ready".
      ...mediaServiceFor(hostOs()),
      // The Read tool shrinks an over-limit picture before it promises it to the model.
      images: imagePreparer,
      // Read's refusal names the "Add vision" button only when the model's row would show it.
      localVision: async (modelId) => {
        const row = (await engineManager.installedModels()).find((m) => m.id === modelId);
        return row ? { state: row.vision ?? 'none', bytes: row.visionBytes ?? null } : null;
      },
      // toolWiring() makes this into services.models, so ModelSearch and a per-hire model id can confirm real ids.
      modelCatalog: async () => modelCatalog.get(await providerRegistry.list()),
    },
    // Discovery walks skill trees synchronously, so it runs on a worker before a session is built.
    async (cwd) => createSkillCatalog(await sessionDiscovery.skills(cwd), undefined, () => sessionDiscovery.skills(cwd)),
    mcpManager,
    nativeHome, // backs the host's DelegationLedger
    specialistCatalog,
    () => stepGuardSettings.read(),
    // The same continuation-identity method the ChatGPT model uses, so acceptance and resume agree.
    // It throws when signed out; the host then reconstructs as usual.
    { acceptedHistory, continuationIdentityFor: (binding) => providerRegistry.continuationIdentity(binding) },
    // Thinking facts; the chat-title helper below reads the same lookup.
    (binding) => reasoningFactsFor(binding),
    () => stepGuardSettings.readSpendPause(),
    () => stepGuardSettings.readAutoCheck(),
  );
  nativeHost.holdsDelivery = holdsWaiting;

  // Admin-password card wiring and teardown; it always settles the capability session creation awaits.
  const stopAdminPassword = startAdminPassword(nativeHost, platform.resolveAskpassPaths,
    (cb) => { sessionManager.on?.('session-created', cb); });

  // The session's current binding as a portable ref; null (write nothing) without a live binding or
  // known provider, never a guess.
  const resolvePortableModel = async (sessionId: string): Promise<PortableModelRef | null> =>
    bindingToPortableModel(nativeHost.getBinding(sessionId), await providerRegistry.list());

  // One registry read per listing. Returns copies: SessionManager owns the SessionInfo objects.
  const stampProviderTypes = async (rows: SessionInfo[]): Promise<SessionInfo[]> => {
    if (!rows.some((s) => s.provider === 'native')) return rows;
    const providers = await providerRegistry.list();
    return rows.map((s) => {
      if (s.provider !== 'native') return s;
      const ref = bindingToPortableModel(nativeHost.getBinding(s.id), providers);
      return ref ? { ...s, providerType: ref.providerType } : s;
    });
  };

  // Session naming for both lanes: Off, Basic (quote the opening request) or AI (see session-namer.ts).
  const namingSettings = new NamingSettings(nativeHome);
  registerPrefRows(...keptIn(() => namingSettings.file, namingRow(namingSettings)));

  /**
   * One-word mode file read by the Auto-Title hook (which cannot ask the app). It lives under userData
   * and travels by env, not at a fixed path in ~/.claude/topics, so a dev instance cannot change the
   * installed app's setting. Without it the hook uses its own timer.
   */
  const namingModeFile = path.join(userDataDir, 'naming-mode');
  const publishNamingMode = () => {
    try {
      fs.mkdirSync(path.dirname(namingModeFile), { recursive: true });
      fs.writeFileSync(namingModeFile, `${namingSettings.read().mode}\n`);
      process.env.YOUCODED_NAMING_MODE_FILE = namingModeFile;
    } catch { /* best-effort: the hook falls back to its own timer */ }
  };

  // Store identity for a live session, or null when it is not knowable yet.
  // Native ids are identity-mapped into sessionIdMap; a CC session only
  // becomes identifiable once a hook event has told us its Claude id.
  // isNative (in memory), not isNativeSessionId: asked on every streamed event, and the latter walks
  // the whole native sessions folder.
  const namingIdentity = createNamingIdentity({ sessionIdMap: sessionState.sessionIdMap, isLiveNative: (id) => nativeHost.isNative(id), isLiveAgy: (id) => sessionManager.getSession(id)?.provider === 'antigravity' });

  // Serializes title projections with manual renames; not the cross-process sidecar lock.
  const queueTitle = createTitleQueue();

  /**
   * Every generated title goes through here: persist, then paint. Returns false when the user owns the
   * name, so callers don't cache it as applied.
   */
  const applyAutomaticTitle = async (
    desktopId: string, storeId: string, provider: SessionProvider, title: string,
    expectedAutoAt?: string, opening = false,
  ): Promise<boolean> => queueTitle(`${provider}/${storeId}`, async () => {
    const eligible = () => namingSettings.read().mode !== 'off';
    const read = () => getNamingRecord(provider, storeId);
    const hasTitle = async () => {
      const rec = await getConversationStore()?.get(provider, storeId);
      return hasRealTitle(rec?.title, liveNameForTitleCheck(desktopId));
    };
    if (!await mayPublishAutomaticName({ read, hasTitle, name: title, expectedAutoAt, opening, enabled: eligible })) return false;
    let publicationStamp = expectedAutoAt;
    if (publicationStamp === undefined) {
      // The CC hook has not yet written its sidecar. Refuse a newer review
      // that wins the lock after our read rather than rolling it back.
      const before = await read();
      let wrote = false;
      const at = new Date().toISOString();
      const written = await mutateNamingRecord(provider, storeId, (cur) => {
        if (cur.manual || cur.auto !== (before?.auto ?? '') ||
            cur.autoAt !== (before?.autoAt ?? cur.autoAt)) return cur;
        wrote = true;
        return { ...cur, auto: title, autoAt: at };
      });
      if (!written || !wrote) return false;
      publicationStamp = at;
    }
    // Namer writes already took the sidecar lock: calling noteAutomaticTitle again could put an older
    // opening title over a newer AI review.
    if (!await mayPublishAutomaticName({ read, hasTitle, name: title,
      expectedAutoAt: publicationStamp, opening, enabled: eligible })) return false;
    const previousTitle = (await getConversationStore()?.get(provider, storeId))?.title ?? '';
    const result = await noteTitleChanged(storeId, title, provider);
    if (!result.ok) return false;
    if (!await mayPublishAutomaticName({ read, hasTitle: async () => false,
      name: title, expectedAutoAt: publicationStamp, enabled: eligible })) {
      // A rename or Off landed during the await: restore the authoritative name (or the prior one).
      const current = await read();
      const restored = current?.manual || (eligible() ? current?.auto : previousTitle);
      if (restored !== undefined && restored !== title) await noteTitleChanged(storeId, restored, provider);
      return false;
    }
    // Pushing the name to windows and phones is a door job; the core only announces.
    for (const l of titleListeners) l(desktopId, title);
    return true;
  });

  // Bounded by an abort, or a hung call hangs the caller. Nothing is caught: a provider error is the caller's.
  const generateOnce = async (binding: ModelBinding, prompt: string, timeoutMs: number) => {
    const model = await providerRegistry.languageModel(binding);
    // `ai` loads on the first call, to keep launch fast.
    const { generateText } = await import('ai');
    // Lowest thinking the model allows, so it can't spend the short answer's allowance.
    const providers = await providerRegistry.list();
    const providerType = providers.find((x) => x.id === binding.providerId)?.type as ProfileProviderType | undefined;
    const providerOptions = providerType
      ? helperReasoning({ facts: (await reasoningFactsFor(binding)) ?? undefined, provider: providerType, modelId: binding.modelId, optionsKey: optionsKeyOf(model) })
      : {};
    const { text } = await generateText({ model, prompt, abortSignal: AbortSignal.timeout(timeoutMs), ...(Object.keys(providerOptions).length > 0 ? { providerOptions: providerOptions as any } : {}) });
    return text;
  };

  const sessionNamer = createSessionNamer({
    settings: () => namingSettings.read(),
    identify: namingIdentity,
    readNaming: (provider, storeId) => getNamingRecord(provider as SessionProvider, storeId),
    mutateNaming: async (provider, storeId, fn) => {
      const rec = await mutateNamingRecord(provider, storeId, fn);
      // A null store (no managed roots this launch) must not look like a
      // successful write — the namer treats a throw as "skip this reply".
      if (!rec) throw new Error('conversation storage is not available');
      return rec;
    },
    getBinding: (sessionId: string) => nativeHost.getBinding(sessionId),
    isOpen: (sessionId: string) => !!sessionManager.getSession(sessionId),
    // A provider error is the namer's "stay silent, retry" path.
    generate: (binding: ModelBinding, prompt: string) => generateOnce(binding, prompt, 15_000),
    // Claude Code with no chosen naming model: the Auto-Title hook asks its own model, in-session.
    // This file is the request; title-update.sh writes a topic only when it finds one.
    askInSessionModel: (_sessionId: string, storeId: string) => {
      try {
        fs.mkdirSync(topicDir, { recursive: true });
        fs.writeFileSync(path.join(topicDir, `ask-${storeId}`), '');
      } catch { /* best-effort: a missed ask retries at the next review */ }
    },
    // A resumed chat's provisional opening words are not a name to keep, or the review echoes them.
    currentName: (sessionId: string) => sessionState.provisionalResumeTitles.forNamer(sessionId, sessionManager.getSession(sessionId)?.name),
    // Store title wins; the live name covers boot. Both go through the shared placeholder predicate,
    // or 'Resuming…' reads as a real title.
    hasTitle: async (sessionId: string) => {
      const ident = namingIdentity(sessionId);
      if (!ident) return true; // unknown identity: assume named rather than overwrite
      const rec = await getConversationStore()?.get(ident.provider, ident.storeId);
      return hasRealTitle(rec?.title, liveNameForTitleCheck(sessionId));
    },
    publish: async (sessionId: string, name: string, expectedAutoAt: string, opening: boolean) => {
      const ident = namingIdentity(sessionId);
      if (!ident) return;
      await applyAutomaticTitle(sessionId, ident.storeId, ident.provider as SessionProvider, name, expectedAutoAt, opening);
    },
  });

  // Built here so both doors reach the same model manager.
  const modelManager = new ModelManager(nativeHome, engineManager, userDataDir);

  // The record belongs to the core so both doors write one copy. Native queue and mode are read from the
  // host, never copied.
  const records = new SessionRecords();
  const fills = new AudienceFills();
  // In this app's data folder, not ~/.claude: a dev copy and the installed app would erase each other's marks.
  const unseenFile = path.join(userDataDir, 'unseen-replies.json');
  const unseenWriter = createDebouncedJsonWriter({ file: unseenFile, getValue: () => replyAttention.snapshot(), delayMs: 250 });
  const replyScreens: ReplyScreens = { showing: () => false, buddySession: () => null, chime: () => {}, ended: () => {}, moved: () => {} };
  const replyAttention: ReplyAttention = new ReplyAttention({
    conversationOf: (sessionId) => ownConversation(sessionState.sessionIdMap.get(sessionId) ?? sessionId),
    reevaluate: (sessionId) => records.reevaluate(sessionId),
    sessionIds: () => records.sessionIds(),
    screenShowing: (door, id) => replyScreens.showing(door, id),
    buddySession: () => replyScreens.buddySession(),
    chime: () => replyScreens.chime(),
    ended: (sessionId, kind) => replyScreens.ended(sessionId, kind),
    moved: () => replyScreens.moved(),
    marked: (sessionId, unseen) => replyScreens.marked?.(sessionId, unseen),
    seen: (sessionId) => replyScreens.seen?.(sessionId),
    load: async () => {
      const saved = JSON.parse(await fs.promises.readFile(unseenFile, 'utf8')) as { unseen?: Record<string, number> } | null;
      return saved?.unseen && typeof saved.unseen === 'object' ? saved.unseen : {};
    },
    // Nothing is written until the saved file has been read, or an early reply would replace everything in it.
    save: () => { if (replyAttention.snapshot()) unseenWriter.schedule(); },
  });
  records.setReplyJudge(replyAttention);
  // isNative, not isNativeSessionId: read on EVERY event and summary tick, and the latter scans the
  // sessions folder synchronously for non-live ids. Queue and mode exist only for live sessions.
  records.setLiveSource((sessionId) => (nativeHost.isNative(sessionId)
    ? { queued: nativeHost.queuedMessageIds(sessionId), permissionMode: nativeHost.getPermissionMode(sessionId) }
    : null));
  // A chat running without asking has no card answer for an outside Word/Excel request, so the queue
  // reads the mode (claimOutsideApproval).
  setOutsideCommentsModeLookup((sessionId) => records.facts(sessionId)?.permissionMode);
  // The Browser's form-submit ask is skipped only in Full Auto, so it reads the same live mode.
  setBrowserModeLookup((sessionId) => records.facts(sessionId)?.permissionMode);

  // Antigravity shares native's "Always allow" store: one list per project, one place to revoke.
  // Skills sync runs only once someone starts an Antigravity chat, so others' disks are untouched.
  let agyForSkills: AgyManager | null = null;
  const skillsSync = new AgySkillsSync({ resolveAgy: async () => agyForSkills?.findAgy() ?? null, youcodedDir: nativeHome.root, log: (message, data) => log('WARN', 'AGY', message, data) });
  const offRegistry = onPluginRegistryChanged(() => skillsSync.noteSkillsChanged());
  // Same late `agy` lookup: the limits must come from the program the chats run.
  const agyUsage = new AgyUsageReader({ findAgy: async () => agyForSkills?.findAgy() ?? null, log: (message, data) => log('WARN', 'AGY', message, data) });
  // Sub-agent and web-search detail; touches nothing until an Antigravity chat starts.
  const agyReports = new AgyReportChannel(undefined, undefined, (message, data) => log('WARN', 'AGY', message, data));
  const agyReporter = new AgyReporterPlugin({ resolveAgy: async () => agyForSkills?.findAgy() ?? null, youcodedDir: nativeHome.root, homeDir: os.homedir(), log: (message, data) => log('WARN', 'AGY', message, data) });
  // Only AgyStore gets the home folder (it adds `.youcoded`); the rest use nativeHome.root directly.
  const agy = new AgyManager({ accountLocked: deps.agyAccountLocked, dataDir: userDataDir, usage: agyUsage, skills: skillsSync, reporter: { plugin: agyReporter, channel: agyReports }, store: new AgyStore(path.dirname(nativeHome.root)), modelCache: new AgyModelCache(path.join(nativeHome.root, AGY_MODELS_FILE)), lastStateFile: path.join(nativeHome.root, AGY_LAST_STATE_FILE), orphanGroups: new AgyOrphanGroups(path.join(nativeHome.root, AGY_GROUPS_DIR)), log: (message, data) => log('WARN', 'AGY', message, data), rules: { rulesFor: (cwd) => permissionStore.rulesFor(cwd), remember: (cwd, rule) => permissionStore.remember(cwd, rule) },
    // The disk half of "what the assistant was given" is read in the discovery worker.
    context: { scan: (cwd, home, plugins) => sessionDiscovery.agyContext(cwd, home, plugins) } });

  agyForSkills = agy;

  // Crash backstop for `agy` tool children, delayed so it never delays the first screen; signals only
  // groups whose leader is gone.
  setTimeout(() => { void agy.sweepOrphans(); void nativeHost.sweepLinkedOrphans(); }, 5000).unref();

  // Desktop only (card #231: "dont bother with android"), so a phone's backend counts and reads nothing.
  const usage = hostOs() ? null : new UsageService({
    dir: userDataDir,
    claudeProjectsDir: path.join(os.homedir(), '.claude', 'projects'),
    claudeUsageCache: path.join(os.homedir(), '.claude', '.usage-cache.json'),
    chatgpt: () => chatgptForUi,
    agyUsage: () => agy.usageForStatus() ?? null,
    providers: () => providerRegistry.list(),
    openRouterKey: async () => {
      const p = (await providerRegistry.list()).find((x) => x.type === 'openrouter');
      // A refused key shows no balance. One saved before keys were checked has no verdict: the balance
      // request itself answers, and a key OpenRouter will not take gets no figure.
      if (!p?.hasKey || p.health?.verdict === 'rejected') return null;
      const key = await providerRegistry.endpointKey(p.id);
      return key ? { key, baseUrl: p.baseUrl ?? OPENROUTER_BASE_URL } : null;
    },
    catalog: modelCatalog,
  });
  usage?.start();
  nativeHost.on('usage-spent', (event: TranscriptEvent, who: SpentBy) => { void usage?.noteSpent(event, who); });

  return {
    usage,
    nativeHome, permissionStore, stepGuardSettings, contextSettings, secretsStore, engineManager,
    chatgptAuth: chatgptForUi, providerRegistry, openRouterSignIn, mcpConnections, modelCatalog, claudeAccount,
    searchKeyStore, searchService, imagePreparer, specialistCatalog, nativeHost, agy, modelManager, namingSettings,
    sessionNamer, generateOnce, applyAutomaticTitle, queueTitle, publishNamingMode, resolvePortableModel,
    stampProviderTypes, sessionState, records, fills, replyAttention, replyScreens,
    onTitleApplied: (listener) => { titleListeners.push(listener); },
    cleanup: () => {
      usage?.stop();
      openRouterSignIn.dispose();
      mcpConnections.dispose();
      offRegistry();
      skillsSync.dispose();
      agyReports.stop();
      // Quit waits for transcript flush/MCP teardown and engine stop; failures isolated so none skips another.
      const nativeStopped = nativeHost.destroyAll().catch(() => {});
      // Quit must leave no `agy acp` child behind.
      const agyStopped = agy.destroyAll().catch(() => { /* benign: quit proceeds; a chat that would not close is reaped with the app */ });
      stopAdminPassword(); // refuse open password asks; final forget sweep
      // Awaited by the caller: never leave an orphaned llama-server on quit.
      const engineStopped = engineManager.stopAll().catch(() => {});
      sessionState.dispose();
      replyAttention.stop();
      records.setReplyJudge(null); // closing the app is not a reply finishing
      const unseenSaved = unseenWriter.flush();
      records.clear();
      fills.clear();
      return Promise.all([nativeStopped, agyStopped, engineStopped, unseenSaved]).then(() => {});
    },
  };
}
