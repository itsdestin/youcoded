// The window.claude requests that are the same on every screen, written once. preload.ts (the computer) and
// remote-shim.ts (phone and browser) each hand in how a request travels and add the members where they differ.
// Runtime imports must stay tiny: this file is compiled into the sandboxed preload.
import type { ChannelTypes } from './backend-contract';
import { COMPACT_CONTROL_TIMEOUT_MS } from './claude-control-types';
import type { AuthStartResponse, AuthPollResponse } from '../renderer/state/marketplace-api-client';
import type { MarketplaceUser } from '../main/marketplace-auth-store';
import type { ApiResult } from '../main/marketplace-api-handlers';
import type { PerformanceConfigSnapshot, ReopenEntry, SessionMetaResult } from './types';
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

export function bridgeMethods(wire: BridgeWire) {
  const call = wire.call as Call;
  return {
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
// WHY: force is separate from saved-copy consent and names the exact holder shown to the user.
force: (id: string, consent: boolean, expectedHolderId: string): Promise<import('./types').HandoffAttemptResult> => call('handoff:force', { id, consent, expectedHolderId }),
cancel: (id: string): Promise<import('./types').HandoffAttemptResult> => call('handoff:cancel', { id }),
},
peerTitles: (): Promise<Record<string, string>> => call('session:peer-titles'),
stopWorkflow: (sessionId: string, name?: string) => call('session:workflow-stop', { sessionId, name }),
destroy: (sessionId: string) => call('session:destroy', { sessionId }),
// One device at a time answers a menu by verified navigation — the lock
// lives in main (menu-answer-lock.ts), shared with the remote host.
// The host's per-session answer lock (menu-answer-lock.ts, review F4).
menuLock: (sessionId: string, holder: string, action: 'acquire' | 'release'): Promise<boolean> => call('session:menu-lock', { sessionId, holder, action }),
// includeOpen: also list the chats open right now, marked `open` (a page's chat list; the Resume list leaves them out).
browse: (opts?: { includeOpen?: boolean }) => call('session:browse', opts?.includeOpen ? { includeOpen: true } : undefined),
switch: (sessionId: string) => call('session:switch', { sessionId }),
// Mark/unmark a session flag (complete, priority, helpful, …).
// Persists in conversation-index.json and rides the existing sync pipeline.
// Set a named flag on a past session (complete, priority; helpful retired).
setFlag: (sessionId: string, flag: string, value: boolean) => call('session:set-flag', { sessionId, flag, value }),
// Toggle a custom user tag on a session (persists in conversation-index.json).
// Toggle a custom user tag on a past session.
setTag: (sessionId: string, tagId: string, value: boolean) => call('session:set-tag', { sessionId, tagId, value }),
// Set the freeform note on a session.
// Set the freeform note on a past session.
setNote: (sessionId: string, note: string) => call('session:set-note', { sessionId, note }),
// Read a session's applied tag ids + note (used by the in-session Tag chip).
getMeta: (sessionId: string): Promise<SessionMetaResult> => call('session:get-meta', { sessionId }),
// Welcome back (design §3): conversation ids open at the last shutdown.
// Welcome back (design §3): implemented for SharedBridge parity, but the
// renderer's own gating (App.tsx, T4) never calls this off-desktop —
// remote browsers and Android don't show the Welcome back screen (S-phone).
reopenList: (): Promise<ReopenEntry[]> => call('session:reopen-list'),
forgetReopen: (ids: string[]): Promise<{ ok: boolean }> => call('session:forget-reopen', { ids }),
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
install: (id: string) => call('skills:install', { id }, INSTALL),
uninstall: (id: string) => call('skills:uninstall', { id }),
getFavorites: (): Promise<string[]> => call('skills:get-favorites'),
setFavorite: (id: string, favorited: boolean): Promise<void> => call('skills:set-favorite', { id, favorited }),
getChips: () => call('skills:get-chips'),
setChips: (chips: Req<'skills:set-chips'>['chips']): Promise<void> => call('skills:set-chips', { chips }),
publish: (id: string) => call('skills:publish', { id }),
getCuratedDefaults: (): Promise<string[]> => call('skills:get-curated-defaults'),
getFeatured: () => call('skills:get-featured'),
// Phase 3b: update an already-installed plugin
// Phase 3b: update a plugin (re-installs at the same path)
update: (id: string) => call('skills:update', { id }, INSTALL),
},
commands: {
list: () => call('commands:list'),
},
marketplace: {
getPackages: () => call('marketplace:get-packages'),
// In-app file viewer — returns { content, source, path } or { error }.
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
// Force a /auth/me round-trip and return the fresh profile (null if signed
// out or 401-cleared). No ApiResult wrapper — same raw shape as user().
// Force a /auth/me round-trip; returns the fresh profile or null (401-cleared).
refresh: (): Promise<MarketplaceUser | null> => call('account:refresh'),
signOut: (): Promise<void> => call('account:sign-out'),
signOutAll: (): Promise<ApiResult<void>> => call('account:sign-out-all'),
updateProfile: (displayName: string): Promise<ApiResult<{ display_name: string }>> => call('account:update-profile', { displayName }),
setHandle: (handle: string): Promise<ApiResult<{ handle: string }>> => call('account:set-handle', { handle }),
deleteAccount: (): Promise<ApiResult<void>> => call('account:delete'),
// Export all account data. Resolves to { path } on save, { canceled: true }
// on cancel, or { ok:false, status, error } on fetch failure — NOT ApiResult.
// Export account data. On a remote browser the SAVE DIALOG opens on the
// HOST desktop (the file is written host-side) — a browser can't drive a
// native save dialog; acceptable pre-existing remote-host pattern.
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
// Presence socket. connect/disconnect/send return { ok: true };
// all real data arrives asynchronously via onPresenceEvent. message is
// passed positionally (matches the ipcMain.handle signature).
// Presence socket (Task 6). connect/disconnect/send resolve to { ok:true };
// events flow back via the 'social:presence-event' push (handleMessage below).
presenceConnect: (opts?: { hidden?: boolean }): Promise<{ ok: true }> => call('social:presence-connect', opts ?? {}),
presenceDisconnect: (): Promise<{ ok: true }> => call('social:presence-disconnect'),
// presenceSend returns an honest receipt: { ok:false, status:0, message }
// when no socket is connected (the frame would otherwise silently drop).
// when the platform socket isn't connected (frame would silently drop).
presenceSend: (message: Record<string, unknown>): Promise<{ ok: true } | { ok: false; status: number; message: string }> => call('social:presence-send', { message }),
},
marketplaceApi: {
install: (pluginId: string): Promise<ApiResult<void>> => call('marketplace:install', { pluginId }, INSTALL),
likeTheme: (themeId: string): Promise<ApiResult<{ liked: boolean }>> => call('marketplace:theme:like', { themeId }),
// WHY flat: the host reads payload.plugin_id, not payload.input.plugin_id.
thumb: (input: { plugin_id: string; value: 'up' | 'down' | null }): Promise<ApiResult<{ vote: 'up' | 'down' | null; thumbs_up: number; thumbs_down: number }>> => call('marketplace:thumb', input),
// WHY the object wrapper: every shim call sends an OBJECT payload, and the
// Android arm reads `msg.payload.optString("plugin_id")`. A bare string
// makes `payload` not a JSON object, so Android reads an empty id and the
// thumb never lights up on a phone — silently, with no error either side.
myThumb: (pluginId: string): Promise<ApiResult<{ vote: 'up' | 'down' | null; thumbs_up: number; thumbs_down: number }>> => call('marketplace:thumb:get', { plugin_id: pluginId }),
comment: (input: { plugin_id: string; text: string }): Promise<ApiResult<{ id: string; hidden: boolean }>> => call('marketplace:comment', input),
reportItem: (input: { item_kind: 'plugin' | 'theme'; item_id: string; reason?: string }): Promise<ApiResult<void>> => call('marketplace:report-item', input),
},
update: {
changelog: (opts: { forceRefresh: boolean }): Promise<ChangelogIpcResult> => call('update:changelog', opts),
// Shared UpdateBetaChannelState documents saved versus effective channel.
// Unlike download/launch, the channel is a HOST setting, not a local
// process — a paired desktop can answer both, so these go over the socket
// instead of stubbing. Android has no in-app updater and no branch for
// them, so it answers `{ok:false, unsupported:true}`; the About toggle is
// desktop-gated and never calls them there.
getBetaChannel: (): Promise<import('./update-install-types').UpdateBetaChannelState> => call('update:get-beta-channel'),
setBetaChannel: (enabled: boolean): Promise<import('./update-install-types').UpdateBetaChannelState> => call('update:set-beta-channel', { enabled }),
// "Install updates automatically" (#183); {supported:false} where there is no in-app updater.
// Same reasoning as the beta channel: a HOST setting, so a paired phone reads and writes the
// computer's. Android's own backend answers {supported:false} (no in-app updater).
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
// Returns the last-used model name from a JSONL transcript file.
readLastModel: (transcriptPath: string): Promise<string | null> => call('model:read-last', { transcriptPath }),
},
appearance: {
get: (): Promise<{ theme?: string; themeCycle?: string[]; reducedEffects?: boolean; showTimestamps?: boolean; lookOverrides?: Record<string, unknown> } | null> => call('appearance:get'),
// Accepts arbitrary appearance prefs — lookOverrides holds the user's global
// look choices laid over every theme (renderer themes/look-overrides.ts)
set: (prefs: { theme?: string; themeCycle?: string[]; reducedEffects?: boolean; showTimestamps?: boolean; lookOverrides?: Record<string, unknown> }): Promise<boolean> => call('appearance:set', prefs),
// Parity with preload.ts — theme favorites stored in appearance prefs.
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
get: (): Promise<{ fast: boolean; effort: string }> => call('modes:get'),
set: (modes: { fast?: boolean; effort?: string }) => call('modes:set', modes),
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
// WHY these are here even though the server has no handler for them
// (code review C6): this namespace is HAND-BUILT, so a member that is
// merely absent is `undefined`, and calling it throws
// "window.claude.dev.setupWorkspace is not a function" — a raw JavaScript
// error shown to a phone user as the explanation for why setup failed.
// Routing them through invoke() means the server answers `unsupported`,
// the shim rejects with `remote-unsupported: dev:setup-workspace`, and
// plainMessage turns that into "Developer tools isn't available via remote
// access yet." Desktop-only has to be a REFUSAL, not an omission.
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
// V2: Per-instance backend management
addBackend: (instance: Req<'sync:add-backend'>) => call('sync:add-backend', instance),
removeBackend: (id: string) => call('sync:remove-backend', { id }),
updateBackend: (id: string, updates: Req<'sync:update-backend'>['updates']) => call('sync:update-backend', { id, updates }),
pushBackend: (id: string) => call('sync:push-backend', { id }),
openFolder: (id: string) => call('sync:open-folder', { id }),
setup: {
checkPrereqs: (backend: Req<'sync:setup:check-prereqs'>['backend']) => call('sync:setup:check-prereqs', { backend }),
installRclone: () => call('sync:setup:install-rclone'),
checkGdrive: () => call('sync:setup:check-gdrive'),
createRepo: (repoName: string) => call('sync:setup:create-repo', { repoName }),
},
},
syncSpaces: {
status: () => call('syncspaces:status'),
enable: (enabled: boolean) => call('syncspaces:enable', { enabled }),
// Optional spaceId narrows to one space (Project View "Sync now"); omit for all.
// Resolves only when the sync has finished (it drives "Syncing…"), and a
// big upload or a slow link can take many minutes — each git step alone
// may run 5. The 30s default would report a working sync as failed.
syncNow: (spaceId?: string) => call('syncspaces:sync-now', { spaceId }, { timeoutMs: 30 * 60_000 }),
createProject: (name: string) => call('syncspaces:create-project', { name }),
// Spec §3 import: move an existing folder into ~/YouCoded/Projects/<name>.
// Shim wraps args in an object (the established convention).
importProject: (sourcePath: string, name: string) => call('syncspaces:import-project', { sourcePath, name }),
// Cross-device rename (display-name only) + stop-syncing (2026-07-12).
renameProject: (name: string, displayName: string) => call('syncspaces:rename-project', { name, displayName }),
stopProject: (name: string) => call('syncspaces:stop-project', { name }),
// Remove = stop syncing + off every device's lists; files and GitHub untouched (backlog row 10).
removeProject: (name: string) => call('syncspaces:remove-project', { name }),
// Synced project description — payload-object shape, same convention
// as renameProject above.
// Synced project description (Task 3) — payload-object shape, matching
// preload's renameProject/setProjectDescription convention.
setProjectDescription: (name: string, description: string) => call('syncspaces:set-project-description', { name, description }),
// Conversation-lease takeover. The Resume Browser calls
// leaseQuery before resuming a store-backed row; if held elsewhere it offers
// leaseTakeover (ask-hand-off), falling back to leaseForce on timeout.
// Conversation-lease takeover (Plan 2b Task 9). Same shape as preload for
// parity (PITFALLS rule) so a remote browser doesn't crash when the resume
// dialog calls leaseQuery. Remote-server routing lands in Task 11 — until
// then these reject/time out and the renderer resume gate degrades (proceeds
// with the resume, never hard-blocks — spec §3 never-block).
leaseQuery: (claudeSessionId: string) => call('syncspaces:lease-query', { claudeSessionId }),
leaseTakeover: (claudeSessionId: string) => call('syncspaces:lease-takeover', { claudeSessionId }),
leaseForce: (claudeSessionId: string) => call('syncspaces:lease-force', { claudeSessionId }),
// Device registry: the "Your devices" list marks the
// current machine with self:true; renameDevice sets a friendly label.
// Device registry (Plan 2b spec §10a). Object-payload invoke over WS to
// match the shim's convention; routed by remote-server (Task 11).
listDevices: () => call('syncspaces:list-devices'),
renameDevice: (id: string, name: string) => call('syncspaces:rename-device', { id, name }),
// removeDevice forgets a row whose device is gone. A LIVE device re-registers
// itself on its next launch — that's intended, not a bug.
removeDevice: (id: string) => call('syncspaces:remove-device', { id }),
},
github: {
status: () => call('github:status'),
// Returns {userCode, verificationUri, expiresAt} AND begins main-side polling;
// completion arrives via onConnectDone below.
connectStart: () => call('github:connect-start'),
connectCancel: () => call('github:connect-cancel'),
installGh: () => call('github:install-gh'),
// Deletes the app's stored token (Settings → GitHub → Disconnect). Does NOT
// touch a gh CLI login — the app doesn't own that credential.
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
// Phase 3b: re-install a theme at the same slug, overwriting files
update: (slug: string) => call('theme-marketplace:update', { slug }, INSTALL),
publish: (slug: string) => call('theme-marketplace:publish', { slug }),
generatePreview: (slug: string): Promise<string | null> => call('theme-marketplace:generate-preview', { slug }),
},
},
browser: {
state: (sessionId: string) => call('browser:state', { sessionId }),
info: () => call('browser:info'),
watch: (sessionId: string) => call('browser:watch', { sessionId }),
unwatch: (sessionId: string) => call('browser:unwatch', { sessionId }),
answer: (sessionId: Req<'browser:answer'>['sessionId'], promptId: Req<'browser:answer'>['promptId'], answer: Req<'browser:answer'>['answer']) => call('browser:answer', { sessionId, promptId, answer }),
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
},
performance: {
get: (): Promise<PerformanceConfigSnapshot> => call('performance:get-config'),
set: (preferPowerSaving: boolean): Promise<{ ok: true }> => call('performance:set-config', { preferPowerSaving }),
},
app: {
restart: (): Promise<void> => call('app:restart'),
},
native: {
// Object payloads match how remote-server.ts's WS cases read them
// (payload.sessionId / payload.text / payload.binding).
startupAction: (sessionId: string, attemptId: string, action: 'retry' | 'continue') => call('native:startup-action', { sessionId, attemptId, action }),
// Task 11: cancel/edit a queued message before it sends. Request-response
// (unlike interrupt below) — the renderer needs the true/false result to
// decide between "removed, proceed" and a "too late" toast.
// Task 11: cancel/edit a queued message — request/response (mirrors preload.ts).
queueRemove: (sessionId: string, queueId: string) => call('native:queue-remove', { sessionId, queueId }),
queueSendNow: (sessionId: string, queueId: string) => call('native:queue-send-now', { sessionId, queueId }),
// User-initiated /compact. Request-response, NOT fire-and-forget: the caller
// needs the {ok, reason} result to tell the user why nothing happened when a
// compaction is refused (turn in flight, nothing to compact, summary failed).
// Request/response (mirrors preload.ts) — the remote UI needs the same
// {ok, reason} so a refused compaction explains itself over remote too.
// WHY the long wait, like Claude Code's own /compact: the answer comes when the compaction is DONE, which can take minutes (Antigravity:
// up to ten); at the usual 30 s a phone called a working one failed.
compact: (sessionId: string, focus?: string) => call('native:compact', { sessionId, focus }, { timeoutMs: COMPACT_CONTROL_TIMEOUT_MS }),
// /clear as a context barrier — appends a marker, never erases the log.
clear: (sessionId: string) => call('native:clear', { sessionId }),
invokeSkill: (sessionId: string, skill: string, args?: string) => call('native:invoke-skill', { sessionId, skill, args }),
// Request-response: match the positional ipcMain.handle signatures.
setBinding: (sessionId: Req<'native:set-binding'>['sessionId'], binding: Req<'native:set-binding'>['binding']) => call('native:set-binding', { sessionId, binding }),
// U11: the picker's fit-checked switch; `summarize` answers the popup.
switchModel: (sessionId: Req<'native:switch-model'>['sessionId'], binding: Req<'native:switch-model'>['binding'], summarize?: Req<'native:switch-model'>['summarize']) => call('native:switch-model', { sessionId, binding, summarize }),
setContextSize: (sessionId: Req<'native:set-context-size'>['sessionId'], mode: Req<'native:set-context-size'>['mode'], summarize?: Req<'native:set-context-size'>['summarize']) => call('native:set-context-size', { sessionId, mode, summarize }),
setEffort: (sessionId: Req<'native:set-effort'>['sessionId'], effort: Req<'native:set-effort'>['effort']) => call('native:set-effort', { sessionId, effort }),
setPermissionMode: (sessionId: Req<'native:set-permission-mode'>['sessionId'], mode: Req<'native:set-permission-mode'>['mode']) => call('native:set-permission-mode', { sessionId, mode }),
// Read the session's current permission mode — seeds the chip on create/resume.
getPermissionMode: (sessionId: string) => call('native:get-permission-mode', { sessionId }),
getContextPreferences: () => call('native:get-context-preferences'),
setContextPreferences: (patch: Req<'native:set-context-preferences'>['patch']) => call('native:set-context-preferences', { patch }),
getStepGuard: () => call('native:get-step-guard'),
setStepGuard: (value: number | null) => call('native:set-step-guard', { value }),
sessionsList: () => call('native:sessions-list'),
// G-1: the Bash card's Stop button. Request-response — the card needs
// {ok, reason} to stop showing "Stopping…" when nothing was stopped.
// G-1: NOT gated on `supported` — a phone must be able to Stop a command
// running on the DESKTOP, whose runtime is the one that owns it.
killShell: (sessionId: string, shellId: string) => call('native:kill-shell', { sessionId, shellId }),
// admin-password design §2.5: the card's Confirm button. Request-response —
// the card needs the boolean to show itself as ended on a false (expired ask).
// Never logged/echoed on this side either; main converts to a Buffer at once.
// admin-password design §2.5, contract R6: a paired phone or browser may
// answer the password card too — NOT gated on `supported`, same as
// killShell above. `password` is never logged or echoed on this hop
// either; it rides straight inside the WS frame to remote-server.ts.
submitAdminPassword: (requestId: string, password: string) => call('native:submit-admin-password', { requestId, password }),
// One file's text for the "What the assistant was given" panel, read when the
// user opens that row. Runs the session's OWN fitter and budget in main, so
// what the panel shows is what the model would receive.
// One file's text for the session-context panel. NOT gated on `supported`,
// for the same reason killShell is not: the desktop owns the session and
// its files, and a phone looking at that chat must be able to read them.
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
// First-run local models (F-5): the Settings card's Install Claude Code.
// Installs on the DESKTOP: the table entry (main/ipc/claude-code.ts) runs the installer
// for a phone too. A failure or refusal answers {ok:false}, which REJECT_ON_NOT_OK turns
// into an error the Settings card shows.
install: (): Promise<{ success: boolean; error?: string }> => call('claude-code:install'),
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
},
arcade: {
status: () => call('arcade:status'),
leaderboard: (game: string) => call('arcade:leaderboard', { game }),
submitScore: (game: string, score: number) => call('arcade:submit-score', { game, score }),
// Head-to-head records. `game` is optional — omitted means every game.
// Head-to-head records. `game` is optional; the far side reads
// payload.game and treats an absent one as "every game".
records: (game?: string) => call('arcade:records', { game }),
// A one-time pass to join a two-player room (2026-11-09 final review F-3).
roomTicket: (game: string, room: string) => call('arcade:room-ticket', { game, room }),
},
permissions: {
list: () => call('permissions:list'),
remove: (slug: Req<'permissions:remove'>['slug'], rule: Req<'permissions:remove'>['rule']) => call('permissions:remove', { slug, rule }),
removeProject: (slug: string) => call('permissions:remove-project', { slug }),
},
specialists: {
getDelegatedModels: () => call('specialists:delegated-get'),
setDelegatedModel: (tier: 'budget' | 'frontier', binding: { providerId: string; modelId: string } | null) => call('specialists:delegated-set', { tier, binding }),
steer: (sessionId: string, childId: string, text: string) => call('specialists:steer', { sessionId, childId, text }),
interrupt: (sessionId: string, childId: string) => call('specialists:interrupt', { sessionId, childId }),
},
engine: {
status: (): Promise<unknown> => call('engine:status'),
install: (): Promise<unknown> => call('engine:install'),
restart: (): Promise<unknown> => call('engine:restart'),
// Plan C context-length knob. Now a thin alias for setConfig({contextSize}).
// Plan C context-length knob. Object payload matches remote-server's
// WS case read (payload.contextSize).
setContext: (contextSize: number): Promise<unknown> => call('engine:set-context', { contextSize }),
// Every engine-wide setting in one write. The value saves at once; it
// reaches the engine after the reply that is streaming right now.
// Every engine-wide setting in one write. The payload IS the patch —
// remote-server reads the whole object, not a named field.
setConfig: (patch: { contextSize?: number; speed?: { speculative?: boolean; compressCache?: boolean } }): Promise<unknown> => call('engine:set-config', patch),
// Opens a plain-shell session in the folder this window is working in and
// types `command` onto its prompt. It is NOT run — the user presses Enter.
// The returned id is the session the caller then selects.
// Opens a plain-shell session on the HOST machine and types the command
// onto its prompt (never runs it). The remote client selects the returned
// session the same way the desktop renderer does — through the
// session:created broadcast that follows.
runInTerminal: (command: string): Promise<{ sessionId: string }> => call('engine:run-in-terminal', { command }),
// What a faster engine build needs on this machine before it can be
// installed (Linux ROCm). The card's "Check again" re-invokes this.
// Object payload matches remote-server's WS case read (payload.backend).
prereqs: (backend: string): Promise<unknown> => call('engine:prereqs', { backend }),
// Live per-model residency (state: unloaded|loading|loaded|sleeping).
models: (): Promise<unknown> => call('engine:models'),
},
models: {
curated: () => call('models:curated'),
search: (query: string) => call('models:search', { query }),
quants: (repo: string) => call('models:quants', { repo }),
download: (repo: Req<'models:download'>['repo'], quant: Req<'models:download'>['quant']) => call('models:download', { repo, quant }),
downloadCancel: (downloadId: string) => call('models:download-cancel', { downloadId }),
delete: (id: string, shownFiles?: string[]) => call('models:delete', { id, shownFiles }),
installed: () => call('models:installed'),
// Resume an interrupted download from the manifest beside its .partial
// (2026-08-26) — no Hugging Face round trip, so it works when the network
// is the reason the download stopped.
resume: (modelId: string) => call('models:resume', { modelId }),
// One model's stored settings (2026-09-05). The answer is the STORED shape,
// which carries two things the user never sets: whether the last save is
// still waiting on the reply that is streaming, and why the model last
// failed to load.
// Per-model settings + vision (2026-09-05). Object payloads, matching how
// remote-server's WS cases read them (payload.modelId / payload.patch).
// These read and write the HOST machine's engine — the remote browser is
// only a window onto it — so the answers are the same ones the desktop
// window gets.
settings: (modelId: string) => call('models:settings', { modelId }),
// Save one model's settings. The patch holds the four fields the dialog
// owns, plus `dismissMemoryWarning: true|false` — a signal, not a value:
// main works out the context length to remember it against, because only
// main knows how this model's setting and the engine-wide default combine.
setSettings: (modelId: Req<'models:set-settings'>['modelId'], patch: Req<'models:set-settings'>['patch']) => call('models:set-settings', { modelId, patch }),
// Give a downloaded model its eye: fetch the vision file and move the model
// into a folder of its own. Progress rides the ordinary download stream.
addVision: (modelId: string) => call('models:add-vision', { modelId }),
// Card #333: model folders outside the app's own.
folders: (probe?: boolean) => call('models:folders', { probe }),
addFolder: (path: string) => call('models:add-folder', { path }),
removeFolder: (path: string) => call('models:remove-folder', { path }),
setDownloadFolder: (path: string | null) => call('models:set-download-folder', { path }),
detectEndpoints: () => call('endpoints:detect'),
setBackend: (backend: string) => call('engine:set-backend', { backend }),
// Create-time / swap memory guard + [Reload Model] (2026-07-14).
memoryCheck: (modelId: string) => call('models:memory-check', { modelId }),
load: (modelId: string, sessionId?: string) => call('models:load', { modelId, sessionId }),
},
artifacts: {
listSession: (sessionId: string, projectRoot: string) => call('artifacts:list-session', { sessionId, projectRoot }),
listProject: (projectId: string, opts?: { withCount?: boolean }) => call('artifacts:list-project', { projectId, opts }),
listAllFiles: (projectId: string, opts?: { force?: boolean }) => call('artifacts:list-all-files', { projectId, opts }),
// One folder of Project Files, a page at a time, from disk (folder-listing.ts).
// relDir is project-relative ('' = the project folder). Answers
// { ok:true, files, folders, total, offset, hasMore } or { ok:false, error }.
// One folder, a page at a time (folder-listing.ts on the host). Its
// { ok:false, error } answers are DATA the Files tab words for the person
// (permission-denied, not-found…), so it is not in REJECT_ON_NOT_OK.
listFolder: (projectId: string, relDir: string, opts?: { sort?: 'name' | 'recent'; offset?: number; limit?: number; snapshot?: string; namesOnly?: boolean }) => call('artifacts:list-folder', { projectId, relDir, opts }),
// Resolve ONE file path tapped in chat to the record the drawer opens — a
// tracked record, or the on-disk file inside the folder. Replaces
// downloading the whole project list to find one file (read-service.ts
// resolveArtifactPath). Answers { ok:true, artifact } or { ok:false, error }; `sessionId` also searches beside that chat's files (card #40).
// One tapped chat path, resolved on the host (remote-server.ts, same
// root gate as the other reads). Its { ok:false, error } answers are DATA
// the caller words for the person (not-found, not-allowed…), so this
// channel is deliberately NOT in REJECT_ON_NOT_OK. On the Android app the
// bridge answers not-implemented-on-mobile and the caller falls back. The host drops `sessionId` for this door (card #40).
resolvePath: (projectRoot: string, filePath: string, sessionId?: string) => call('artifacts:resolve-path', { projectRoot, path: filePath, sessionId }),
// opts: { full? } — full opts into reading up to FULL_READ_MAX_BYTES for a
// file the pane is currently showing as a prefix.
// This transport sends an OBJECT payload, not positional args — `full`
// has to be spread in by name or it is dropped silently.
get: (projectRoot: string, artifactId: string, opts?: { full?: boolean }) => call('artifacts:get', { projectRoot, artifactId, full: opts?.full }),
// opts: { baseMtimeMs?, confirmed? } — concurrency token + confirm-tier ack
save: (projectRoot: string, projectId: string, projectName: string, artifactId: string, content: string, sessionId: string, opts?: { baseMtimeMs?: number; confirmed?: boolean }) => call('artifacts:save', { projectRoot, projectId, projectName, artifactId, content, sessionId, ...opts }),
// Fix: data-flow gap — renderer Tracker calls this on Write/Edit/MultiEdit
// transcript events so the central index is populated automatically.
// transcript events so the central index is populated automatically on Android.
appendVersion: (projectRoot: string, sessionId: string, args: Req<'artifacts:append-version'>['args']) => call('artifacts:append-version', { projectRoot, sessionId, args }),
// Copy or move a picked file INTO the project folder — see
// artifacts/import-file.ts for the traversal/collision/protected-path policy.
importFile: (projectRoot: string, sourcePath: string, destDir: string, opts: {
                   mode: 'move' | 'copy';
                   onCollision: 'replace' | 'keep-both' | 'skip';
                   // The colliding basenames the dialog NAMED to the user —
                   // 'replace' is limited to these, so an undisclosed collision
                   // can never be overwritten. See artifacts/import-file.ts.
                   disclosedCollisions?: string[];
                 }) => call('artifacts:import-file', { projectRoot, sourcePath, destDir, opts }),
includeExternal: (projectRoot: string, absolutePath: string) => call('artifacts:include-external', { projectRoot, absolutePath }),
exclude: (projectRoot: string, canonicalPath: string) => call('artifacts:exclude', { projectRoot, canonicalPath }),
// Task 7.3: remove a project from the central index (files untouched)
deleteProject: (projectId: string, deleteSidecar: boolean) => call('artifacts:delete-project', { projectId, deleteSidecar }),
// Returns the subset of artifactIds whose underlying file is missing from
// disk. Used to fold "file not on disk" into the deleted UI state.
// disk. Android stub returns empty missingIds (existence check is desktop-only
// until Project View ships on mobile).
checkExistence: (projectRoot: string, artifactIds: string[]) => call('artifacts:check-existence', { projectRoot, artifactIds }),
// Rename an artifact's file on disk; newName is the basename without extension.
rename: (projectRoot: string, artifactId: string, newName: string) => call('artifacts:rename', { projectRoot, artifactId, newName }),
// Remove a tracking RECORD from the sidecar (never the file on disk).
removeRecord: (projectRoot: string, artifactId: string) => call('artifacts:remove-record', { projectRoot, artifactId }),
// Subscribe/unsubscribe this renderer to external file-change events for a
// project root — events arrive via onChanged with by:'external'.
watchProject: (projectRoot: string) => call('artifacts:watch-project', { projectRoot }),
unwatchProject: (projectRoot: string) => call('artifacts:unwatch-project', { projectRoot }),
// Project-wide content search (ripgrep in main; desktop-only).
searchContent: (projectRoot: string, query: string) => call('artifacts:search-content', { projectRoot, query }),
},
docComments: {
list: (filePath: string, projectRoot?: string) => call('docComments:list', { path: filePath, projectRoot }),
// `id` (F4, T5 review): the renderer mints the comment id and sends it
// here — main uses it instead of minting its own, closing the
// local-id/server-id swap window doc-comments-store.ts's (renderer)
// `addComment` used to need.
// `id` (F4, T5 review): mirrors preload.ts — the renderer mints the
// comment id, main uses it instead of minting its own.
add: (filePath: Req<'docComments:add'>['path'], selector: Req<'docComments:add'>['selector'], text: Req<'docComments:add'>['text'], author: Req<'docComments:add'>['author'], projectRoot?: Req<'docComments:add'>['projectRoot'], id?: Req<'docComments:add'>['id']) => call('docComments:add', { path: filePath, selector, text, author, projectRoot, id }),
reply: (filePath: Req<'docComments:reply'>['path'], id: Req<'docComments:reply'>['id'], text: Req<'docComments:reply'>['text'], author: Req<'docComments:reply'>['author'], projectRoot?: Req<'docComments:reply'>['projectRoot']) => call('docComments:reply', { path: filePath, id, text, author, projectRoot }),
resolve: (filePath: Req<'docComments:resolve'>['path'], id: Req<'docComments:resolve'>['id'], by: Req<'docComments:resolve'>['by'], projectRoot?: Req<'docComments:resolve'>['projectRoot']) => call('docComments:resolve', { path: filePath, id, by, projectRoot }),
reopen: (filePath: Req<'docComments:reopen'>['path'], id: Req<'docComments:reopen'>['id'], by: Req<'docComments:reopen'>['by'], projectRoot?: Req<'docComments:reopen'>['projectRoot']) => call('docComments:reopen', { path: filePath, id, by, projectRoot }),
move: (filePath: Req<'docComments:move'>['path'], id: Req<'docComments:move'>['id'], newSelector: Req<'docComments:move'>['newSelector'], projectRoot?: Req<'docComments:move'>['projectRoot']) => call('docComments:move', { path: filePath, id, newSelector, projectRoot }),
// Edit/delete build (2026-09-28, design doc §"Edit and delete"): anyone's
// comment/reply can be edited or deleted; deleting a thread's first
// comment deletes the whole thread (docComments:delete); a single reply
// is removed with docComments:delete-reply instead.
// Edit/delete build (2026-09-28, design doc §"Edit and delete") —
// mirrors preload.ts exactly.
edit: (filePath: string, id: string, text: string, projectRoot?: string) => call('docComments:edit', { path: filePath, id, text, projectRoot }),
editReply: (filePath: string, id: string, replyId: string, text: string, projectRoot?: string) => call('docComments:edit-reply', { path: filePath, id, replyId, text, projectRoot }),
delete: (filePath: string, id: string, projectRoot?: string) => call('docComments:delete', { path: filePath, id, projectRoot }),
deleteReply: (filePath: string, id: string, replyId: string, projectRoot?: string) => call('docComments:delete-reply', { path: filePath, id, replyId, projectRoot }),
// Subscribe/unsubscribe this renderer to comment changes for a file's
// project (chokidar in main, refcounted — doc-comments/doc-comments-watcher.ts).
// Events arrive on onChanged with the SOURCE file's path; a window not
// showing that path ignores the push cheaply (design §1.5 "Broadcast scope").
// REJECT_ON_NOT_OK below (new channels, no existing caller tolerates
// {ok:false} itself — review 1, F10): a failed watch must reach the
// caller's catch, never resolve as a value a comments pane could
// misread as "subscribed, no changes yet".
watch: (filePath: string, projectRoot?: string) => call('docComments:watch', { path: filePath, projectRoot }),
unwatch: (filePath: string, projectRoot?: string) => call('docComments:unwatch', { path: filePath, projectRoot }),
},
git: {
fileStatus: (projectRoot: string, relPath: string) => call('git:file-status', { projectRoot, relPath }),
fileReview: (projectRoot: string, relPath: string, opts?: { logSkip?: number }) => call('git:file-review', { projectRoot, relPath, ...opts }),
// prevPath (project-root-relative old name) is passed for the rename
// commit itself so the main-process handler can pair the rename with -M
// instead of rendering the add-side full-file wall.
// commit itself so pairing with -M can happen, same as preload.ts.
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
// Office Home's row actions (card #143).
// Office Home's row actions (card #143): refused like the rest.
rename: (p: string, newName: string) => call('office:rename', { path: p, newName }),
duplicate: (p: string) => call('office:duplicate', { path: p }),
forgetRecent: (p: string) => call('office:forget-recent', { path: p }),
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
},
  };
}
