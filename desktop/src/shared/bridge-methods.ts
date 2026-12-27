// The window.claude requests that are the same on every screen, written once. preload.ts (the computer) and
// remote-shim.ts (phone and browser) each hand in how a request travels and add the members where they differ.
// Runtime imports must stay tiny: this file is compiled into the sandboxed preload.
import type { EngineSpeedSettings } from './engine-types';
import type { ChannelTypes } from './backend-contract';
import type { SessionEnd } from './session-channel-types';
import { COMPACT_CONTROL_TIMEOUT_MS } from './claude-control-types';
import type { AuthStartResponse, AuthPollResponse } from '../renderer/state/marketplace-api-client';
import type { MarketplaceUser } from '../main/marketplace-auth-store';
import type { ApiResult } from '../main/marketplace-api-handlers';
import type { ReopenEntry, PerformanceConfigSnapshot, SessionMetaResult } from './types';
import type { ClaudeAccountStatus } from './claude-account-types';
import type { AgyAccountStatus } from './agy-account-types';
import type { AgyReporterResult, AgyReporterStatus } from './agy-notice';
type ChangelogIpcResult = import('./update-install-types').UpdateChangelogResult;

type Channel = keyof ChannelTypes;
export type Req<N extends Channel> = ChannelTypes[N]['request'];
/** One request and its answer. `opts` is how long to wait over a network; the computer's own windows ignore it. */
type Call = <N extends Channel>(channel: N, payload?: Req<N>, opts?: { timeoutMs?: number }) => Promise<ChannelTypes[N]['response']>;
export interface BridgeWire {
  call: (channel: string, payload?: any, opts?: { timeoutMs?: number }) => Promise<any>;
}

/** Downloads and unpacks, so it may outlast the ordinary wait by minutes. */
const INSTALL_TIMEOUT_MS = 5 * 60_000;
const INSTALL = { timeoutMs: INSTALL_TIMEOUT_MS };
// WHY longer for a chat move: the computer waits for the other device to say the chat really started there, up to 75 s past its usual tries (main/mesh/move-chat.ts)
const MOVE = { timeoutMs: 120_000 };

export function bridgeMethods(wire: BridgeWire) {
  const call = wire.call as Call;
  return {
    // The Mesh's screen calls that are the same on a computer and a phone. Each side adds the rest itself.
    mesh: {
      addOpen: () => call('mesh:add-open'),
      addClose: () => call('mesh:add-close'),
      addDecide: (approve: boolean, question?: { id: string; number: string }) => call('mesh:add-decide', { approve, id: question?.id, number: question?.number }),
      join: (code: string) => call('mesh:join', { code }),
      joinDecide: (approve: boolean, number?: string) => call('mesh:join-decide', { approve, number }),
      joinCancel: () => call('mesh:join-cancel'),
      removePreview: (device: string) => call('mesh:remove-preview', { device }),
      remove: (devices: string[]) => call('mesh:remove', { devices }),
      staleAnswer: (device: string, remove: boolean) => call('mesh:stale-answer', { device, remove }),
      ackNotices: (keys: string[]) => call('mesh:notices-ack', { keys }),
      openChat: (chatId: string, look?: boolean) => call('mesh:open-chat', look === true ? { chatId, look: true } : { chatId }),
      cancelOpenChat: (chatId: string) => call('mesh:cancel-open-chat', { chatId }),
      continueHere: (req: Req<'mesh:continue-here'>) => call('mesh:continue-here', req, MOVE),
      unsent: (req: Req<'mesh:unsent'>) => call('mesh:unsent', req, MOVE),
      resumeSecondVersion: (chatId: string, version: string, pick?: { model?: string; binding?: { providerId: string; modelId: string } }) => call('mesh:resume-second-version', { chatId, version, ...(pick?.model ? { model: pick.model } : {}), ...(pick?.binding ? { binding: pick.binding } : {}) }, MOVE),
      deleteSecondVersion: (chatId: string, version: string) => call('mesh:delete-second-version', { chatId, version }, MOVE),
      moveFacts: (req: Req<'mesh:move-facts'>) => call('mesh:move-facts', req),
      moveChat: (req: Req<'mesh:move-chat'>) => call('mesh:move-chat', req, MOVE),
      cancelMove: (req: Req<'mesh:cancel-move'>) => call('mesh:cancel-move', req),
      visitRecord: (chatId: string) => call('mesh:visit-record', { chatId }),
      visitTryAgain: (chatId: string) => call('mesh:visit-try-again', { chatId }, MOVE),
      visitStarted: (chatId: string) => call('mesh:visit-started', { chatId }, MOVE),
      visitSendBack: (chatId: string) => call('mesh:visit-send-back', { chatId }, MOVE),
      newChatOffer: (device: string) => call('mesh:new-chat-offer', { device }),
      startChatOn: (req: Req<'mesh:new-chat-start'>) => call('mesh:new-chat-start', req, MOVE),
      uploadAttachment: (request: unknown) => call('mesh:upload-attachment', request as Req<'mesh:upload-attachment'>),
      watchCall: (sessionId: string, name: string, payload?: unknown) => call('mesh:watch-call', { sessionId, name, payload }),
      watchTerminal: (req: { sessionId: string; on: boolean; since: number | null; cols?: number }) => call('mesh:watch-terminal', req),
      fetchProjectFacts: (req: Req<'mesh:fetch-project-facts'>) => call('mesh:fetch-project-facts', req),
      otherProjects: () => call('mesh:other-projects', {}),
      fetchProjectActive: () => call('mesh:fetch-project-active', {}),
      fetchProject: (req: Req<'mesh:fetch-project'>) => call('mesh:fetch-project', req),
      cancelFetchProject: (req: Req<'mesh:fetch-project-cancel'>) => call('mesh:fetch-project-cancel', req),
      noteSwitched: () => call('mesh:note-switched', {}),
      syncProblems: () => call('mesh:sync-problems', {}),
      resetupProject: (req: Req<'mesh:resetup-project'>) => call('mesh:resetup-project', req),
      renameForWindows: (req: Req<'mesh:rename-for-windows'>) => call('mesh:rename-for-windows', req),
      locateProject: (req: Req<'mesh:locate-project'>) => call('mesh:locate-project', req),
      restoreFromBackup: (req: Req<'mesh:restore-from-backup'>) => call('mesh:restore-from-backup', req),
      backupNow: () => call('mesh:backup-now', {}),
      trashRestore: (ids: string[]) => call('mesh:trash-restore', { ids }),
      trashRestoreAll: () => call('mesh:trash-restore-all', {}),
      batteryExemptionRequest: () => call('mesh:battery-exemption-request', {}),
      setBatteryAskShown: (shown: boolean) => call('mesh:battery-ask-shown-set', { shown }),
      directSet: (enabled: boolean) => call('mesh:direct-set', { enabled }),
      setCloudCaching: (on: boolean) => call('mesh:set-cloud-caching', { on }),
      setKeepOldChats: (on: boolean) => call('mesh:set-keep-old-chats', { on }),
      renameDevice: (name: string) => call('mesh:rename-device', { name }),
      makeSuperHost: () => call('mesh:make-super-host'),
      removeSuperHost: () => call('mesh:remove-super-host'),
      setDirectAskShown: (shown: boolean) => call('mesh:direct-ask-shown-set', { shown }),
    },
    sessionNaming: {
      get: () => call('session-naming:get'),
      title: (sessionId: string, fallback: string) => call('session-naming:title', { sessionId, fallback }),
    },
    session: {
      handoff: {
        begin: (conversationId: string, provider: 'claude' | 'native', create?: import('./types').HandoffCreateParams): Promise<import('./types').HandoffAttemptResult> => call('handoff:begin', { conversationId, provider, create }),
        status: (id: string): Promise<import('./types').HandoffAttemptResult> => call('handoff:status', { id }),
        wait: (id: string): Promise<import('./types').HandoffAttemptResult> => call('handoff:wait', { id }),
        retry: (id: string): Promise<import('./types').HandoffAttemptResult> => call('handoff:retry', { id }),
        savedCopy: (id: string, consent: boolean): Promise<import('./types').HandoffAttemptResult> => call('handoff:saved-copy', { id, consent }),
        // Force is separate from saved-copy consent and names the exact holder shown to the user.
        force: (id: string, consent: boolean, expectedHolderId: string): Promise<import('./types').HandoffAttemptResult> => call('handoff:force', { id, consent, expectedHolderId }),
        cancel: (id: string): Promise<import('./types').HandoffAttemptResult> => call('handoff:cancel', { id }),
      },
      peerTitles: (): Promise<Record<string, string>> => call('session:peer-titles'),
      stopWorkflow: (sessionId: string, name?: string) => call('session:workflow-stop', { sessionId, name }),
      limitResume: (sessionId: string, action: Req<'session:limit-resume'>['action']) => call('session:limit-resume', { sessionId, action }),
      // Only `userClose` tells the person's other devices; the rest are plain local teardowns (SessionEnd).
      destroy: (sessionId: string, what: SessionEnd) => {
        const w = what as { userClose?: boolean; only?: 'view' | 'running' } | undefined; // tolerant at run time
        return call('session:destroy', { sessionId, userClose: w?.userClose === true, only: w?.only });
      },
      // One device at a time answers a menu; the lock lives in main (menu-answer-lock.ts), shared with the remote host.
      menuLock: (sessionId: string, holder: string, action: 'acquire' | 'release'): Promise<boolean> => call('session:menu-lock', { sessionId, holder, action }),
      // A device watching a chat sends its pick for a waiting question to the device that runs it.
      promptAnswer: (sessionId: string, request: Req<'prompt:answer'>['request']) => call('prompt:answer', { sessionId, request }),
      // Will resuming this Claude Code chat skip permissions, with the switch left alone?
      resumeMode: (req: Req<'session:resume-mode'>) => call('session:resume-mode', req),
      // includeOpen: also list the chats open now, marked `open` (a page's chat list; a Resume search).
      browse: (opts?: { includeOpen?: boolean }) => call('session:browse', opts?.includeOpen ? { includeOpen: true } : undefined),
      switch: (sessionId: string) => call('session:switch', { sessionId }),
      // Flags, tags and notes persist in conversation-index.json and sync with it.
      setFlag: (sessionId: string, flag: string, value: boolean) => call('session:set-flag', { sessionId, flag, value }),
      setTag: (sessionId: string, tagId: string, value: boolean) => call('session:set-tag', { sessionId, tagId, value }),
      setNote: (sessionId: string, note: string) => call('session:set-note', { sessionId, note }),
      reopenList: (): Promise<ReopenEntry[]> => call('session:reopen-list'),
      forgetReopen: (ids: string[]): Promise<{ ok: boolean }> => call('session:forget-reopen', { ids }),
      getMeta: (sessionId: string): Promise<SessionMetaResult> => call('session:get-meta', { sessionId }),
      terminalPrograms: (): Promise<Array<{ id: string; name: string }>> => call('session:terminal-programs'),
      // Longer than the usual 30s for a phone or browser: a long chat takes a while to read and send.
      exportDocument: (request: Req<'session:export-document'>) => call('session:export-document', request, { timeoutMs: 120_000 }),
    },
    tags: {
      list: () => call('tags:list'),
      create: (label: string, color: string) => call('tags:create', { label, color }),
      update: (id: string, patch: Req<'tags:update'>['patch']) => call('tags:update', { id, patch }),
      delete: (id: string) => call('tags:delete', { id }),
    },
    skills: {
      list: () => call('skills:list'),
      listMarketplace: (filters?: Req<'skills:list-marketplace'>) => call('skills:list-marketplace', filters),
      search: (query: string) => call('skills:search', { query }),
      install: (id: string, part?: string) => call('skills:install', { id, part }, INSTALL),
      createOwn: (id: string, name: string) => call('skills:create-own', { id, name }, INSTALL),
      uninstall: (id: string) => call('skills:uninstall', { id }),
      getFavorites: (): Promise<string[]> => call('skills:get-favorites'),
      setFavorite: (id: string, favorited: boolean): Promise<void> => call('skills:set-favorite', { id, favorited }),
      getChips: () => call('skills:get-chips'),
      setChips: (chips: Req<'skills:set-chips'>['chips']): Promise<void> => call('skills:set-chips', { chips }),
      publish: (id: string) => call('skills:publish', { id }),
      getCuratedDefaults: (): Promise<string[]> => call('skills:get-curated-defaults'),
      getFeatured: () => call('skills:get-featured'),
      updates: () => call('skills:updates'),
      getLists: () => call('skills:get-lists'),
      setList: (name: string, ids: string[] | null) => call('skills:set-list', { name, ids }),
      update: (id: string, confirmed?: boolean) => call('skills:update', { id, confirmed }, INSTALL),
    },
    commands: {
      list: () => call('commands:list'),
    },
    marketplace: {
      getPackages: () => call('marketplace:get-packages'),
      readComponent: (args: { pluginId: string; kind: 'skill' | 'command' | 'agent'; name: string }) => call('marketplace:read-component', args),
    },
    integrations: {
      list: () => call('integrations:list'),
      install: (slug: string) => call('integrations:install', { slug }),
      uninstall: (slug: string) => call('integrations:uninstall', { slug }),
      status: (slug: string) => call('integrations:status', { slug }),
      configure: (slug: string, settings: Req<'integrations:configure'>['settings']) => call('integrations:configure', { slug, settings }),
      connect: (slug: string) => call('integrations:connect', { slug }),
    },
    account: {
      start: (): Promise<ApiResult<AuthStartResponse>> => call('account:start'),
      poll: (deviceCode: string): Promise<ApiResult<AuthPollResponse>> => call('account:poll', { deviceCode }),
      signedIn: (): Promise<boolean> => call('account:signed-in'),
      user: (): Promise<MarketplaceUser | null> => call('account:user'),
      // A round-trip for a fresh profile; null when signed out (a 401 clears it). Not wrapped in ApiResult.
      refresh: (): Promise<MarketplaceUser | null> => call('account:refresh'),
      signOut: (): Promise<void> => call('account:sign-out'),
      signOutAll: (): Promise<ApiResult<void>> => call('account:sign-out-all'),
      updateProfile: (displayName: string): Promise<ApiResult<{ display_name: string }>> => call('account:update-profile', { displayName }),
      setHandle: (handle: string): Promise<ApiResult<{ handle: string }>> => call('account:set-handle', { handle }),
      deleteAccount: (): Promise<ApiResult<void>> => call('account:delete'),
      // Resolves { path }, { canceled: true } or { ok:false, status, error }. The save dialog opens on the computer.
      exportData: (): Promise<{ path: string } | { canceled: true } | { ok: false; status: number; error: string }> => call('account:export'),
    },
    social: {
      lookupHandle: (handle: string): Promise<ApiResult<unknown>> => call('social:lookup-handle', { handle }),
      sendRequest: (handle: string): Promise<ApiResult<unknown>> => call('social:send-request', { handle }),
      listRequests: (): Promise<ApiResult<unknown>> => call('social:list-requests'),
      acceptRequest: (id: string): Promise<ApiResult<unknown>> => call('social:accept-request', { id }),
      declineRequest: (id: string): Promise<ApiResult<unknown>> => call('social:decline-request', { id }),
      cancelRequest: (id: string): Promise<ApiResult<unknown>> => call('social:cancel-request', { id }),
      listFriends: (): Promise<ApiResult<unknown>> => call('social:list-friends'),
      unfriend: (userId: string): Promise<ApiResult<unknown>> => call('social:unfriend', { userId }),
      block: (userId: string): Promise<ApiResult<unknown>> => call('social:block', { userId }),
      unblock: (userId: string): Promise<ApiResult<unknown>> => call('social:unblock', { userId }),
      listBlocks: (): Promise<ApiResult<unknown>> => call('social:list-blocks'),
      // Presence data arrives through onPresenceEvent. A send with no socket answers { ok:false } rather than dropping silently.
      presenceConnect: (opts?: { hidden?: boolean }): Promise<{ ok: true }> => call('social:presence-connect', opts ?? {}),
      presenceDisconnect: (): Promise<{ ok: true }> => call('social:presence-disconnect'),
      presenceSend: (message: Record<string, unknown>): Promise<{ ok: true } | { ok: false; status: number; message: string }> => call('social:presence-send', { message }),
    },
    marketplaceApi: {
      install: (pluginId: string): Promise<ApiResult<void>> => call('marketplace:install', { pluginId }, INSTALL),
      likeTheme: (themeId: string): Promise<ApiResult<{ liked: boolean }>> => call('marketplace:theme:like', { themeId }),
      // WHY flat: the host reads payload.plugin_id, not payload.input.plugin_id.
      thumb: (input: { plugin_id: string; value: 'up' | 'down' | null }): Promise<ApiResult<{ vote: 'up' | 'down' | null; thumbs_up: number; thumbs_down: number }>> => call('marketplace:thumb', input),
      // WHY an object: the host reads payload.plugin_id; a bare string reaches it as an empty id.
      myThumb: (pluginId: string): Promise<ApiResult<{ vote: 'up' | 'down' | null; thumbs_up: number; thumbs_down: number }>> => call('marketplace:thumb:get', { plugin_id: pluginId }),
      comment: (input: { plugin_id: string; text: string }): Promise<ApiResult<{ id: string; hidden: boolean }>> => call('marketplace:comment', input),
      reportItem: (input: { item_kind: 'plugin' | 'theme'; item_id: string; reason?: string }): Promise<ApiResult<void>> => call('marketplace:report-item', input),
    },
    update: {
      changelog: (opts: { forceRefresh: boolean }): Promise<ChangelogIpcResult> => call('update:changelog', opts),
      // A host setting, so a paired phone reads and writes the computer's. Android's own backend answers unsupported.
      getBetaChannel: (): Promise<import('./update-install-types').UpdateBetaChannelState> => call('update:get-beta-channel'),
      setBetaChannel: (enabled: boolean): Promise<import('./update-install-types').UpdateBetaChannelState> => call('update:set-beta-channel', { enabled }),
      // A host setting too; {supported:false} where there is no in-app updater.
      getAutoInstall: (): Promise<import('./update-install-types').UpdateAutoInstallState> => call('update:get-auto-install'),
      setAutoInstall: (enabled: boolean): Promise<import('./update-install-types').UpdateAutoInstallState> => call('update:set-auto-install', { enabled }),
    },
    remote: {
      getConfig: () => call('remote:get-config'),
      setPassword: (password: string) => call('remote:set-password', password),
      setConfig: (updates: { enabled?: boolean }) => call('remote:set-config', updates),
      detectTailscale: () => call('remote:detect-tailscale'),
      getClientCount: () => call('remote:get-client-count'),
      getStatus: () => call('remote:status'),
      devices: {
        rename: (deviceId: string, name: string) => call('remote:devices:rename', { deviceId, name }),
        unpair: (deviceId: string) => call('remote:devices:unpair', { deviceId }),
      },
    },
    model: {
      getPreference: (): Promise<string> => call('model:get-preference'),
      setPreference: (model: string): Promise<boolean> => call('model:set-preference', { model }),
      readLastModel: (transcriptPath: string): Promise<string | null> => call('model:read-last', { transcriptPath }),
    },
    appearance: {
      get: (): Promise<{ theme?: string; themeCycle?: string[]; reducedEffects?: boolean; showTimestamps?: boolean; lookOverrides?: Record<string, unknown>; themeSync?: boolean } | null> => call('appearance:get'),
      // Any appearance prefs (lookOverrides holds the person's look choices, themes/look-overrides.ts).
      set: (prefs: { theme?: string; themeCycle?: string[]; reducedEffects?: boolean; showTimestamps?: boolean; lookOverrides?: Record<string, unknown>; themeSync?: boolean }): Promise<boolean> => call('appearance:set', prefs),
      favoriteTheme: (slug: string, favorited: boolean): Promise<string[]> => call('appearance:favorite-theme', { slug, favorited }),
    },
    defaults: {
      get: (): Promise<{ skipPermissions: boolean; model: string; projectFolder: string }> => call('defaults:get'),
      set: (updates: Partial<{ skipPermissions: boolean; model: string; projectFolder: string }>) => call('defaults:set', updates),
    },
    analytics: {
      getOptIn: (): Promise<boolean> => call('analytics:get-opt-in'),
      setOptIn: (enabled: boolean): Promise<void> => call('analytics:set-opt-in', { enabled }),
    },
    settings: {
      get: (field: string): Promise<unknown> => call('settings:get', { field }),
      set: (field: string, value: unknown): Promise<boolean> => call('settings:set', { field, value }),
    },
    modes: {
      // WHY a sessionId: Fast mode and effort are per chat; with it `get` answers that chat's own values (null: a chat on another device with none recorded yet) and `set` saves them for that chat too.
      get: (opts?: { sessionId?: string }): Promise<{ fast: boolean; effort: string } | null> => call('modes:get', opts),
      set: (modes: { fast?: boolean; effort?: string; sessionId?: string }) => call('modes:set', modes),
    },
    folders: {
      list: () => call('folders:list'),
      add: (folderPath: string, nickname?: string) => call('folders:add', { folderPath, nickname }),
      remove: (folderPath: string): Promise<boolean> => call('folders:remove', { folderPath }),
      rename: (folderPath: string, nickname: string): Promise<boolean> => call('folders:rename', { folderPath, nickname }),
      setDescription: (folderPath: string, description: string): Promise<boolean> => call('folders:set-description', { folderPath, description }),
    },
    dev: {
      logTail: (maxLines: number) => call('dev:log-tail', maxLines),
      diagnostics: (): Promise<string> => call('dev:diagnostics'),
      summarizeIssue: (args: { kind: 'bug' | 'feature'; description: string; log?: string }) => call('dev:summarize-issue', args),
      submitIssue: (args: { kind: 'bug' | 'feature'; title: string; summary: string; description: string; log?: string; label: 'bug' | 'enhancement' }) => call('dev:submit-issue', args),
      // A desktop-only member is still declared for a phone, so calling it is refused in words, not "is not a function".
      setupWorkspace: () => call('dev:setup-workspace'),
      setupStatus: () => call('dev:setup-status'),
      clearSetupStatus: () => call('dev:setup-clear'),
      openSessionIn: (args: { cwd: string; initialInput?: string }) => call('dev:open-session-in', args),
    },
    sync: {
      getStatus: () => call('sync:get-status'),
      getConfig: () => call('sync:get-config'),
      setConfig: (updates: Req<'sync:set-config'>['updates']) => call('sync:set-config', { updates }),
      getLog: (lines?: number) => call('sync:get-log', { lines }),
      dismissWarning: (warning: string) => call('sync:dismiss-warning', { warning }),
      // Sets an unreadable backup-settings file aside so backups can be set up again.
      startFresh: () => call('sync:start-fresh'),
      addBackend: (instance: Req<'sync:add-backend'>) => call('sync:add-backend', instance),
      removeBackend: (id: string) => call('sync:remove-backend', { id }),
      updateBackend: (id: string, updates: Req<'sync:update-backend'>['updates']) => call('sync:update-backend', { id, updates }),
      pushBackend: (id: string) => call('sync:push-backend', { id }, { timeoutMs: 10 * 60_000 }), // "Upload now" copies conversations and files too, past the usual wait
      openFolder: (id: string) => call('sync:open-folder', { id }),
      setup: {
        checkPrereqs: (backend: Req<'sync:setup:check-prereqs'>['backend']) => call('sync:setup:check-prereqs', { backend }),
        installRclone: () => call('sync:setup:install-rclone'),
        checkGdrive: () => call('sync:setup:check-gdrive'),
        createRepo: (repoName: string) => call('sync:setup:create-repo', { repoName }),
      },
    },
    syncSpaces: {
      status: (asked?: { sourcePath: string; name: string }) => call('syncspaces:status', asked),
      enable: (enabled: boolean) => call('syncspaces:enable', { enabled }),
      // Omit spaceId for all. It resolves only when the sync has finished, which can take many minutes (each git step
      // alone may run 5), so a short wait would report a working sync as failed.
      syncNow: (spaceId?: string) => call('syncspaces:sync-now', { spaceId }, { timeoutMs: 30 * 60_000 }),
      createProject: (name: string) => call('syncspaces:create-project', { name }),
      // Move an existing folder into ~/YouCoded/Projects/<name>.
      importProject: (sourcePath: string, name: string) => call('syncspaces:import-project', { sourcePath, name }),
      // Rename changes the display name only, on every device.
      renameProject: (name: string, displayName: string) => call('syncspaces:rename-project', { name, displayName }),
      stopProject: (name: string) => call('syncspaces:stop-project', { name }),
      // Remove stops syncing and takes it off every device's lists; files and GitHub are untouched.
      removeProject: (name: string) => call('syncspaces:remove-project', { name }),
      setProjectDescription: (name: string, description: string) => call('syncspaces:set-project-description', { name, description }),
      // Asked before resuming a chat another device may hold; a failure here must never block the resume.
      leaseQuery: (claudeSessionId: string) => call('syncspaces:lease-query', { claudeSessionId }),
      leaseTakeover: (claudeSessionId: string) => call('syncspaces:lease-takeover', { claudeSessionId }),
      leaseForce: (claudeSessionId: string) => call('syncspaces:lease-force', { claudeSessionId }),
      // "Your devices" marks this machine self:true.
      listDevices: () => call('syncspaces:list-devices'),
      renameDevice: (id: string, name: string) => call('syncspaces:rename-device', { id, name }),
      // Forgets a row whose device is gone; a live device re-registers at its next launch.
      removeDevice: (id: string) => call('syncspaces:remove-device', { id }),
    },
    github: {
      status: () => call('github:status'),
      // Returns {userCode, verificationUri, expiresAt} and starts polling on the computer; onConnectDone finishes it.
      connectStart: () => call('github:connect-start'),
      connectCancel: () => call('github:connect-cancel'),
      installGh: () => call('github:install-gh'),
      // Deletes the app's stored token. A gh CLI login is not the app's to touch.
      disconnect: () => call('github:disconnect'),
    },
    setFavorites: (favorites: string[]) => call('favorites:set', favorites),
    getIncognito: () => call('game:getIncognito'),
    setIncognito: (incognito: boolean) => call('game:setIncognito', incognito),
    theme: {
      marketplace: {
        list: (filters?: Req<'theme-marketplace:list'>) => call('theme-marketplace:list', filters),
        detail: (slug: string) => call('theme-marketplace:detail', { slug }),
        install: (slug: string) => call('theme-marketplace:install', { slug }, INSTALL),
        uninstall: (slug: string) => call('theme-marketplace:uninstall', { slug }),
        // Reinstalls at the same slug, overwriting files.
        update: (slug: string, confirmed?: boolean) => call('theme-marketplace:update', { slug, confirmed }, INSTALL),
        publish: (slug: string) => call('theme-marketplace:publish', { slug }),
        generatePreview: (slug: string): Promise<string | null> => call('theme-marketplace:generate-preview', { slug }),
      },
    },
    browser: {
      state: (sessionId: string) => call('browser:state', { sessionId }),
      info: () => call('browser:info'),
      watch: (sessionId: string) => call('browser:watch', { sessionId }),
      unwatch: (sessionId: string) => call('browser:unwatch', { sessionId }),
      answer: (sessionId: Req<'browser:answer'>['sessionId'], promptId: Req<'browser:answer'>['promptId'], answer: Req<'browser:answer'>['answer'], note?: string) => call('browser:answer', { sessionId, promptId, answer, ...(note ? { note } : {}) }),
      openWindowForHandoff: (sessionId: string) => call('browser:open-window-for-handoff', { sessionId }),
      setShowWindow: (show: boolean) => call('browser:set-show-window', { show }),
      updateSettings: (patch: Record<string, unknown>) => call('browser:update-settings', patch),
      removeSite: (host: string, form?: boolean) => call('browser:remove-site', { host, form }),
      clearSignins: () => call('browser:clear-signins'),
      stop: () => call('browser:stop'),
      closeSession: (sessionId: string) => call('browser:close-session', { sessionId }),
      download: () => call('browser:download'),
      cancelDownload: () => call('browser:cancel-download'),
      checkMyChrome: () => call('browser:check-my-chrome'),
      open: (req: Req<'browser:open'>) => call('browser:open', req),
      selection: (sessionId: string) => call('browser:selection', { sessionId }),
      capture: (sessionId: string, picture: boolean) => call('browser:capture', { sessionId, picture }),
    },
    // Computer alerts (Settings → Notifications). Screens offer them only when capabilities.systemAlerts.
    alerts: {
      get: () => call('alerts:get'),
      set: (patch: Req<'alerts:set'>) => call('alerts:set', patch),
      test: () => call('alerts:test'),
    },
    performance: {
      get: (): Promise<PerformanceConfigSnapshot> => call('performance:get-config'),
      set: (preferPowerSaving: boolean): Promise<{ ok: true }> => call('performance:set-config', { preferPowerSaving }),
    },
    app: {
      restart: (): Promise<void> => call('app:restart'),
    },
    native: {
      startupAction: (sessionId: string, attemptId: string, action: 'retry' | 'continue') => call('native:startup-action', { sessionId, attemptId, action }),
      // Request/response: true or false decides between "removed" and a "too late" notice.
      queueRemove: (sessionId: string, queueId: string) => call('native:queue-remove', { sessionId, queueId }),
      queueSendNow: (sessionId: string, queueId: string) => call('native:queue-send-now', { sessionId, queueId }),
      // /compact answers {ok, reason}, so a refusal can say why. It answers when compaction is DONE, which can take
      // many minutes, hence the long wait.
      compact: (sessionId: string, focus?: string) => call('native:compact', { sessionId, focus }, { timeoutMs: COMPACT_CONTROL_TIMEOUT_MS }),
      // /clear appends a marker; it never erases the log.
      clear: (sessionId: string) => call('native:clear', { sessionId }),
      invokeSkill: (sessionId: string, skill: string, args?: string) => call('native:invoke-skill', { sessionId, skill, args }),
      setBinding: (sessionId: Req<'native:set-binding'>['sessionId'], binding: Req<'native:set-binding'>['binding']) => call('native:set-binding', { sessionId, binding }),
      // The picker's fit-checked switch; `summarize` answers its popup.
      switchModel: (sessionId: Req<'native:switch-model'>['sessionId'], binding: Req<'native:switch-model'>['binding'], summarize?: Req<'native:switch-model'>['summarize']) => call('native:switch-model', { sessionId, binding, summarize }),
      setContextSize: (sessionId: Req<'native:set-context-size'>['sessionId'], mode: Req<'native:set-context-size'>['mode'], summarize?: Req<'native:set-context-size'>['summarize']) => call('native:set-context-size', { sessionId, mode, summarize }),
      setEffort: (sessionId: Req<'native:set-effort'>['sessionId'], effort: Req<'native:set-effort'>['effort']) => call('native:set-effort', { sessionId, effort }),
      setPermissionMode: (sessionId: Req<'native:set-permission-mode'>['sessionId'], mode: Req<'native:set-permission-mode'>['mode']) => call('native:set-permission-mode', { sessionId, mode }),
      // Seeds the chip on create or resume.
      getPermissionMode: (sessionId: string) => call('native:get-permission-mode', { sessionId }),
      getContextPreferences: () => call('native:get-context-preferences'),
      setContextPreferences: (patch: Req<'native:set-context-preferences'>['patch']) => call('native:set-context-preferences', { patch }),
      getStepGuard: () => call('native:get-step-guard'),
      setStepGuard: (value: number | null) => call('native:set-step-guard', { value }),
      getSpendPause: () => call('native:get-spend-pause'),
      setSpendPause: (value: number | null) => call('native:set-spend-pause', { value }),
      getAutoCheck: () => call('native:get-auto-check'),
      setAutoCheck: (value: boolean) => call('native:set-auto-check', { value }),
      sessionsList: () => call('native:sessions-list'),
      // The card's Stop button; {ok, reason} ends "Stopping…". Not gated on `supported`: a phone stops a command
      // running on the computer.
      killShell: (sessionId: string, shellId: string) => call('native:kill-shell', { sessionId, shellId }),
      // The password card's Confirm, open to a paired phone too. `password` is never logged or echoed, and a false
      // answer (an expired ask) ends the card.
      submitAdminPassword: (requestId: string, password: string) => call('native:submit-admin-password', { requestId, password }),
      // One file's text for "What the assistant was given", fitted by the session's own budget so it shows what the
      // model would receive. Not gated on `supported`: the computer owns the files a phone reads.
      sessionContextText: (sessionId: string, kind: 'project' | 'user' | 'skill', id?: string) => call('native:session-context-text', { sessionId, kind, id }),
    },
    providers: {
      list: () => call('provider:list'),
      upsert: (config: Req<'provider:upsert'>) => call('provider:upsert', config),
      remove: (id: string) => call('provider:remove', { id }),
      setKey: (id: string, key: string) => call('provider:set-key', { id, key }),
      catalog: (opts?: { antigravity?: boolean }) => call('provider:catalog', opts),
      services: () => call('provider:services'),
      refreshCatalog: () => call('provider:refresh-catalog'),
      agySkillsStatus: () => call('provider:agy-skills-status'),
    },
    mcp: {
      list: () => call('mcp:list'),
      // A first run may download the program, so both waits outlast the ordinary one.
      check: (id: string) => call('mcp:check', { id }, { timeoutMs: 60_000 }),
      save: (input: Req<'mcp:save'>) => call('mcp:save', input),
      setEnabled: (id: string, enabled: boolean) => call('mcp:set-enabled', { id, enabled }),
      remove: (id: string) => call('mcp:remove', { id }),
      signIn: (id: string) => call('mcp:sign-in', { id }, { timeoutMs: 2 * 60_000 }),
      cancelSignIn: () => call('mcp:cancel-sign-in'),
      signOut: (id: string) => call('mcp:sign-out', { id }),
      signInStatus: () => call('mcp:sign-in-status'),
    },
    antigravity: {
      status: (opts?: { refresh?: boolean }): Promise<AgyAccountStatus> => call('antigravity:status', opts),
      // Google's own installer (main/agy/install.ts); a failure is answered, never thrown.
      install: (opts?: { noticeAccepted?: boolean }): Promise<{ success: boolean; error?: string; notice?: 'required'; plugin?: boolean }> => call('antigravity:install', opts),
      // YouCoded's optional plugin inside Antigravity (main/agy/reporter-plugin.ts).
      pluginStatus: (): Promise<AgyReporterStatus | null> => call('antigravity:plugin-status'),
      installPlugin: (): Promise<AgyReporterResult> => call('antigravity:plugin-install'),
      removePlugin: (): Promise<AgyReporterResult> => call('antigravity:plugin-remove'),
    },
    claudeCode: {
      status: (opts?: { refresh?: boolean }): Promise<ClaudeAccountStatus> => call('claude-code:status', opts),
      // Installs on the computer, for a phone too. A refusal answers {ok:false}, which REJECT_ON_NOT_OK rejects.
      install: (): Promise<{ success: boolean; error?: string; offline?: boolean }> => call('claude-code:install'),
    },
    network: {
      check: (): Promise<{ online: boolean }> => call('network:check'),
    },
    search: {
      list: () => call('search:list'),
      setKey: (backend: Req<'search:set-key'>['backend'], key: Req<'search:set-key'>['key']) => call('search:set-key', { backend, key }),
      removeKey: (backend: Req<'search:remove-key'>['backend']) => call('search:remove-key', { backend }),
      test: (backend: Req<'search:test'>['backend'], key: Req<'search:test'>['key']) => call('search:test', { backend, key }),
    },
    fs: {
      readHead: (filePath: string, maxBytes?: number) => call('fs:read-head', { filePath, maxBytes }),
      findFiles: (folder: string, query: string) => call('fs:find-files', { folder, query }),
      savePastedText: (text: string) => call('fs:save-pasted-text', { text }),
      places: (foldersOnly?: boolean) => call('fs:places', { foldersOnly }),
      list: (dir: string, foldersOnly?: boolean) => call('fs:list', { dir, foldersOnly }),
      search: (query: string, dir?: string, foldersOnly?: boolean) => call('fs:search', { query, dir, foldersOnly }),
    },
    arcade: {
      status: () => call('arcade:status'),
      leaderboard: (game: string) => call('arcade:leaderboard', { game }),
      submitScore: (game: string, score: number) => call('arcade:submit-score', { game, score }),
      // Omit `game` for every game.
      records: (game?: string) => call('arcade:records', { game }),
      // A one-time pass to join a two-player room.
      roomTicket: (game: string, room: string) => call('arcade:room-ticket', { game, room }),
    },
    permissions: {
      list: () => call('permissions:list'),
      remove: (slug: Req<'permissions:remove'>['slug'], rule: Req<'permissions:remove'>['rule']) => call('permissions:remove', { slug, rule }),
      removeProject: (slug: string) => call('permissions:remove-project', { slug }),
    },
    assistants: {
      list: () => call('assistants:list'),
      save: (draft: Req<'assistants:save'>) => call('assistants:save', draft),
      remove: (id: string) => call('assistants:remove', { id }),
    },
    specialists: {
      getDelegatedModels: () => call('specialists:delegated-get'),
      setDelegatedModel: (tier: 'budget' | 'frontier', binding: { providerId: string; modelId: string } | null) => call('specialists:delegated-set', { tier, binding }),
      steer: (sessionId: string, childId: string, text: string) => call('specialists:steer', { sessionId, childId, text }),
      interrupt: (sessionId: string, childId: string) => call('specialists:interrupt', { sessionId, childId }),
      read: (id: string, cwd?: string) => call('specialists:read', { id, cwd }),
      save: (request: Req<'specialists:save'>) => call('specialists:save', request),
      delete: (id: string, cwd?: string) => call('specialists:delete', { id, cwd }),
    },
    linkedAgents: {
      list: () => call('linked-agents:list'),
      setEnabled: (id: string, enabled: boolean) => call('linked-agents:set-enabled', { id, enabled }),
      add: (name: string, command: string) => call('linked-agents:add', { name, command }),
      remove: (id: string) => call('linked-agents:remove', { id }),
    },
    engine: {
      status: (): Promise<unknown> => call('engine:status'),
      install: (): Promise<unknown> => call('engine:install'),
      restart: (): Promise<unknown> => call('engine:restart'),
      // Alias for setConfig({contextSize}).
      setContext: (contextSize: number): Promise<unknown> => call('engine:set-context', { contextSize }),
      // Saves at once; reaches the engine after the reply now streaming.
      setConfig: (patch: { contextSize?: number; speed?: Partial<EngineSpeedSettings> }): Promise<unknown> => call('engine:set-config', patch),
      // Opens a shell on the computer and types `command` without running it; the returned session is then selected.
      runInTerminal: (command: string): Promise<{ sessionId: string }> => call('engine:run-in-terminal', { command }),
      // What a faster engine build needs first (Linux ROCm). The object payload matches remote-server's read.
      prereqs: (backend: string): Promise<unknown> => call('engine:prereqs', { backend }),
      // Live per-model residency.
      models: (): Promise<unknown> => call('engine:models'),
      settingsFacts: () => call('engine:settings-facts'),
    },
    models: {
      curated: () => call('models:curated'),
      search: (query: string) => call('models:search', { query }),
      quants: (repo: string) => call('models:quants', { repo }),
      download: (repo: Req<'models:download'>['repo'], quant: Req<'models:download'>['quant']) => call('models:download', { repo, quant }),
      downloadCancel: (downloadId: string) => call('models:download-cancel', { downloadId }),
      delete: (id: string, shownFiles?: string[]) => call('models:delete', { id, shownFiles }),
      installed: () => call('models:installed'),
      // Reads the manifest beside the .partial, so it works when the network is why the download stopped.
      resume: (modelId: string) => call('models:resume', { modelId }),
      // One model's stored settings on the computer: it also says whether a save is still waiting and why a load failed.
      settings: (modelId: string) => call('models:settings', { modelId }),
      // `dismissMemoryWarning` is a signal, not a value: main works out the context length to remember it against.
      setSettings: (modelId: Req<'models:set-settings'>['modelId'], patch: Req<'models:set-settings'>['patch']) => call('models:set-settings', { modelId, patch }),
      settingsFacts: (modelId: string) => call('models:settings-facts', { modelId }),
      undoLastChange: (modelId: string) => call('models:undo-last-change', { modelId }),
      // Answers when the run has finished, which can include loading the model.
      speedTest: (modelId: string) => call('models:speed-test', { modelId }, { timeoutMs: 11 * 60_000 }),
      // Fetch the vision file and move the model into a folder of its own; progress rides the download stream.
      addVision: (modelId: string) => call('models:add-vision', { modelId }),
      // Model folders outside the app's own.
      folders: (probe?: boolean) => call('models:folders', { probe }),
      addFolder: (path: string) => call('models:add-folder', { path }),
      removeFolder: (path: string) => call('models:remove-folder', { path }),
      setDownloadFolder: (path: string | null) => call('models:set-download-folder', { path }),
      detectEndpoints: () => call('endpoints:detect'),
      setBackend: (backend: string) => call('engine:set-backend', { backend }),
      // Memory guard before create/swap, and [Reload Model].
      memoryCheck: (modelId: string) => call('models:memory-check', { modelId }),
      load: (modelId: string, sessionId?: string) => call('models:load', { modelId, sessionId }),
    },
    artifacts: {
      listSession: (sessionId: string, projectRoot: string) => call('artifacts:list-session', { sessionId, projectRoot }),
      listProject: (projectId: string, opts?: { withCount?: boolean }) => call('artifacts:list-project', { projectId, opts }),
      listAllFiles: (projectId: string, opts?: { force?: boolean }) => call('artifacts:list-all-files', { projectId, opts }),
      // One folder, a page at a time; relDir '' is the project folder. { ok:false, error } is data the Files tab words,
      // so it is not in REJECT_ON_NOT_OK.
      listFolder: (projectId: string, relDir: string, opts?: { sort?: 'name' | 'recent'; offset?: number; limit?: number; snapshot?: string; namesOnly?: boolean }) => call('artifacts:list-folder', { projectId, relDir, opts }),
      // One tapped chat path; `sessionId` also searches beside that chat's files (dropped for a phone). Its
      // { ok:false, error } is data the caller words, so it is not in REJECT_ON_NOT_OK.
      resolvePath: (projectRoot: string, filePath: string, sessionId?: string, at?: number) => call('artifacts:resolve-path', { projectRoot, path: filePath, sessionId, at }),
      // `full` reads up to FULL_READ_MAX_BYTES for a file shown as a prefix.
      get: (projectRoot: string, artifactId: string, opts?: { full?: boolean }) => call('artifacts:get', { projectRoot, artifactId, full: opts?.full }),
      // opts: { baseMtimeMs?, confirmed? } — concurrency token + confirm-tier ack
      save: (projectRoot: string, projectId: string, projectName: string, artifactId: string, content: string, sessionId: string, opts?: { baseMtimeMs?: number; confirmed?: boolean }) => call('artifacts:save', { projectRoot, projectId, projectName, artifactId, content, sessionId, ...opts }),
      // Earlier versions of a file the assistant changed; a restore is a write, so a paired phone is refused it.
      versions: (projectRoot: string, artifactId: string) => call('artifacts:versions', { projectRoot, artifactId }),
      restoreVersion: (projectRoot: string, artifactId: string, versionId: string, confirmed?: boolean) => call('artifacts:restore-version', { projectRoot, artifactId, versionId, confirmed }),
      // The renderer tracker calls this on Write/Edit/MultiEdit events to fill the central index.
      appendVersion: (projectRoot: string, sessionId: string, args: Req<'artifacts:append-version'>['args']) => call('artifacts:append-version', { projectRoot, sessionId, args }),
      // Copy or move a picked file INTO the project folder (artifacts/import-file.ts has the path rules).
      importFile: (projectRoot: string, sourcePath: string, destDir: string, opts: {
        mode: 'move' | 'copy';
        onCollision: 'replace' | 'keep-both' | 'skip';
        // The basenames the dialog NAMED: 'replace' is limited to these, so an undisclosed collision is never overwritten.
        disclosedCollisions?: string[];
      }) => call('artifacts:import-file', { projectRoot, sourcePath, destDir, opts }),
      includeExternal: (projectRoot: string, absolutePath: string) => call('artifacts:include-external', { projectRoot, absolutePath }),
      exclude: (projectRoot: string, canonicalPath: string) => call('artifacts:exclude', { projectRoot, canonicalPath }),
      // Remove a project from the central index (files untouched)
      deleteProject: (projectId: string, deleteSidecar: boolean) => call('artifacts:delete-project', { projectId, deleteSidecar }),
      // The ids whose file is missing from disk, shown as deleted.
      checkExistence: (projectRoot: string, artifactIds: string[]) => call('artifacts:check-existence', { projectRoot, artifactIds }),
      // Rename an artifact's file on disk; newName is the basename without extension.
      rename: (projectRoot: string, artifactId: string, newName: string) => call('artifacts:rename', { projectRoot, artifactId, newName }),
      // Remove a tracking RECORD from the sidecar (never the file on disk).
      removeRecord: (projectRoot: string, artifactId: string) => call('artifacts:remove-record', { projectRoot, artifactId }),
      // Watch a file's comments; onChanged carries the source path. In REJECT_ON_NOT_OK: a failed watch must reject,
      // never read as "subscribed, no changes".
      watchProject: (projectRoot: string) => call('artifacts:watch-project', { projectRoot }),
      unwatchProject: (projectRoot: string) => call('artifacts:unwatch-project', { projectRoot }),
      // Project-wide content search (ripgrep in main; desktop-only).
      searchContent: (projectRoot: string, query: string) => call('artifacts:search-content', { projectRoot, query }),
    },
    docComments: {
      list: (filePath: string, projectRoot?: string) => call('docComments:list', { path: filePath, projectRoot }),
      // The page mints the comment id, so its local row and the saved one never differ.
      add: (filePath: Req<'docComments:add'>['path'], selector: Req<'docComments:add'>['selector'], text: Req<'docComments:add'>['text'], author: Req<'docComments:add'>['author'], projectRoot?: Req<'docComments:add'>['projectRoot'], id?: Req<'docComments:add'>['id']) => call('docComments:add', { path: filePath, selector, text, author, projectRoot, id }),
      reply: (filePath: Req<'docComments:reply'>['path'], id: Req<'docComments:reply'>['id'], text: Req<'docComments:reply'>['text'], author: Req<'docComments:reply'>['author'], projectRoot?: Req<'docComments:reply'>['projectRoot']) => call('docComments:reply', { path: filePath, id, text, author, projectRoot }),
      resolve: (filePath: Req<'docComments:resolve'>['path'], id: Req<'docComments:resolve'>['id'], by: Req<'docComments:resolve'>['by'], projectRoot?: Req<'docComments:resolve'>['projectRoot']) => call('docComments:resolve', { path: filePath, id, by, projectRoot }),
      reopen: (filePath: Req<'docComments:reopen'>['path'], id: Req<'docComments:reopen'>['id'], by: Req<'docComments:reopen'>['by'], projectRoot?: Req<'docComments:reopen'>['projectRoot']) => call('docComments:reopen', { path: filePath, id, by, projectRoot }),
      move: (filePath: Req<'docComments:move'>['path'], id: Req<'docComments:move'>['id'], newSelector: Req<'docComments:move'>['newSelector'], projectRoot?: Req<'docComments:move'>['projectRoot']) => call('docComments:move', { path: filePath, id, newSelector, projectRoot }),
      // Anyone's comment or reply can be edited or deleted; deleting a thread's first comment deletes the thread.
      edit: (filePath: string, id: string, text: string, projectRoot?: string) => call('docComments:edit', { path: filePath, id, text, projectRoot }),
      editReply: (filePath: string, id: string, replyId: string, text: string, projectRoot?: string) => call('docComments:edit-reply', { path: filePath, id, replyId, text, projectRoot }),
      delete: (filePath: string, id: string, projectRoot?: string) => call('docComments:delete', { path: filePath, id, projectRoot }),
      deleteReply: (filePath: string, id: string, replyId: string, projectRoot?: string) => call('docComments:delete-reply', { path: filePath, id, replyId, projectRoot }),
      // Watch a file's comments; onChanged carries the source path. In REJECT_ON_NOT_OK: a failed watch must reject,
      // never read as "subscribed, no changes".
      watch: (filePath: string, projectRoot?: string) => call('docComments:watch', { path: filePath, projectRoot }),
      unwatch: (filePath: string, projectRoot?: string) => call('docComments:unwatch', { path: filePath, projectRoot }),
    },
    git: {
      fileStatus: (projectRoot: string, relPath: string) => call('git:file-status', { projectRoot, relPath }),
      fileReview: (projectRoot: string, relPath: string, opts?: { logSkip?: number }) => call('git:file-review', { projectRoot, relPath, ...opts }),
      // prevPath (the old name) lets the rename commit be diffed as a rename, not a whole new file.
      commitFileDiff: (projectRoot: string, sha: string, relPath: string, prevPath?: string) => call('git:commit-file-diff', { projectRoot, sha, relPath, prevPath }),
      stage: (projectRoot: string, relPath: string) => call('git:stage', { projectRoot, relPath }),
      unstage: (projectRoot: string, relPath: string) => call('git:unstage', { projectRoot, relPath }),
      commit: (projectRoot: string, message: string, relPath?: string) => call('git:commit', { projectRoot, message, relPath }),
      discard: (projectRoot: string, relPath: string) => call('git:discard', { projectRoot, relPath }),
      watch: (projectRoot: string) => call('git:watch', { projectRoot }),
      unwatch: (projectRoot: string) => call('git:unwatch', { projectRoot }),
    },
    office: {
      // One object per request, like every other table channel (main/ipc/office.ts).
      status: (projectRoot: string | null) => call('office:status', { projectRoot }),
      create: (kind: Req<'office:create'>['kind'], projectRoot: Req<'office:create'>['projectRoot']) => call('office:create', { kind, projectRoot }),
      pick: () => call('office:pick'),
      open: (p: string) => call('office:open', { path: p }),
      invoke: (token: string, cmd: string, args: unknown) => call('office:invoke', { token, cmd, args }),
      close: (token: string) => call('office:close', { token }),
      versions: (p: string) => call('office:versions', { path: p }),
      restore: (p: string, versionId: string) => call('office:restore', { path: p, versionId }),
      saveCopy: (token: Req<'office:save-copy'>['token'], mode: Req<'office:save-copy'>['mode'], data?: Req<'office:save-copy'>['data']) => call('office:save-copy', { token, mode, data }),
      rename: (p: string, newName: string) => call('office:rename', { path: p, newName }),
      duplicate: (p: string) => call('office:duplicate', { path: p }),
      forgetRecent: (p: string) => call('office:forget-recent', { path: p }),
    },
    chatImport: {
      pick: () => call('chat-import:pick'),
      // A long history takes minutes; only the computer's own window reaches this.
      run: (filePath: string, dryRun: boolean) => call('chat-import:run', { filePath, dryRun }),
      progress: () => call('chat-import:progress'),
      cancel: () => call('chat-import:cancel'),
    },
    // A made file is looked up by its media id; the backend resolves the path.
    media: {
      answer: (req: { askId: string; choice: 'approve' | 'allow-chat' | 'decline'; maker?: string; newLimit?: number; note?: string }) => wire.call('media:answer', req),
      info: (sessionId: string, mediaId: string) => wire.call('media:info', { sessionId, mediaId }),
      read: (sessionId: string, mediaId: string) => wire.call('media:read', { sessionId, mediaId }),
      openFile: (sessionId: string, mediaId: string) => wire.call('media:open-file', { sessionId, mediaId }),
      revealFile: (sessionId: string, mediaId: string) => wire.call('media:reveal-file', { sessionId, mediaId }),
      saveAs: (sessionId: string, mediaId: string) => wire.call('media:save-as', { sessionId, mediaId }),
      clearUnconfirmed: (sessionId: string, chargeId: string) => wire.call('media:clear-unconfirmed', { sessionId, chargeId }),
      stopVideo: (sessionId: string, mediaId: string) => wire.call('media:stop-video', { sessionId, mediaId }),
      deleteRecording: (sessionId: string, path: string) => wire.call('recording:delete', { sessionId, path }),
      prefsGet: () => wire.call('media:prefs-get'),
      prefsSet: (patch: Record<string, unknown>) => wire.call('media:prefs-set', { readAloud: patch }),
    },
    project: {
      listConversations: (projectPath: string) => call('project:list-conversations', { projectPath }),
      repoInfo: (projectPath: string) => call('project:repo-info', { projectPath }),
      listContext: (projectPath: string) => call('project:list-context', { projectPath }),
      readContextFile: (projectPath: string, absolutePath: string) => call('project:read-context-file', { projectPath, absolutePath }),
      writeContextFile: (projectPath: string, absolutePath: string, content: string) => call('project:write-context-file', { projectPath, absolutePath, content }),
    },
    chatsearch: {
      resolve: (shortIds: string[]) => call('chatsearch:resolve', { shortIds }),
      read: (req: Req<'chatsearch:read'>) => call('chatsearch:read', req),
      search: (query: string) => call('chatsearch:search', { query }),
    },
  };
}
