// The launch steps the computer (main.ts) and the phone backend (headless/headless-boot.ts) share, in the order
// they must run. A step both need goes here; each side passes its own differences in.
import path from 'path';
import { app } from 'electron';
import type { SessionManager } from './session-manager';
import type { HookRelay } from './hook-relay';
import type { LocalSkillProvider } from './skill-provider';
import type { WindowRegistry } from './window-registry';
import type { RemoteServer } from './remote-server';
import type { OutboxBroadcast } from './chatsearch-index/outbox-drain';
import type { ClaudeAccount } from './providers/claude-account';
import { CommandProvider } from './command-provider';
import { startPluginOffSwitch } from './plugin-blocklist';
import { moveToAppHome } from './claude-code-registry';
import { log } from './logger';
import { getPageSharingService } from './pages/sharing/sharing-service';
import { perfMark } from './perf-marks';
import { runInstallHooksChore, runSettingsChores, startLaunchSettingsRetry } from './launch-settings-chores';
import { reconcileMcp } from './mcp-reconciler';
import { seedClaudeFirstRun } from './claude-first-run-seed';
import { startAnnouncementService } from './announcement-service';
import { createAuthStore } from './marketplace-auth-store';
import { registerMarketplaceApiHandlers } from './marketplace-api-handlers';
import { reconcileInstalls } from './install-reconcile';
import { startSocial } from './social-handlers';
import { initArcadeOps } from './arcade-handlers';
import { getDeviceIdentity, getMachineIdentity } from './device-identity';
import { createLeaseClient, sweepExpiredLeases } from './conversations/lease-client';
import { createRequesterTakeover } from './conversations/takeover';
import { ChatGptAuth } from './providers/chatgpt-auth';
import { SecretsStore } from './providers/secrets-store';
import type { Platform } from './platform';
import { activeMeshUi, meshBootNoted, meshLoaded } from './mesh/active';
import { FirstRunManager, markSetupCompleted, setupDownloadPending, setupIsUsable } from './first-run';
import { SyncService } from './sync-service';
import { setSyncService, getSyncConfig } from './sync-state';
import { startSyncSpaces, setSyncSpacesRemoteBroadcaster, setSyncSpacesAuthStore, hubLeaseRequest, setSyncSpacesLeaseEventListener, getManagedRoots, syncSpacesSyncNowAwaited } from './sync-spaces/service';
import { loadSpaceBackupTargets } from './sync-spaces/backup-targets';
import { createGithubClient, setGithubClient } from './github-client';
import { upsertSelf } from './sync-spaces/device-registry';
import { startConversationStore, materializeOne, resumeSweeps, HANDOFF_SYNC_TIMEOUT_MS } from './conversations/service';
import { runSlugRepair } from './conversations/slug-repair';
import { startTagRegistry } from './conversations/tag-registry-service';
import { startChatsearchIndex } from './chatsearch-index/index-service';
import { probeOwnScope } from './own-scope';
import { startOutboxDrain } from './chatsearch-index/outbox-drain';
import { selfDeviceName } from './sync-spaces/device-registry';

export type BootSide = 'Main' | 'Headless';

/** Hook relay wiring and the skill services, built before anything else can start a session. */
export function startCoreServices(sessionManager: SessionManager, hookRelay: HookRelay, skillProvider: LocalSkillProvider): CommandProvider {
  // A deleted socket file would leave new sessions starting forever: re-create it per session.
  sessionManager.on('session-created', () => { void hookRelay.ensureListening(); });
  // Never type /reload-plugins into a live permission or question menu: it would answer the prompt.
  sessionManager.setReloadPluginsGate((sessionId) => hookRelay.hasPendingPermission(sessionId));
  // An ask for a session this app does not own goes back to Claude Code's own prompt (hook-relay.ts).
  hookRelay.setSessionGate((sessionId) => sessionManager.hasSession(sessionId));
  void probeOwnScope(); // chats and commands start outside a scope until this answers
  skillProvider.ensureMigrated();
  // First: everything below reads or writes plugin folders.
  try { moveToAppHome(); } catch (e) { log('ERROR', 'plugin-home', 'could not move plugins to the app folder', { error: String(e) }); }
  // Plugin off-switch: launch and hourly; open chats reload plugins on a change.
  startPluginOffSwitch(skillProvider, () => sessionManager.broadcastReloadPlugins());
  // Order: both write the skills file's `packages` map, so the repair finishes before the install starts.
  void (async () => {
    await skillProvider.repairPackageVersions();
    void skillProvider.ensureBundledPluginsInstalled();
  })();
  const commandProvider = new CommandProvider(
    () => skillProvider.getInstalled(),
    () => sessionManager.listSessions()[0]?.cwd ?? null,
  );
  // WHY also pages: a plugin that carries pages was installed or updated, so the pages that came from it are looked
  // at once more (page-update flags only; nothing is added or deleted).
  skillProvider.addCacheInvalidationListener(() => { commandProvider.invalidateCache(); void getPageSharingService()?.pluginsChanged(); });
  return commandProvider;
}

/** A new computer has no Git (or no internet) when the app starts, so the built-in skills cannot be fetched then.
 *  Fetched again when setup ends, or the whole first session is without them. */
export function installBuiltInsWhenSetupEnds(
  manager: { on(event: 'launch-wizard', listener: () => void): unknown },
  skillProvider: Pick<LocalSkillProvider, 'ensureBundledPluginsInstalled'>,
): void {
  manager.on('launch-wizard', () => { void skillProvider.ensureBundledPluginsInstalled(); });
}

export interface LaunchChoreOptions {
  side: BootSide;
  packaged: boolean;
  /** false in a dev profile: its worktree paths must not be written into the real Claude settings. */
  installHooks: boolean;
  phone?: boolean;
  sessionManager: SessionManager;
  hookRelay: HookRelay;
  /** Computer-only steps that sit between the hook relay and the settings chores. */
  afterHookRelay?: () => void;
}

/** Order is load-bearing: hooks installed, relay listening, old-clone cleanup, settings reconcile, MCP reconcile.
 *  The settings reconcile runs after install-hooks so the app's own relay entries win. Never rejects.
 *  The perfMark names are parsed by the performance lab (youcoded-dev scripts/perf-lab). */
export async function runLaunchChores(o: LaunchChoreOptions): Promise<void> {
  const logFor = (level: 'INFO' | 'WARN' | 'ERROR', msg: string, data?: Record<string, unknown>) => log(level, o.side, msg, data);
  let installLocked = false; // a locked settings.json is retried once in the background, never waited on here
  if (o.installHooks) {
    try {
      const r = await runInstallHooksChore({ version: app.getVersion(), packaged: o.packaged });
      installLocked = r.refused === 'locked';
      if (r.skippedWorktree) logFor('WARN', 'Hook scripts live inside a dev worktree — install-hooks skipped (set YOUCODED_PROFILE when running dev)');
      else {
        if (r.repaired > 0) logFor('WARN', 'Stale hook commands repaired', { count: r.repaired });
        if (r.repairedFile) logFor('WARN', 'Claude settings file was unreadable — backed up and rewritten with the hooks', { backupPath: r.repairedFile.backupPath });
        if (r.refused) logFor('WARN', 'Hook entries not written', { refused: r.refused });
        else logFor('INFO', 'Hooks installed', { copied: r.copied, written: r.written });
      }
    } catch (e) {
      logFor('ERROR', 'Failed to install hooks', { error: String(e) });
    }
  } else {
    logFor('INFO', `Dev profile '${process.env.YOUCODED_PROFILE}' — skipping install-hooks (using built app paths)`);
  }
  perfMark('main:chore:install-hooks:done');

  try {
    await o.hookRelay.start();
  } catch (e) {
    logFor('ERROR', 'Failed to start hook relay', { error: String(e) });
    o.sessionManager.setPipeName(''); // Security: never hand sessions a socket name we could not make private
  }
  perfMark('main:chore:hook-relay:done');

  o.afterHookRelay?.();
  perfMark('main:chore:legacy-cleanup:done');

  try {
    const r = await runSettingsChores(o.phone ? { phone: true } : undefined);
    startLaunchSettingsRetry({ installLocked, choresLocked: r.refused === 'locked' }, logFor, o.phone);
    logFor('INFO', 'Plugin hooks reconciled', r.hooks as unknown as Record<string, unknown>);
    if (r.promptSuggestion.changed) logFor('INFO', 'Prompt suggestion force-disabled', { prior: r.promptSuggestion.prior });
    if (r.retention.changed) logFor('INFO', 'Seeded cleanupPeriodDays default', { effective: r.retention.effective });
    if (r.repaired) logFor('WARN', 'Claude settings file was unreadable — backed up and rewritten', { backupPath: r.repaired.backupPath });
    if (r.refused) logFor('WARN', 'Settings chores not written', { refused: r.refused });
  } catch (e) {
    logFor('ERROR', 'Failed to run settings chores', { error: String(e) });
  }
  perfMark('main:chore:hook-reconcile:done');
  // These two marks measure nothing of their own now; the perf lab's chore table still expects them.
  perfMark('main:chore:prompt-suggestion:done');
  perfMark('main:chore:retention-default:done');
  // The stale-download sweep runs in update-service, after it knows which file is the pending update.
  perfMark('main:chore:stale-downloads:done');

  // Plugin mcp-manifest.json files and the YouCoded MCP registry into ~/.claude.json.
  try {
    const mcp = await reconcileMcp();
    logFor('INFO', 'MCP servers reconciled', mcp as unknown as Record<string, unknown>);
  } catch (e) {
    logFor('ERROR', 'Failed to reconcile MCP servers', { error: String(e) });
  }
  perfMark('main:chore:reconcile-mcp:done');

  // Claude Code's own first-run "Choose a Theme" question means nothing in YouCoded: a new user's is answered for
  // them. Never overwrites an existing choice.
  try {
    logFor('INFO', 'Claude Code first-run theme seed', { result: await seedClaudeFirstRun() });
  } catch (e) {
    logFor('ERROR', 'Failed to seed Claude Code first-run answers', { error: String(e) });
  }
}

export function startAnnouncements(side: BootSide): void {
  try { startAnnouncementService(); }
  catch (e) { log('ERROR', side, 'Failed to start announcement service', { error: String(e) }); }
}

/** Sign-in token store and everything that shares it: marketplace, social, arcade. The token stays in this process. */
export function startAccountServices(userData: string, skillProvider: LocalSkillProvider, windowRegistry: WindowRegistry, remoteServer: RemoteServer) {
  const authStore = createAuthStore(userData);
  registerMarketplaceApiHandlers(authStore, skillProvider);
  void reconcileInstalls(authStore, skillProvider); // never awaited: bookkeeping must not delay startup
  startSocial(authStore, windowRegistry, remoteServer);
  initArcadeOps(authStore);
  return authStore;
}

/** The conversation-lease client, the requester-side takeover, and this install's and machine's identities.
 *  `machineDir` is the BUILT app's userData, so a dev profile reads the machine's real id instead of minting one. */
export function createConversationLeases(userData: string, machineDir: string) {
  const deviceIdentity = getDeviceIdentity(userData);
  const machineIdentity = getMachineIdentity(machineDir); // null = no durable id: register nothing
  // Filled in by registerIpcHandlers, which owns the desktop-to-Claude id map the holder side needs.
  const holderTakeoverRef: { fn: (sessionId: string, from?: { deviceId: string; device: string }, transferNonce?: string) => void } = { fn: () => {} };
  // Lease files live in userData, never a sync space (a heartbeat there bloats the repo with commits). A peer's
  // lease is then invisible while the hub is down, which is fine: a lease only warns.
  const leaseDir = path.join(userData, 'Leases');
  const leaseClient = createLeaseClient({
    deviceId: deviceIdentity.id,
    deviceName: selfDeviceName(),
    leaseDir: () => leaseDir,
    hubRequest: hubLeaseRequest,
    onTakeoverRequest: (sid, from, transferNonce) => holderTakeoverRef.fn(sid, from, transferNonce),
  });
  // Nothing else deletes the leases a crash or force-quit leaves behind.
  try { sweepExpiredLeases(leaseDir); } catch { /* benign: expired leases are swept next launch */ }
  // "Held by us" is decided by the per-install deviceId, never a hostname two installs can share.
  const requester = createRequesterTakeover({
    leaseClient,
    // Waits for the push to land, since the requester pulls the holder's final turn next; bounded for slow networks.
    syncNow: () => syncSpacesSyncNowAwaited('personal', HANDOFF_SYNC_TIMEOUT_MS),
    materializeOne: (id) => materializeOne(id),
    forceAcquire: (id) => hubLeaseRequest('force-acquire', id, deviceIdentity.id),
    delay: (ms) => new Promise((r) => setTimeout(r, ms)),
  });
  return {
    leaseClient,
    machineIdentity,
    /** registerIpcHandlers' lease argument. */
    wiring: {
      client: leaseClient,
      setHolderTakeover: (fn: typeof holderTakeoverRef.fn) => { holderTakeoverRef.fn = fn; },
      requester,
      deviceId: deviceIdentity.id,
      machineId: machineIdentity?.id ?? '',
    },
  };
}

/** The ChatGPT account object. YOUCODED_CHATGPT=0 turns the feature off; the object still exists because the
 *  launch check reads the account file through it. */
export function createChatGptAuth(o: { userData: string; secretStorage: Platform['secretStorage']; openExternal: (url: string) => Promise<void>; onSignedIn?: () => void }) {
  const chatgptEnabled = process.env.YOUCODED_CHATGPT !== '0';
  const chatgptAuth = new ChatGptAuth({
    userDataDir: o.userData,
    secrets: new SecretsStore(o.userData, o.secretStorage),
    appVersion: app.getVersion(),
    openExternal: o.openExternal,
    ...(o.onSignedIn ? { onSignedIn: o.onSignedIn } : {}),
    // Data loss: the usage poll refreshes the token and a rejected refresh deletes the saved sign-in, so turning
    // the feature off must stop the poll or it signs people out.
    pollUsage: chatgptEnabled,
    // OpenAI's official route is built in but off until the Codex route breaks (chatgpt-route-watch.yml).
    route: process.env.YOUCODED_CHATGPT_ROUTE === 'official' ? 'official' : 'codex',
  });
  return { chatgptAuth, chatgptEnabled };
}

/** The sign-in check for an install that finished setup: asked once, at launch (`askNow`) or on the first
 *  first-run:state call. If nothing can start a session, the wizard reopens at its sign-in step. */
async function pairedWithDevices(): Promise<boolean> {
  await meshBootNoted(); await meshLoaded();
  return activeMeshUi()?.pairedWithOthers() ?? false;
}

export function createLateFirstRun(o: {
  side: BootSide;
  chatgptAuth: ChatGptAuth;
  hasUsableProvider: () => Promise<boolean>;
  antigravitySignedInLastTime: () => Promise<boolean>;
  /** The app's one Claude sign-in reader: its cache saves the screens a second `claude auth status`. */
  claudeAccount: Pick<ClaudeAccount, 'status' | 'invalidate'>;
  /** Start now, so the check runs while the window loads instead of after it asks. */
  askNow?: boolean;
  /** Wires a reopened wizard's events to this side's screens. */
  onReopened: (manager: FirstRunManager) => void;
}) {
  let manager: FirstRunManager | null = null;
  let check: Promise<unknown> | null = null; // shared, so two first calls do not register two wizards
  const getState = (): unknown => {
    if (manager) { try { return manager.getState(); } catch { return { currentStep: 'COMPLETE' }; } }
    check ??= (async () => {
      try {
        // Order is load-bearing: local reads first, the `claude auth status` spawn last. ChatGPT is asked directly,
        // not through the provider list, so the kill switch cannot lock a ChatGPT-only install out.
        const { detectAuth } = await import('./prerequisite-installer');
        const usable = await setupIsUsable({
          isSignedIn: () => o.chatgptAuth.isSignedIn(),
          hasUsableProvider: o.hasUsableProvider,
          setupDownloadPending,
          antigravitySignedInLastTime: o.antigravitySignedInLastTime,
          pairedWithDevices,
          // Only a clear "signed in" is taken from the shared reader; anything else is forgotten and asked the longer
          // way, or a reopened wizard's sign-in would still read "signed out" in the model picker for a minute.
          detectAuth: async () => {
            if ((await o.claudeAccount.status()).state === 'signed-in') return { installed: true };
            o.claudeAccount.invalidate();
            return detectAuth();
          },
        });
        if (usable) return { currentStep: 'COMPLETE' };
        log('WARN', o.side, 'Setup complete but auth missing — showing auth screen');
        // Data loss: forceStep() saves AUTHENTICATE over COMPLETE. Without this flag, closing the window unsigned
        // makes the next launch treat a months-old install as new and re-run the installers.
        await markSetupCompleted();
        manager = new FirstRunManager();
        manager.forceStep('AUTHENTICATE', { reopened: true });
        o.onReopened(manager);
        return manager.getState();
      } catch {
        return { currentStep: 'COMPLETE' }; // cannot check: do not block
      }
    })();
    return check;
  };
  if (o.askNow) void getState(); // never rejects
  return { getManager: () => manager, getState };
}

export interface BackgroundServiceOptions {
  side: BootSide;
  userData: string;
  safeStorage: Parameters<typeof createGithubClient>[0]['safeStorage'];
  authStore: ReturnType<typeof createAuthStore>;
  leaseClient: ReturnType<typeof createLeaseClient>;
  machineId: string | null;
  /** What the device list shows this device as. */
  devicePlatform: string;
  remoteServer: RemoteServer;
  outboxBroadcast: OutboxBroadcast;
}

/** Everything started once the screen exists: sync, sync spaces, the device row, conversations, search. */
export function startBackgroundServices(o: BackgroundServiceOptions): void {
  const syncService = new SyncService();
  setSyncService(syncService);
  syncService.start().catch((e) => log('ERROR', o.side, 'SyncService start failed', { error: String(e) }));

  // Must be registered before startSyncSpaces: provisioning and the transport's credentials read it.
  setGithubClient(createGithubClient({ storageDir: o.userData, safeStorage: o.safeStorage, log: (m) => log('INFO', 'GithubClient', m) }));

  // Both before startSyncSpaces: engine events from the first reconcile must reach connected phones, and a sync
  // enabled at boot needs the token (read per connect, so signing in or out needs no restart).
  setSyncSpacesRemoteBroadcaster((e) => o.remoteServer.broadcast({ type: 'syncspaces:event', payload: e }));
  setSyncSpacesAuthStore(o.authStore);
  // 'taken' means a peer forced the lease: interrupt and flush now or the in-flight turn is lost. The peer
  // can still pull a copy from before the flush.
  setSyncSpacesLeaseEventListener((ev) => {
    if (ev.kind === 'takeover-request' || ev.kind === 'taken') o.leaseClient.handleTakeoverRequest(ev.sessionId, ev.from, ev.transferNonce, ev.senderDeviceId);
  });
  // Dated backups use the legacy backend settings; paused destinations are left out.
  startSyncSpaces(async () => loadSpaceBackupTargets(getSyncConfig), (m) => log('INFO', 'SyncSpaces', m), o.machineId)
    .catch((e) => log('ERROR', o.side, 'SyncSpaces start failed', { error: String(e) }));

  // The device row is keyed by MACHINE id, never the per-install one (every dev profile would add a row), and an
  // id that will not survive the next launch registers nothing.
  try {
    const personalRoot = getManagedRoots()?.personalRoot;
    if (personalRoot && o.machineId) void upsertSelf(personalRoot, { id: o.machineId, platform: o.devicePlatform }).catch(() => { /* benign: the next launch registers it */ });
    else if (personalRoot) log('INFO', o.side, 'Device registry: no durable machine identity — skipping self-registration');
  } catch { /* benign: sync not configured */ }

  // Order: after startSyncSpaces, which creates the managed folders before its first await. Sweeps stay paused
  // until the slug repair ends (racing it resurrects records every launch), and always resume.
  perfMark('bg:conversation-store:start');
  startConversationStore({ pauseSweeps: true })
    .then(() => { perfMark('bg:slug-repair:start'); return runSlugRepair(); })
    .catch((e) => log('ERROR', o.side, 'ConversationStore start / slug repair failed', { error: String(e) }))
    .finally(() => { perfMark('bg:slug-repair:done'); resumeSweeps(); });

  startTagRegistry();
  startChatsearchIndex(); // after the store and tags: the index copies both
  startOutboxDrain(o.outboxBroadcast); // after the index: what it applies rebuilds the index
}
