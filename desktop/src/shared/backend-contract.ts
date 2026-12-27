// The one description of what the app's backend offers: every IPC channel NAME, the channel table's entry shape (ChannelDef),
// and the window.claude type (`Window['claude']` is derived from it, bottom of this file).
// Requests both bridges share are in ./bridge-methods.ts, typed from ChannelTypes below. Imports from main/ and renderer/
// are type-only, so nothing crosses the process boundary.

import type { VoiceBridge, VoiceVocabularyBridge } from './voice-types';
import type { McpBridge, McpChannelTypes } from './mcp-types';
import type { ClaudeControlRequest, ClaudeControlResult } from './claude-control-types';
import type { PagesBridge } from './pages-types';
import type { AutomationsBridge } from './automation-types';
import type { OfficeBridge } from './office-types';
import type { SavedFolder, PickerFolder, SessionDefaults, DamagedFileNotice, ModelModes } from './prefs-types';
import type { TagListResult, TagMutationResult, TagDeleteResult, TagPatch } from './tags';
import type {
  DevSummarizeArgs, DevSummaryResult, DevSubmitArgs, DevSubmitResult,
  DevSetupWorkspaceResult, DevSetupStatus, DevOpenSessionInArgs,
} from './dev-types';
import type {
  ApiResult, AuthStartResponse, AuthPollResponse, MarketplaceUser, AccountExportResult,
} from './account-types';
import type {
  UpdateDownloadResult, UpdateLaunchResult, UpdateCachedDownloadResult, UpdateBetaChannelState, UpdateAutoInstallState, UpdateRestartResult, UpdateChangelogResult,
} from './update-install-types';
import type { SessionInfo, TranscriptEvent } from './types';
import type { MarketplaceChannelTypes, SkillsBridge, MarketplaceBridge, FirstRunBridge } from './marketplace-channel-types';
import type { SyncChannelTypes } from './sync-channel-types';
import type { SessionChannelTypes, ChatExportRequest, ChatExportResult, SessionEnd } from './session-channel-types';
import type { ConversationQueueChannelTypes, ConversationQueueBridge } from './conversation-queue-channel-types';
import type { NativeChannelTypes } from './native-channel-types';
import type { LinkedAgentsChannelTypes, LinkedAgentsBridge } from './linked-agents';
import type { ModelsChannelTypes } from './models-channel-types';
import type { FilesChannelTypes } from './files-channel-types';
import type { PageShareBridge, PageShareChannelTypes } from './page-share-types';
import type { WallBridge, WallChannelTypes } from './wall-types';
import type { AppChannelTypes } from './app-channel-types';
import type { BrowserBridge, BrowserChannelTypes } from './browser-types';
import type { MediaBridge, MediaChannelTypes } from './media-types';
import type { TtsBridge, TtsChannelTypes } from './tts-types';
import type { OfficeChannelTypes } from './office-channel-types';
import type { ChatImportBridge, ChatImportChannelTypes } from './chat-import-types';
import type { MeshBridge, MeshChannelTypes } from './mesh-devices-types';
export type { MarketplaceThumbs } from './marketplace-channel-types';
import type { ReopenEntry,
  NativeSendResult, SessionContext, SessionContextText,
  SessionMetaResult, HandoffAttemptResult, HandoffCreateParams,
  SpecialistsEvent, ShellEvent,
} from './types';
import type { Capabilities } from './capabilities';

// ── Channel names ──────────────────────────────────────────────────────────────

export const IPC = {
  SESSION_CREATE: 'session:create',
  // A pending handoff is not a started session; keep its actions off session:create.
  HANDOFF_BEGIN: 'handoff:begin',
  HANDOFF_STATUS: 'handoff:status',
  HANDOFF_WAIT: 'handoff:wait',
  HANDOFF_RETRY: 'handoff:retry',
  HANDOFF_SAVED_COPY: 'handoff:saved-copy',
  HANDOFF_FORCE: 'handoff:force',
  HANDOFF_CANCEL: 'handoff:cancel',
  SESSION_DESTROY: 'session:destroy',
  SESSION_INPUT: 'session:input',
  SESSION_CLAUDE_CONTROL: 'session:claude-control',
  SESSION_QUEUE_ACTION: 'session:queue-action',
  SESSION_RESIZE: 'session:resize',
  SESSION_LIST: 'session:list',
  SESSION_SWITCH: 'session:switch',
  // A window tells main which session it shows.
  SESSION_SELECTED: 'session:selected',
  SESSION_TERMINAL_PROGRAMS: 'session:terminal-programs',
  SKILLS_LIST: 'skills:list',
  COMMANDS_LIST: 'commands:list',
  SKILLS_LIST_MARKETPLACE: 'skills:list-marketplace',
  SKILLS_SEARCH: 'skills:search',
  SKILLS_INSTALL: 'skills:install',
  SKILLS_UNINSTALL: 'skills:uninstall',
  SKILLS_GET_FAVORITES: 'skills:get-favorites',
  SKILLS_SET_FAVORITE: 'skills:set-favorite',
  SKILLS_GET_CHIPS: 'skills:get-chips',
  SKILLS_SET_CHIPS: 'skills:set-chips',
  SKILLS_PUBLISH: 'skills:publish',
  SKILLS_GET_CURATED_DEFAULTS: 'skills:get-curated-defaults',
  SKILLS_GET_FEATURED: 'skills:get-featured',
  SKILLS_UPDATES: 'skills:updates',
  SKILLS_GET_LISTS: 'skills:get-lists',
  SKILLS_SET_LIST: 'skills:set-list',
  SKILLS_CREATE_OWN: 'skills:create-own',
  INTEGRATIONS_LIST: 'integrations:list',
  INTEGRATIONS_INSTALL: 'integrations:install',
  INTEGRATIONS_UNINSTALL: 'integrations:uninstall',
  INTEGRATIONS_STATUS: 'integrations:status',
  INTEGRATIONS_CONFIGURE: 'integrations:configure',
  // Re-runs postInstallCommand for an installed integration (the Connect button, e.g. after OAuth expired).
  INTEGRATIONS_CONNECT: 'integrations:connect',
  // Returns 'darwin' | 'win32' | 'linux' | 'android', to gate integrations by platform (integration-installer.ts re-checks).
  PLATFORM_GET: 'platform:get',
  TERMINAL_READY: 'session:terminal-ready',
  // Fire-and-forget, renderer -> main: this terminal finished parsing N characters of output. Drives PTY flow control (pty-worker.js).
  TERMINAL_ACK: 'session:terminal-ack',
  // Fire-and-forget: a send from the message box was refused (shared/send-refusal.ts). A reason, never the message.
  NOTE_SEND_REFUSED: 'session:note-send-refused',
  // Fire-and-forget, renderer -> main: a hidden window's backlog was cut; ask the program to repaint (worker size nudge).
  TERMINAL_REPAINT: 'session:terminal-repaint',
  // A window says somebody is looking at this terminal (session-manager.ts terminalLooked).
  TERMINAL_LOOKED: 'session:terminal-looked',
  // Main -> Renderer
  SESSION_CREATED: 'session:created',
  SESSION_DESTROYED: 'session:destroyed',
  // One tab took another's place (a chat taken to another device, or brought back), as {oldId, newId, chatId?}. WHY its own channel and not a third argument of session:destroyed: there that argument means the DESKTOP's focused tab for a remote client.
  SESSION_REPLACED: 'session:replaced',
  // Another device took over a conversation this device held: the local session ends and a "moved to <device>" banner shows.
  SESSION_MOVED: 'session:moved',
  PTY_OUTPUT: 'pty:output',
  HOOK_EVENT: 'hook:event',
  SESSION_RENAMED: 'session:renamed',
  DIALOG_OPEN_FILE: 'dialog:open-file',
  DIALOG_OPEN_FOLDER: 'dialog:open-folder',
  DIALOG_OPEN_SOUND: 'dialog:open-sound',
  CLIPBOARD_SAVE_IMAGE: 'clipboard:save-image',
  STATUS_DATA: 'status:data',
  OPEN_CHANGELOG: 'shell:open-changelog',
  UPDATE_CHANGELOG: 'update:changelog',
  UPDATE_DOWNLOAD: 'update:download',
  UPDATE_CANCEL: 'update:cancel',
  UPDATE_LAUNCH: 'update:launch',
  UPDATE_PROGRESS: 'update:progress',
  UPDATE_INSTALL_PROGRESS: 'update:install-progress',
  UPDATE_GET_CACHED_DOWNLOAD: 'update:get-cached-download',
  UPDATE_GET_BETA_CHANNEL: 'update:get-beta-channel',   // () -> { betaChannel, effective }
  UPDATE_SET_BETA_CHANNEL: 'update:set-beta-channel',   // (enabled: boolean)
  UPDATE_GET_AUTO_INSTALL: 'update:get-auto-install',   // () -> { supported, enabled? }
  UPDATE_SET_AUTO_INSTALL: 'update:set-auto-install',   // (enabled: boolean) -> { supported, enabled? }
  UPDATE_RESTART_TO_UPDATE: 'update:restart-to-update', // () -> { restarting } (desktop only)
  OPEN_EXTERNAL: 'shell:open-external',
  SHOW_ITEM_IN_FOLDER: 'shell:show-item-in-folder',
  // Right-click on a chat picture: Copy image / Save image as (the computer's own windows only).
  PICTURE_ACTION: 'shell:picture-action',
  // Open a local file with the OS default app. Desktop-only; remote-shim no-ops it.
  OPEN_PATH: 'shell:open-path',
  PERMISSION_RESPOND: 'permission:respond',
  // Remote settings
  REMOTE_GET_CONFIG: 'remote:get-config',
  REMOTE_SET_PASSWORD: 'remote:set-password',
  REMOTE_SET_CONFIG: 'remote:set-config',
  REMOTE_DETECT_TAILSCALE: 'remote:detect-tailscale',
  REMOTE_GET_CLIENT_COUNT: 'remote:get-client-count',
  REMOTE_STATUS: 'remote:status',
  REMOTE_DEVICES_LIST: 'remote:devices:list',
  REMOTE_DEVICES_RENAME: 'remote:devices:rename',
  REMOTE_DEVICES_UNPAIR: 'remote:devices:unpair',
  REMOTE_INSTALL_TAILSCALE: 'remote:install-tailscale',
  REMOTE_AUTH_TAILSCALE: 'remote:auth-tailscale',
  // Refresh on a phone. The desktop answers not-remote.
  REMOTE_REHYDRATE: 'remote:rehydrate',
  UI_ACTION_BROADCAST: 'ui:action:broadcast',
  UI_ACTION_RECEIVED: 'ui:action:received',
  TRANSCRIPT_EVENT: 'transcript:event',
  // Session browser
  SESSION_BROWSE: 'session:browse',
  SESSION_RESUME_MODE: 'session:resume-mode',
  // Mark/unmark a session flag (complete, priority, helpful, …)
  SESSION_SET_FLAG: 'session:set-flag',
  SESSION_MENU_LOCK: 'session:menu-lock',
  // Destin, watching deck W-13: full parity. Answer a question card / plan menu / AskUserQuestion on the device that RUNS the chat.
  PROMPT_ANSWER: 'prompt:answer',
  PROMPT_MENU: 'prompt:menu',
  MODELS_AVAILABLE: 'models:available',
  MODE_CYCLE: 'mode:cycle',
  MODE_SET: 'mode:set',
  TERMINAL_KEY: 'session:terminal-key',
  // Broadcast when session metadata changes (carries a flag + value)
  SESSION_META_CHANGED: 'session:meta-changed',
  // Custom session tags (registry CRUD + application) and per-session notes.
  SESSION_SET_TAG: 'session:set-tag',   // (sessionId, tagId, value)
  SESSION_SET_NOTE: 'session:set-note', // (sessionId, note)
  // Session naming. get/set are the preference; title/rename are per-conversation name ownership. `rename` accepts EITHER a
  // live desktop session id or a saved conversation id. There is deliberately no return-to-automatic channel.
  SESSION_NAMING_GET: 'session-naming:get',       // () -> { mode, model }
  SESSION_NAMING_SET: 'session-naming:set',       // ({ mode, model })
  SESSION_NAMING_TITLE: 'session-naming:title',   // (sessionId, fallback) -> { title, manual }
  SESSION_NAMING_RENAME: 'session-naming:rename', // (sessionId, title)
  SESSION_WORKFLOW_STOP: 'session:workflow-stop', // { sessionId, name? } -> WorkflowStopResult | { ok:false, reason:'busy'|'unreachable' }
  SESSION_LIMIT_RESUME: 'session:limit-resume', // { sessionId, action: 'arm'|'cancel'|'continue' } -> { ok }
  SESSION_PEER_TITLES: 'session:peer-titles',     // () -> { [Claude Code's session code or uds address]: your title }
  SESSION_REOPEN_LIST: 'session:reopen-list',     // () → ReopenEntry[]
  SESSION_FORGET_REOPEN: 'session:forget-reopen', // (ids: string[]) → { ok: true }
  SESSION_GET_META: 'session:get-meta', // (sessionId) → { tags, note, supported }
  // The per-install "open at last shutdown" list. Desktop-only: Android always answers []/{ok:true}.
  TAGS_LIST: 'tags:list',
  TAGS_CREATE: 'tags:create',           // (label, color)
  TAGS_UPDATE: 'tags:update',           // (id, { label?, color?, archived? })
  TAGS_DELETE: 'tags:delete',           // (id)
  TAGS_CHANGED: 'tags:changed',         // push: registry mutated
  // Folder switcher
  FOLDERS_LIST: 'folders:list',
  FOLDERS_ADD: 'folders:add',
  FOLDERS_REMOVE: 'folders:remove',
  FOLDERS_RENAME: 'folders:rename',
  // A saved folder's local-only description (saved-folders.ts); never syncs.
  FOLDERS_SET_DESCRIPTION: 'folders:set-description',
  // Theme system
  THEME_RELOAD: 'theme:reload',   // Main -> Renderer: a theme file changed
  THEME_LIST: 'theme:list',       // Renderer -> Main: get list of user theme slugs
  THEME_READ_FILE: 'theme:read-file', // Renderer -> Main: read a user theme JSON by slug
  THEME_WRITE_FILE: 'theme:write-file',
  WINDOW_MINIMIZE: 'window:minimize',
  WINDOW_MAXIMIZE: 'window:maximize',
  WINDOW_CLOSE: 'window:close',
  WINDOW_SET_ICON: 'window:set-icon', // theme-driven window + dock icon hot-swap
  // Positions macOS traffic lights inside the floating header; null restores the OS default.
  WINDOW_SET_TRAFFIC_LIGHT_POS: 'window:set-traffic-light-pos',
  // The in-app quit warning. No remote/Android twin: a phone or browser never owns a desktop session to ask about.
  WINDOW_CLOSE_REQUEST: 'window:close-request',                       // Main -> Renderer (push): {requestId, sessions}
  WINDOW_ANSWER_CLOSE: 'window:answer-close',                         // Renderer -> Main: {requestId, close, reopen?}
  WINDOW_CLOSE_REQUEST_CANCELLED: 'window:close-request-cancelled',   // Main -> Renderer (push): {requestId}
  // Zoom controls
  ZOOM_IN: 'zoom:in',
  ZOOM_OUT: 'zoom:out',
  ZOOM_RESET: 'zoom:reset',
  ZOOM_GET: 'zoom:get',
  // Theme marketplace
  THEME_MARKETPLACE_LIST: 'theme-marketplace:list',
  THEME_MARKETPLACE_DETAIL: 'theme-marketplace:detail',
  THEME_MARKETPLACE_INSTALL: 'theme-marketplace:install',
  THEME_MARKETPLACE_UNINSTALL: 'theme-marketplace:uninstall',
  THEME_MARKETPLACE_UPDATE: 'theme-marketplace:update',
  THEME_MARKETPLACE_PUBLISH: 'theme-marketplace:publish',
  THEME_MARKETPLACE_GENERATE_PREVIEW: 'theme-marketplace:generate-preview',
  THEME_MARKETPLACE_RESOLVE_PUBLISH_STATE: 'theme-marketplace:resolve-publish-state',
  THEME_MARKETPLACE_REFRESH_REGISTRY: 'theme-marketplace:refresh-registry',
  // Unified marketplace: packages, update, config
  MARKETPLACE_GET_PACKAGES: 'marketplace:get-packages',
  SKILLS_UPDATE: 'skills:update',
  // In-app file viewer: reads a plugin's SKILL.md / command / agent markdown from the local install, else raw GitHub.
  MARKETPLACE_READ_COMPONENT: 'marketplace:read-component',
  // First-run
  FIRST_RUN_STATE: 'first-run:state',
  FIRST_RUN_RETRY: 'first-run:retry',
  FIRST_RUN_START_AUTH: 'first-run:start-auth',
  FIRST_RUN_SUBMIT_API_KEY: 'first-run:submit-api-key',
  // The sign-in wait screen's Cancel.
  FIRST_RUN_CANCEL_AUTH: 'first-run:cancel-auth',
  FIRST_RUN_SKIP: 'first-run:skip',
  FIRST_RUN_CONTINUE_WITHOUT_GIT: 'first-run:continue-without-git',
  // First-run local models. Desktop-only: first-run never shows on a phone or remote browser.
  FIRST_RUN_LOCAL_SETUP: 'first-run:local-setup',
  FIRST_RUN_CONNECT_LOCAL_APP: 'first-run:connect-local-app',
  FIRST_RUN_LOCAL_DOWNLOAD: 'first-run:local-download',
  FIRST_RUN_RESUME_LOCAL_DOWNLOAD: 'first-run:resume-local-download',
  // Sync management
  SYNC_GET_STATUS: 'sync:get-status',
  SYNC_GET_CONFIG: 'sync:get-config',
  SYNC_SET_CONFIG: 'sync:set-config',
  SYNC_FORCE: 'sync:force',
  SYNC_GET_LOG: 'sync:get-log',
  SYNC_DISMISS_WARNING: 'sync:dismiss-warning',
  SYNC_START_FRESH: 'sync:start-fresh',
  // Cross-device sync spaces (distinct from sync:* above)
  SYNC_SPACES_STATUS: 'syncspaces:status',
  SYNC_SPACES_ENABLE: 'syncspaces:enable',
  SYNC_SPACES_SYNC_NOW: 'syncspaces:sync-now',
  SYNC_SPACES_CREATE_PROJECT: 'syncspaces:create-project',
  SYNC_SPACES_IMPORT_PROJECT: 'syncspaces:import-project',
  SYNC_SPACES_RENAME_PROJECT: 'syncspaces:rename-project',
  SYNC_SPACES_SET_PROJECT_DESCRIPTION: 'syncspaces:set-project-description',
  SYNC_SPACES_STOP_PROJECT: 'syncspaces:stop-project',
  // Remove a synced project everywhere: stop it and take it off every device's lists.
  SYNC_SPACES_REMOVE_PROJECT: 'syncspaces:remove-project',
  // Conversation-lease takeover: query = who holds this session; takeover = ask, poll, acquire; force = overwrite a stale lease.
  SYNC_SPACES_LEASE_QUERY: 'syncspaces:lease-query',
  SYNC_SPACES_LEASE_TAKEOVER: 'syncspaces:lease-takeover',
  SYNC_SPACES_LEASE_FORCE: 'syncspaces:lease-force',
  // The "Your devices" list and rename.
  SYNC_SPACES_LIST_DEVICES: 'syncspaces:list-devices',
  SYNC_SPACES_RENAME_DEVICE: 'syncspaces:rename-device',
  SYNC_SPACES_REMOVE_DEVICE: 'syncspaces:remove-device',
  SYNC_SPACES_EVENT: 'syncspaces:event',
  // In-app GitHub device-flow sign-in, so enabling Sync never dead-ends on a missing gh. connect-start polls in main and pushes
  // GITHUB_CONNECT_DONE when it settles.
  GITHUB_STATUS: 'github:status',
  GITHUB_CONNECT_START: 'github:connect-start',
  GITHUB_CONNECT_CANCEL: 'github:connect-cancel',
  GITHUB_INSTALL_GH: 'github:install-gh',
  GITHUB_DISCONNECT: 'github:disconnect', // clears the app's stored token (Connected accounts)
  GITHUB_CONNECT_DONE: 'github:connect-done', // push: {ok, login?, error?}
  // Multi-window detach subsystem (Renderer <-> Main)
  WINDOW_GET_ID: 'window:get-id',
  WINDOW_DIRECTORY_UPDATED: 'window:directory-updated',
  WINDOW_GET_DIRECTORY: 'window:get-directory',
  WINDOW_LEADER_CHANGED: 'window:leader-changed',
  WINDOW_OPEN_DETACHED: 'window:open-detached',
  WINDOW_FOCUS_AND_SWITCH: 'window:focus-and-switch',
  SESSION_OWNERSHIP_ACQUIRED: 'session:ownership-acquired',
  SESSION_OWNERSHIP_LOST: 'session:ownership-lost',
  // Pull half of SESSION_OWNERSHIP_ACQUIRED: a torn-off window gets its session before its renderer can subscribe, and Electron
  // drops a send with no listener, so the renderer asks once mounted. Returns SessionOwnershipAcquired[] and clears it.
  DETACH_CLAIM_PENDING: 'detach:claim-pending',
  // The ONE way a screen is filled (session-open.ts): invoke({ sessionId, have?, pty? }) → the newest page, the record's recent
  // past and what only memory holds, or just the events a reconnecting screen missed.
  SESSION_OPEN: 'session:open',
  // Ends a phone's watch of ONE session (`session:open` starts it). A phone watches its screen's conversation plus a few recent
  // ones; everything else reaches it only as `session:summary`.
  SESSION_UNWATCH: 'session:unwatch',
  SESSION_SEND_OUTCOMES: 'session:send-outcomes',
  // Push to everyone: small per-session facts behind the strip's dots, so a phone can colour a session it does not watch.
  SESSION_SUMMARY: 'session:summary',
  // Numbered per-session push of the lines and live facts the host's record publishes (queue, model label, dividers, compaction
  // spinner, prompt cards). Payload `SessionLive` (shared/session-live-types.ts). Screens draw them; none infers them.
  SESSION_LIVE: 'session:live',
  // Push `{ sessionId, mode }`: a Claude Code session's permission mode as the HOST read it off the terminal. Android's own
  // runtime pushes the same name, so one handler serves both.
  SESSION_PERMISSION_MODE: 'session:permission-mode',
  // Push to ONE window: its fill never completed (the hold expired), so it must fill that conversation again.
  SESSION_REFILL: 'session:refill',
  // Mesh watching (main -> a window that shows a chat running on another device): that chat's connection state, as data. Nothing draws it yet. Never sent to a phone.
  SESSION_WATCH_STATE: 'session:watch-state',
  // The asks still open in a session, replayed at the end of every fill (a push in the answer's `after`, never sent by itself).
  HOOK_REPLAY_COMPLETE: 'hook:replay-complete',
  SESSION_DETACH_START: 'session:detach-start',
  // Live tear-off: spawn the peer window mid-drag, then stream cursor positions via SESSION_DRAG_WINDOW_MOVE until release.
  SESSION_DETACH_LIVE: 'session:detach-live',
  SESSION_DRAG_WINDOW_MOVE: 'session:drag-window-move',
  SESSION_DRAG_STARTED: 'session:drag-started',
  SESSION_DRAG_ENDED: 'session:drag-ended',
  SESSION_DRAG_DROPPED: 'session:drag-dropped',
  SESSION_DRAG_ADOPT: 'session:drag-adopt',
  SESSION_DRAG_RELEASE_STUCK: 'session:drag-release-stuck',
  SESSION_DROP_RESOLVE: 'session:drop-resolve',
  CROSS_WINDOW_CURSOR: 'session:cross-window-cursor',
  // The most recent PAGE_TURNS turns of history, or the page before a cursor. A screen fills through SESSION_OPEN.
  TRANSCRIPT_PAGE: 'transcript:page',
  // "Save as document": the whole chat as a Markdown file.
  SESSION_EXPORT_DOCUMENT: 'session:export-document',
  // Appearance sync across peer windows: main applies it to the OTHER renderers without re-broadcasting.
  APPEARANCE_BROADCAST: 'appearance:broadcast',
  APPEARANCE_SYNC: 'appearance:sync',
  APPEARANCE_GET_FAVORITE_THEMES: 'appearance:get-favorite-themes',
  APPEARANCE_FAVORITE_THEME: 'appearance:favorite-theme',
  // Buddy floater (desktop only)
  BUDDY_SHOW: 'buddy:show',
  BUDDY_HIDE: 'buddy:hide',
  BUDDY_TOGGLE_CHAT: 'buddy:toggle-chat',
  BUDDY_SET_SESSION: 'buddy:set-session',
  BUDDY_GET_VIEWED_SESSION: 'buddy:get-viewed-session',
  // Drag events are fire-and-forget: ~60/sec, and invoke() round-trips would starve the renderer.
  BUDDY_MOVE_MASCOT: 'buddy:move-mascot',
  // Capture the desktop without the buddy windows and push the PNG's path on BUDDY_ATTACH_FILE. Main does it because the
  // renderer cannot hide Electron windows.
  BUDDY_CAPTURE_DESKTOP: 'buddy:capture-desktop',
  // Main → chat renderer: InputBar attaches the file.
  BUDDY_ATTACH_FILE: 'buddy:attach-file',
  // Buddy action bar, dismiss, dock/peek. DRAG_ENDED: the mascot was released, so main runs edge-snap detection.
  BUDDY_DRAG_ENDED: 'buddy:drag-ended',
  // Is the pointer over the mascot's drawn body? Main toggles click-through on it.
  BUDDY_MASCOT_HIT: 'buddy:mascot-hit',
  // Restore + focus the main window and switch it to the buddy's viewed session.
  BUDDY_OPEN_MAIN: 'buddy:open-main',
  // Hide the buddy for this app run only (preference stays enabled).
  BUDDY_DISMISS: 'buddy:dismiss',
  BUDDY_GET_STATUS: 'buddy:get-status',
  // Main → all windows: { dismissed, visible } so open Settings panels update live.
  BUDDY_STATUS_CHANGED: 'buddy:status-changed',
  // Main → bar renderer: fade the action bar in/out (window stays shown; CSS animates).
  BUDDY_BAR_STATE: 'buddy:bar-state',
  // Main → mascot renderer: dock/peek state for the sink animation + peek pose.
  BUDDY_MASCOT_STATE: 'buddy:mascot-state',
  // Main → chat renderer: entrance/exit animation cue around show/hide.
  BUDDY_CHAT_STATE: 'buddy:chat-state',
  // The chat's two sizes: the bar asks main to switch, and main tells the chat and the bar which it now is.
  BUDDY_TOGGLE_CHAT_SIZE: 'buddy:toggle-chat-size',
  BUDDY_CHAT_SIZE: 'buddy:chat-size',
  // On native Wayland an app cannot move its own windows, so the buddy cannot be dragged; a KWin script can. These ask whether
  // it is needed/present, install it and remove it. No Android or remote presence, on purpose (noted in bridge-surface.test.ts).
  BUDDY_HELPER_STATUS: 'buddy:helper-status',
  BUDDY_INSTALL_HELPER: 'buddy:install-helper',
  BUDDY_REMOVE_HELPER: 'buddy:remove-helper',
  // Main → main window: switch active session (sent by buddy:open-main).
  SESSION_FOCUS_REQUEST: 'session:focus-request',
  // Main → the owning window: the buddy chat is showing this session, so its reply is seen (no blue dot).
  SESSION_SEEN_IN_BUDDY: 'session:seen-in-buddy',
  SESSION_ATTENTION_SUMMARY: 'session:attention-summary',
  ATTENTION_REPORT: 'attention:report',
  ATTENTION_GET_SUMMARY: 'attention:get-summary',
  // Every screen says what it has in front; the computer plays the ready sound on one window and every phone.
  ATTENTION_PRESENCE: 'attention:presence',
  ATTENTION_CHIME: 'attention:chime',
  // Computer alerts: this computer's own windows only.
  ALERTS_GET: 'alerts:get',
  ALERTS_SET: 'alerts:set',
  ALERTS_TEST: 'alerts:test',
  // Settings → Development (bug report, contribute, known issues)
  DEV_LOG_TAIL: 'dev:log-tail',
  DEV_DIAGNOSTICS: 'dev:diagnostics',
  DEV_SUMMARIZE_ISSUE: 'dev:summarize-issue',
  DEV_SUBMIT_ISSUE: 'dev:submit-issue',
  // Managed development workspace
  DEV_SETUP_WORKSPACE: 'dev:setup-workspace',
  DEV_SETUP_STATUS: 'dev:setup-status',
  DEV_SETUP_CLEAR: 'dev:setup-clear',
  DEV_OPEN_SESSION_IN: 'dev:open-session-in',
  // Not app:restart: other restart-required settings can reuse this channel.
  PERFORMANCE_GET_CONFIG: 'performance:get-config',
  PERFORMANCE_SET_CONFIG: 'performance:set-config',
  // Is the window drawn without the graphics chip? (main/drawing-status.ts.) Pull once, push on change.
  PERFORMANCE_DRAWING: 'performance:drawing',
  PERFORMANCE_DRAWING_CHANGED: 'performance:drawing-changed',
  APP_RESTART: 'app:restart',
  // The assistant's Browser (what a phone may use: main/ipc/browser.ts). BROWSER_STATE_CHANGED goes to every window,
  // BROWSER_FRAME ONLY to the window watching that conversation, BROWSER_INFO_CHANGED on settings/install change.
  BROWSER_STATE: 'browser:state',
  BROWSER_INFO: 'browser:info',
  BROWSER_WATCH: 'browser:watch',
  BROWSER_UNWATCH: 'browser:unwatch',
  BROWSER_FRAME_ACK: 'browser:frame-ack',
  BROWSER_ANSWER: 'browser:answer',
  BROWSER_OPEN_WINDOW_FOR_HANDOFF: 'browser:open-window-for-handoff',
  BROWSER_SET_SHOW_WINDOW: 'browser:set-show-window',
  BROWSER_UPDATE_SETTINGS: 'browser:update-settings',
  BROWSER_REMOVE_SITE: 'browser:remove-site',
  BROWSER_CLEAR_SIGNINS: 'browser:clear-signins',
  BROWSER_STOP: 'browser:stop',
  BROWSER_CLOSE_SESSION: 'browser:close-session',
  BROWSER_DOWNLOAD: 'browser:download',
  BROWSER_CANCEL_DOWNLOAD: 'browser:cancel-download',
  BROWSER_CHECK_MY_CHROME: 'browser:check-my-chrome',
  BROWSER_OPEN: 'browser:open',
  BROWSER_INPUT: 'browser:input',
  BROWSER_VIEW_SIZE: 'browser:view-size',
  BROWSER_SELECTION: 'browser:selection',
  BROWSER_CAPTURE: 'browser:capture',
  BROWSER_STATE_CHANGED: 'browser:state-changed',
  BROWSER_FRAME: 'browser:frame',
  BROWSER_INFO_CHANGED: 'browser:info-changed',
  // Media making: the money card's answer and the made files' info/bytes, by chat (main/ipc/media.ts).
  MEDIA_ANSWER: 'media:answer',
  MEDIA_INFO: 'media:info',
  MEDIA_READ: 'media:read',
  MEDIA_OPEN_FILE: 'media:open-file',
  MEDIA_REVEAL_FILE: 'media:reveal-file',
  MEDIA_SAVE_AS: 'media:save-as',
  MEDIA_CLEAR_UNCONFIRMED: 'media:clear-unconfirmed',
  MEDIA_STOP_VIDEO: 'media:stop-video',
  RECORDING_SAVE: 'recording:save',
  RECORDING_DELETE: 'recording:delete',
  // Read aloud: the voice setting and reading a message.
  MEDIA_PREFS_GET: 'media:prefs-get',
  MEDIA_PREFS_SET: 'media:prefs-set',
  TTS_STATUS: 'tts:status',
  TTS_DOWNLOAD: 'tts:download',
  TTS_SPEAK: 'tts:speak',
  TTS_STOP: 'tts:stop',
  TTS_ACK: 'tts:ack',
  TTS_CHUNK: 'tts:chunk',   // push (the built-in voice's sound, its download progress, how a reading ended)
  // System namespace — hardware back button bridge (Android only)
  SYSTEM_NOTIFY_STACK_STATE: 'system:notify-stack-state',
  SYSTEM_BACK: 'system:back',
  // Native runtime: capability probe.
  NATIVE_SUPPORTED: 'native:supported',
  // Native session I/O and provider management
  NATIVE_SEND: 'native:send',
  // Cancel or edit a queued message → boolean.
  NATIVE_QUEUE_REMOVE: 'native:queue-remove',
  // "Send now" on a waiting message: stops the current task and sends this next.
  NATIVE_QUEUE_SEND_NOW: 'native:queue-send-now',
  NATIVE_INTERRUPT: 'native:interrupt',
  // Stalled-turn Retry: re-runs the ONE parked step; unlike interrupt it never cascades to specialists or cancels asks.
  NATIVE_RETRY: 'native:retry',
  NATIVE_CONTINUE_TURN: 'native:continue-turn',
  NATIVE_STARTUP_ACTION: 'native:startup-action',
  // User /compact: invoke, because a refusal carries {ok, reason}.
  NATIVE_COMPACT: 'native:compact',
  // /clear as a context barrier; {ok, reason}.
  NATIVE_CLEAR: 'native:clear',
  NATIVE_INVOKE_SKILL: 'native:invoke-skill',
  NATIVE_SET_BINDING: 'native:set-binding',
  // Fit-checked switch from the model picker.
  NATIVE_SWITCH_MODEL: 'native:switch-model',
  NATIVE_SET_CONTEXT_SIZE: 'native:set-context-size',
  // The model picker's Effort row for a built-in chat: how hard the model thinks, saved per chat.
  NATIVE_SET_EFFORT: 'native:set-effort',
  NATIVE_SET_PERMISSION_MODE: 'native:set-permission-mode',
  // Seeds the StatusBar chip on create/resume.
  NATIVE_GET_PERMISSION_MODE: 'native:get-permission-mode',
  // Push { sessionId, mode } on every seed or change; corrects a get that answered before the session had its mode.
  NATIVE_PERMISSION_MODE: 'native:permission-mode',
  NATIVE_GET_CONTEXT_PREFERENCES: 'native:get-context-preferences',
  NATIVE_SET_CONTEXT_PREFERENCES: 'native:set-context-preferences',
  NATIVE_GET_STEP_GUARD: 'native:get-step-guard',
  NATIVE_SET_STEP_GUARD: 'native:set-step-guard',
  NATIVE_GET_SPEND_PAUSE: 'native:get-spend-pause',
  NATIVE_SET_SPEND_PAUSE: 'native:set-spend-pause',
  NATIVE_GET_AUTO_CHECK: 'native:get-auto-check',
  NATIVE_SET_AUTO_CHECK: 'native:set-auto-check',
  NATIVE_SESSIONS_LIST: 'native:sessions-list',
  NATIVE_KILL_SHELL: 'native:kill-shell',   // the Bash card's Stop button
  // The admin-password card's Confirm button; the boolean tells it whether to show the ask as ended.
  NATIVE_SUBMIT_ADMIN_PASSWORD: 'native:submit-admin-password',
  // "What the assistant was given": the session-start inventory push, and an on-demand read of one file (bodies are too big to push).
  NATIVE_SESSION_CONTEXT: 'native:session-context',
  NATIVE_SESSION_CONTEXT_TEXT: 'native:session-context-text',
  PROVIDER_LIST: 'provider:list',
  PROVIDER_UPSERT: 'provider:upsert',
  PROVIDER_REMOVE: 'provider:remove',
  PROVIDER_TEST: 'provider:test',
  PROVIDER_SET_KEY: 'provider:set-key',
  PROVIDER_CATALOG: 'provider:catalog',
  PROVIDER_SERVICES: 'provider:services',
  PROVIDER_REFRESH_CATALOG: 'provider:refresh-catalog',
  PROVIDER_AGY_SKILLS_STATUS: 'provider:agy-skills-status', // what the last Antigravity skills import brought across, and what it could not
  PROVIDER_AGY_REFRESH_USAGE: 'provider:agy-refresh-usage', // ask for newer Antigravity plan limits (answered with them; status:data carries them too, as agyUsage)
  // Sign in with ChatGPT. status → ChatGptAccountStatus; the verbs → boolean or a THROWN sentence the card shows verbatim.
  // With YOUCODED_CHATGPT=0 the handlers stay registered and answer signed-out / false.
  CHATGPT_STATUS: 'chatgpt:status',
  CHATGPT_SIGN_IN: 'chatgpt:sign-in',
  CHATGPT_CANCEL_SIGN_IN: 'chatgpt:cancel-sign-in',
  CHATGPT_SIGN_OUT: 'chatgpt:sign-out',
  // Tool connections (main/ipc/mcp.ts). Saved keys are never answered back.
  MCP_LIST: 'mcp:list',
  MCP_CHECK: 'mcp:check',
  MCP_SAVE: 'mcp:save',
  MCP_SET_ENABLED: 'mcp:set-enabled',
  MCP_REMOVE: 'mcp:remove',
  MCP_SIGN_IN: 'mcp:sign-in',
  MCP_CANCEL_SIGN_IN: 'mcp:cancel-sign-in',
  MCP_SIGN_OUT: 'mcp:sign-out',
  MCP_SIGN_IN_STATUS: 'mcp:sign-in-status',
  // Sign in with OpenRouter: status → OpenRouterSignInStatus; sign-in / cancel → boolean or a THROWN sentence.
  OPENROUTER_SIGN_IN_STATUS: 'openrouter:sign-in-status',
  OPENROUTER_SIGN_IN: 'openrouter:sign-in',
  OPENROUTER_CANCEL_SIGN_IN: 'openrouter:cancel-sign-in',
  // What was used, by day, provider and model (usage view, computer only): history and the limits/balances now.
  USAGE_HISTORY: 'usage:history',
  USAGE_ACCOUNTS: 'usage:accounts',
  // Antigravity's Google sign-in (main/agy/account.ts). status ({refresh?: true} re-asks) → AgyAccountStatus; verbs → boolean or a
  // THROWN sentence. sign-in answers true once the browser was asked for; its end is read from status.
  ANTIGRAVITY_STATUS: 'antigravity:status',
  ANTIGRAVITY_SIGN_IN: 'antigravity:sign-in',
  ANTIGRAVITY_CANCEL_SIGN_IN: 'antigravity:cancel-sign-in',
  ANTIGRAVITY_SIGN_OUT: 'antigravity:sign-out',
  // Runs Google's Antigravity installer (main/agy/install.ts). Payload {noticeAccepted?: true} = the first-use notice was just
  // accepted on this screen. → { success, error? (the installer's words), notice?: 'required', plugin? }.
  ANTIGRAVITY_INSTALL: 'antigravity:install',
  // YouCoded's optional plugin inside Antigravity (main/agy/reporter-plugin.ts): status → AgyReporterStatus or null; the verbs → AgyReporterResult.
  ANTIGRAVITY_PLUGIN_STATUS: 'antigravity:plugin-status',
  ANTIGRAVITY_PLUGIN_INSTALL: 'antigravity:plugin-install',
  ANTIGRAVITY_PLUGIN_REMOVE: 'antigravity:plugin-remove',
  // Claude Code's own sign-in, read live. {refresh?: true} drops the cache. No sign-OUT on purpose: Claude Code owns its login
  // and the app cannot clear it.
  CLAUDE_CODE_STATUS: 'claude-code:status',
  // Install Claude Code on demand. Desktop and remote desktop only.
  CLAUDE_CODE_INSTALL: 'claude-code:install',
  // PUSH: how far that download has got (a ClaudeInstallProgress, shared/claude-install-types.ts), to every window and phone.
  CLAUDE_CODE_INSTALL_PROGRESS: 'claude-code:install-progress',
  // Opens the browser through `claude auth login` and answers true once open (a THROWN sentence when no link appeared).
  // The end of the sign-in is read from CLAUDE_CODE_STATUS.
  CLAUDE_CODE_SIGN_IN: 'claude-code:sign-in',
  CLAUDE_CODE_CANCEL_SIGN_IN: 'claude-code:cancel-sign-in',
  // Is this computer online? → { online }.
  NETWORK_CHECK: 'network:check',
  // The Mesh's Devices screens (main/ipc/mesh.ts; only answer anything when the Mesh switch is on).
  MESH_STATE: 'mesh:state',
  MESH_ADD_OPEN: 'mesh:add-open',
  MESH_ADD_CLOSE: 'mesh:add-close',
  MESH_ADD_DECIDE: 'mesh:add-decide',
  MESH_JOIN: 'mesh:join',
  MESH_JOIN_DECIDE: 'mesh:join-decide',
  MESH_JOIN_CANCEL: 'mesh:join-cancel',
  MESH_REMOVE_PREVIEW: 'mesh:remove-preview',
  MESH_REMOVE: 'mesh:remove',
  MESH_STALE_ANSWER: 'mesh:stale-answer',
  MESH_NOTICES: 'mesh:notices',
  MESH_NOTICES_ACK: 'mesh:notices-ack',
  // The Resume list's chats from every paired device: where each runs, open one, "Continue here".
  MESH_CHATS: 'mesh:chats',
  // a visiting browser's own narrow calls: the bar over a chat that did not start here (ipc/mesh.ts)
  MESH_VISIT_RECORD: 'mesh:visit-record',
  MESH_VISIT_TRY_AGAIN: 'mesh:visit-try-again',
  MESH_VISIT_STARTED: 'mesh:visit-started',
  MESH_VISIT_SEND_BACK: 'mesh:visit-send-back',
  MESH_OPEN_CHAT: 'mesh:open-chat',
  MESH_CANCEL_OPEN_CHAT: 'mesh:cancel-open-chat',
  MESH_CONTINUE_HERE: 'mesh:continue-here',
  MESH_UNSENT: 'mesh:unsent',
  MESH_RESUME_SECOND_VERSION: 'mesh:resume-second-version',
  MESH_DELETE_SECOND_VERSION: 'mesh:delete-second-version',
  MESH_MOVE_FACTS: 'mesh:move-facts',
  MESH_MOVE_CHAT: 'mesh:move-chat',
  MESH_CANCEL_MOVE: 'mesh:cancel-move',
  MESH_NEW_CHAT_OFFER: 'mesh:new-chat-offer',
  MESH_NEW_CHAT_START: 'mesh:new-chat-start',
  MESH_UPLOAD_ATTACHMENT: 'mesh:upload-attachment',
  // Destin, watching deck W-13: full parity. A READ asked of the device running a watched chat (its plan menu, its model list).
  MESH_WATCH_CALL: 'mesh:watch-call',
  MESH_WATCH_TERMINAL: 'mesh:watch-terminal',
  // "Copy this chat's project to this device" (engine only): the confirmation's facts, the start (a job id), a cancel, and the main -> window progress / done / failed event.
  MESH_FETCH_PROJECT_FACTS: 'mesh:fetch-project-facts',
  MESH_FETCH_PROJECT: 'mesh:fetch-project',
  MESH_FETCH_PROJECT_CANCEL: 'mesh:fetch-project-cancel',
  MESH_OTHER_PROJECTS: 'mesh:other-projects',
  MESH_FETCH_PROJECT_ACTIVE: 'mesh:fetch-project-active',
  MESH_FETCH_PROJECT_EVENT: 'mesh:fetch-project-event',
  // Sync problems (owner deck project-copy-3 Q-1): read the projects whose sync needs a person, re-create sync for one, and the main -> window "ask again" push (no payload).
  MESH_SYNC_PROBLEMS: 'mesh:sync-problems',
  MESH_RESETUP_PROJECT: 'mesh:resetup-project',
  MESH_RENAME_FOR_WINDOWS: 'mesh:rename-for-windows',
  MESH_LOCATE_PROJECT: 'mesh:locate-project',
  // One-time restore of chats from GitHub (main plus every mesh-backup branch) into the running Mesh, for a fresh device. Window-only; needs a screen to call it.
  MESH_RESTORE_FROM_GITHUB: 'mesh:restore-from-github',
  MESH_RESTORE_FROM_BACKUP: 'mesh:restore-from-backup',
  MESH_BACKUP_NOW: 'mesh:backup-now',
  MESH_SYNC_PROBLEMS_CHANGED: 'mesh:sync-problems-changed',
  // The window tells the app log that a chat switched to its project's files (the renderer's own console lines never reach desktop.log). Carries nothing: no chat id, no text.
  MESH_NOTE_SWITCHED: 'mesh:note-switched',
  /** main -> window: there may be a new "added by" / "removed by" notice to ask for. No payload. */
  MESH_NOTICES_CHANGED: 'mesh:notices-changed',
  MESH_SETTINGS_ARRIVED: 'mesh:settings-arrived',
  // Everything `mesh:state` answers, pushed whole, so a screen never polls for it.
  MESH_STATE_CHANGED: 'mesh:state-changed',
  MESH_PROJECT_FILES: 'mesh:project-files',
  MESH_WATCHED_FILES: 'mesh:watched-files',
  MESH_PROJECT_FILE_GET: 'mesh:project-file-get',
  MESH_PROJECT_FILE_STOP: 'mesh:project-file-stop',
  MESH_TRASH_LIST: 'mesh:trash-list',
  MESH_TRASH_RESTORE: 'mesh:trash-restore',
  MESH_TRASH_RESTORE_ALL: 'mesh:trash-restore-all',
  MESH_BATTERY_EXEMPTION_STATUS: 'mesh:battery-exemption-status',
  MESH_BATTERY_EXEMPTION_REQUEST: 'mesh:battery-exemption-request',
  MESH_BATTERY_ASK_SHOWN: 'mesh:battery-ask-shown',
  MESH_BATTERY_ASK_SHOWN_SET: 'mesh:battery-ask-shown-set',
  MESH_DIRECT_GET: 'mesh:direct-get',
  MESH_DIRECT_SET: 'mesh:direct-set',
  MESH_SET_CLOUD_CACHING: 'mesh:set-cloud-caching',
  MESH_SET_KEEP_OLD_CHATS: 'mesh:set-keep-old-chats',
  MESH_RENAME_DEVICE: 'mesh:rename-device',
  MESH_MAKE_SUPER_HOST: 'mesh:make-super-host',
  MESH_REMOVE_SUPER_HOST: 'mesh:remove-super-host',
  MESH_DIRECT_ASK_SHOWN: 'mesh:direct-ask-shown',
  MESH_DIRECT_ASK_SHOWN_SET: 'mesh:direct-ask-shown-set',
  // WebSearch providers: list the upgradeable backends (hasKey flags), set/remove the encrypted key; test never throws.
  SEARCH_LIST: 'search:list',
  SEARCH_SET_KEY: 'search:set-key',
  SEARCH_REMOVE_KEY: 'search:remove-key',
  SEARCH_TEST: 'search:test',
  // YouCoded Pages (shared/pages-types.ts PagesBridge)
  PAGES_LIST: 'pages:list',
  PAGES_GET: 'pages:get',
  PAGES_SET_PINNED: 'pages:set-pinned',
  PAGES_SET_DATA: 'pages:set-data',
  PAGES_CHANGED: 'pages:changed',
  // Connections, keys and the one door out of a page
  PAGES_APPROVE: 'pages:approve',
  PAGES_REMOVE_CONNECTION: 'pages:remove-connection',
  PAGES_OPEN_WEBSITE: 'pages:open-website',
  PAGES_FORGET_OPEN_SITE: 'pages:forget-open-site',
  // The page's assistant (pages-finish step 3): its chats, and its versions with Put back.
  PAGES_ASSISTANT_CHATS: 'pages:assistant-chats',
  PAGES_VERSIONS: 'pages:versions',
  PAGES_RESTORE_VERSION: 'pages:restore-version',
  // ---- A page's files (pages-finish step 2): the door, the Choose folder window, Page settings, the phone's chooser ----
  PAGES_FILES: 'pages:files',
  PAGES_CHOOSE_FOLDER: 'pages:choose-folder',
  PAGES_SET_FOLDER: 'pages:set-folder',
  PAGES_FORGET_FILE: 'pages:forget-file',
  PAGES_LIST_FOLDER: 'pages:list-folder',
  PAGES_REFRESH: 'pages:refresh',
  PAGES_SAVED_KEYS: 'pages:saved-keys',
  PAGES_DELETE_SAVED_KEY: 'pages:delete-saved-key',
  PAGES_FETCH: 'pages:fetch',
  PAGES_PLAID: 'pages:plaid', // bank balances via main/pages/plaid.ts, desktop only
  PAGES_RUN_PROGRAM: 'pages:run-program',
  PAGES_STOP_PROGRAMS: 'pages:stop-programs',
  // Live sockets and camera video a page holds through main; events ride PAGES_SOCKET_EVENT.
  PAGES_SOCKET_OPEN: 'pages:socket-open',
  PAGES_SOCKET_SEND: 'pages:socket-send',
  PAGES_SOCKET_CLOSE: 'pages:socket-close',
  PAGES_SOCKET_PING: 'pages:socket-ping',
  PAGES_SOCKET_EVENT: 'pages:socket-event',
  PAGES_VIDEO_START: 'pages:video-start',
  PAGES_VIDEO_STOP: 'pages:video-stop',
  PAGES_VIDEO_PING: 'pages:video-ping',
  // Delete a page with its versions and chat list; each linked automation is deleted or kept (pages-finish step 4).
  PAGES_DELETE: 'pages:delete',
  // ---- Pages sharing (task 16) — shared/page-share-types.ts PageShareBridge; main/ipc/page-sharing.ts ----
  PAGESHARE_PREPARE: 'pageshare:prepare',
  PAGESHARE_DISCARD: 'pageshare:discard',
  PAGESHARE_PUBLISH: 'pageshare:publish',
  PAGESHARE_PACKAGE_BYTES: 'pageshare:package-bytes',
  PAGESHARE_SAVE_FILE: 'pageshare:save-file',
  PAGESHARE_CHOOSE_FILE: 'pageshare:choose-file',
  PAGESHARE_UPLOAD: 'pageshare:upload',
  PAGESHARE_INSPECT: 'pageshare:inspect',
  PAGESHARE_ADD: 'pageshare:add',
  PAGESHARE_UPDATES: 'pageshare:updates',
  PAGESHARE_LISTING: 'pageshare:listing', // read: the marketplace's own description of the page this one was published as (null when it does not know)
  PAGESHARE_BROWSE: 'pageshare:browse', // read: every page published in the marketplace, for its Pages tab
  PAGESHARE_STATE: 'pageshare:state', // read: is this page shared, with a link or in the marketplace, and has it changed since
  PAGESHARE_UPDATE_APPLY: 'pageshare:update-apply',
  PAGESHARE_KEEP_CHANGES: 'pageshare:keep-changes',
  PAGESHARE_NOTES: 'pageshare:notes', // read: the notes for the assistant that came with someone else's page
  PAGESHARE_ANSWER_NOTES: 'pageshare:answer-notes', // Allow / Don't use for exactly those notes
  PAGESHARE_UPDATE_CHANGED: 'pageshare:update-changed', // push: the list of pages with a newer version changed
  // ---- The walled-off address (pages sharing task 18) — shared/wall-types.ts WallBridge; main/ipc/wall.ts ----
  WALL_OPEN: 'wall:open',
  WALL_CLOSE: 'wall:close',
  // ---- Automations (pages-finish step 4) — shared/automation-types.ts AutomationsBridge ----
  AUTOMATIONS_LIST: 'automations:list',
  AUTOMATIONS_RUNS: 'automations:runs',
  AUTOMATIONS_SAVE: 'automations:save',
  AUTOMATIONS_SET_ENABLED: 'automations:set-enabled',
  AUTOMATIONS_RUN_NOW: 'automations:run-now',
  AUTOMATIONS_STOP: 'automations:stop',
  AUTOMATIONS_ANSWER: 'automations:answer',
  AUTOMATIONS_REMOVE: 'automations:remove',
  AUTOMATIONS_TRANSCRIPT: 'automations:transcript',
  AUTOMATIONS_CHANGED: 'automations:changed',
  AUTOMATIONS_PROPOSED: 'automations:proposed', // push: a draft the assistant proposed, for the check popup
  AUTOMATIONS_PAGE_START: 'automations:page-start', // a page's own button or event
  // Saved "Always allow" rules: list, remove, remove-project. Keyed by PROJECT SLUG, not cwd: permissions.json does not store
  // the cwd for older entries and the slug is lossy.
  // fs:read-head: first bytes of a user-chosen file for a preview tile, capped in main (shared/read-head.ts); sensitive paths refused.
  FS_READ_HEAD: 'fs:read-head',
  FS_PLACES: 'fs:places',
  FS_LIST: 'fs:list',
  FS_SEARCH: 'fs:search',
  FILE_UPLOAD: 'file:upload',
  // The message box's "@" file list and long-paste card (computer windows only).
  FS_FIND_FILES: 'fs:find-files',
  FS_SAVE_PASTED_TEXT: 'fs:save-pasted-text',
  PERMISSIONS_LIST: 'permissions:list',
  PERMISSIONS_REMOVE: 'permissions:remove',
  PERMISSIONS_REMOVE_PROJECT: 'permissions:remove-project',
  // Specialists. list ALWAYS re-reads the definition folders, so a just-dropped file shows. specialists:event is a push triggered
  // by the delegation ledger's own write, never by a handler here.
  SPECIALISTS_LIST: 'specialists:list',
  SPECIALISTS_DELEGATED_GET: 'specialists:delegated-get',
  SPECIALISTS_DELEGATED_SET: 'specialists:delegated-set',
  SPECIALISTS_STEER: 'specialists:steer',
  SPECIALISTS_INTERRUPT: 'specialists:interrupt',
  // The editor in Settings: this computer's own window only, since these files decide what a helper may do.
  SPECIALISTS_READ: 'specialists:read',
  SPECIALISTS_SAVE: 'specialists:save',
  SPECIALISTS_DELETE: 'specialists:delete',
  SPECIALISTS_EVENT: 'specialists:event',
  // The person's own assistants (main/harness/preset-store.ts). Phones may list them; save and remove are desktopOnly.
  ASSISTANTS_LIST: 'assistants:list',
  ASSISTANTS_SAVE: 'assistants:save',
  ASSISTANTS_REMOVE: 'assistants:remove',
  // Outside agents (Settings → Specialists → Other agents). The computer's own window only.
  LINKED_AGENTS_LIST: 'linked-agents:list',
  LINKED_AGENTS_SET_ENABLED: 'linked-agents:set-enabled',
  LINKED_AGENTS_ADD: 'linked-agents:add',
  LINKED_AGENTS_REMOVE: 'linked-agents:remove',
  // Local llama.cpp engine
  ENGINE_STATUS: 'engine:status',
  ENGINE_INSTALL: 'engine:install',
  ENGINE_RESTART: 'engine:restart',
  // Push events (no id): install progress + run-state transitions.
  ENGINE_INSTALL_PROGRESS: 'engine:install-progress',
  ENGINE_STATUS_CHANGED: 'engine:status-changed',
  // Model manager
  ENGINE_SET_BACKEND: 'engine:set-backend',
  ENGINE_SET_CONTEXT: 'engine:set-context',   // context-length knob
  // One write for every engine-wide setting { contextSize?, speed? }, applied only once no reply is streaming.
  // ENGINE_SET_CONTEXT is a thin alias onto this.
  ENGINE_SET_CONFIG: 'engine:set-config',
  // Opens a plain shell in the calling window's folder and TYPES the command; the user presses Enter. → { sessionId }.
  ENGINE_RUN_IN_TERMINAL: 'engine:run-in-terminal',
  // What a faster engine build needs installed first (Linux ROCm).
  ENGINE_PREREQS: 'engine:prereqs',
  // Graphics chips, cores and this computer's name, for the every-model settings window.
  ENGINE_SETTINGS_FACTS: 'engine:settings-facts',
  MODELS_CURATED: 'models:curated',
  MODELS_SEARCH: 'models:search',
  MODELS_QUANTS: 'models:quants',
  MODELS_DOWNLOAD: 'models:download',
  MODELS_DOWNLOAD_CANCEL: 'models:download-cancel',
  MODELS_DOWNLOAD_PROGRESS: 'models:download-progress',  // push
  MODELS_DELETE: 'models:delete',
  MODELS_INSTALLED: 'models:installed',
  // Resume an interrupted download from its manifest → { downloadId }.
  MODELS_RESUME: 'models:resume',
  // Per-model settings and vision. The read is the stored shape: the dialog also shows `pendingApply` and `lastLoadError`.
  MODELS_SETTINGS: 'models:settings',
  // The patch is ModelSettingsWrite. `dismissMemoryWarning` is a signal, not a value: only main can resolve the effective context length.
  MODELS_SET_SETTINGS: 'models:set-settings',
  // What one model's file can do (read); put back what the last save replaced; one fixed timed task (both write).
  MODELS_SETTINGS_FACTS: 'models:settings-facts',
  MODELS_UNDO_LAST_CHANGE: 'models:undo-last-change',
  MODELS_SPEED_TEST: 'models:speed-test',
  // Fetch a local model's vision projector → { downloadId }; progress on models:download-progress.
  MODELS_ADD_VISION: 'models:add-vision',
  // Extra model folders. `models:folders` is a read; the writes are the computer's alone (a phone cannot reach its drives).
  MODELS_FOLDERS: 'models:folders',
  MODELS_ADD_FOLDER: 'models:add-folder',
  MODELS_REMOVE_FOLDER: 'models:remove-folder',
  MODELS_SET_DOWNLOAD_FOLDER: 'models:set-download-folder',
  ENDPOINTS_DETECT: 'endpoints:detect',
  // Model memory lifecycle: per-model residency and guards
  ENGINE_MODELS: 'engine:models',                 // invoke → EngineModel[] with live state
  NATIVE_MODEL_STATE: 'native:model-state',       // push → per-session bound-model state
  AGY_SIDE_UPDATE: 'agy:side-update',             // push → one Antigravity side update (usage, commands, mode, plan…)
  NATIVE_SHELL_EVENT: 'native:shell-event',       // push → one background command's run record changed
  MODELS_MEMORY_CHECK: 'models:memory-check',     // invoke(modelId) → MemoryVerdict
  MODELS_LOAD: 'models:load',                     // invoke(modelId) → true ([Reload Model])
  // Voice prompting
  VOICE_STATUS: 'voice:status',
  VOICE_DOWNLOAD: 'voice:download',
  VOICE_START: 'voice:start',
  VOICE_STOP: 'voice:stop',
  VOICE_CANCEL: 'voice:cancel',
  VOICE_MIC_ACCESS: 'voice:mic-access',
  VOICE_VOCABULARY_GET: 'voice:vocabulary-get',
  VOICE_VOCABULARY_SAVE: 'voice:vocabulary-save',
  VOICE_AUDIO: 'voice:audio',
  VOICE_EVENT: 'voice:event',   // push
  // Hitch recorder, desktop only. Registered by main/hitch-recorder.ts itself; deliberately not in the channel table or phone-reachable.
  PERF_HITCH_BATCH: 'perf:hitch-batch',
  // Office (main/ipc/office.ts). Requests the editor page makes, and the window's answers to main's pushes.
  OFFICE_STATUS: 'office:status',
  OFFICE_CREATE: 'office:create',
  OFFICE_PICK: 'office:pick',
  OFFICE_OPEN: 'office:open',
  OFFICE_INVOKE: 'office:invoke',
  OFFICE_CLOSE: 'office:close',
  OFFICE_VERSIONS: 'office:versions',
  OFFICE_RESTORE: 'office:restore',
  OFFICE_SAVE_COPY: 'office:save-copy',
  OFFICE_RENAME: 'office:rename',
  OFFICE_DUPLICATE: 'office:duplicate',
  OFFICE_FORGET_RECENT: 'office:forget-recent',
  OFFICE_JOURNAL_DONE: 'office:journal-done',
  OFFICE_OTHER_UNSAVED: 'office:other-unsaved',
  OFFICE_PROCEED: 'office:proceed',
  OFFICE_DISMISS: 'office:dismiss',
  OFFICE_COMMENTS_ANSWER: 'office:comments-answer',
  OFFICE_COMMENTS_CHANGED: 'office:comments-changed',
  // Past chats from a ChatGPT or Claude export (main/ipc/chat-import.ts). Desktop window only.
  CHAT_IMPORT_PICK: 'chat-import:pick',
  CHAT_IMPORT_RUN: 'chat-import:run',
  CHAT_IMPORT_PROGRESS: 'chat-import:progress',
  CHAT_IMPORT_CANCEL: 'chat-import:cancel',
  // Pushes from main (no request): a restore replaced the open file; close-time journal request; a refused quit's
  // list; a comment request for the editor.
  OFFICE_CHANGED: 'office:changed',
  OFFICE_JOURNAL_REQUEST: 'office:journal-request',
  OFFICE_UNSAVED_PROMPT: 'office:unsaved-prompt',
  OFFICE_COMMENTS_REQUEST: 'office:comments-request',
  // More channel names.
  MODEL_GET_PREFERENCE: 'model:get-preference',
  MODEL_SET_PREFERENCE: 'model:set-preference',
  APPEARANCE_GET: 'appearance:get',
  APPEARANCE_SET: 'appearance:set',
  MODEL_READ_LAST: 'model:read-last',
  DEFAULTS_GET: 'defaults:get',
  DEFAULTS_SET: 'defaults:set',
  SETTINGS_GET: 'settings:get',
  SETTINGS_SET: 'settings:set',
  SETTINGS_REPAIR_NOTICE: 'settings:repair-notice',
  MODES_GET: 'modes:get',
  MODES_SET: 'modes:set',
  ACCOUNT_START: 'account:start',
  ACCOUNT_POLL: 'account:poll',
  ACCOUNT_SIGNED_IN: 'account:signed-in',
  ACCOUNT_USER: 'account:user',
  ACCOUNT_REFRESH: 'account:refresh',
  ACCOUNT_SIGN_OUT: 'account:sign-out',
  ACCOUNT_SIGN_OUT_ALL: 'account:sign-out-all',
  ACCOUNT_UPDATE_PROFILE: 'account:update-profile',
  ACCOUNT_SET_HANDLE: 'account:set-handle',
  ACCOUNT_DELETE: 'account:delete',
  ACCOUNT_EXPORT: 'account:export',
  SOCIAL_LOOKUP_HANDLE: 'social:lookup-handle',
  SOCIAL_SEND_REQUEST: 'social:send-request',
  SOCIAL_LIST_REQUESTS: 'social:list-requests',
  SOCIAL_ACCEPT_REQUEST: 'social:accept-request',
  SOCIAL_DECLINE_REQUEST: 'social:decline-request',
  SOCIAL_CANCEL_REQUEST: 'social:cancel-request',
  SOCIAL_LIST_FRIENDS: 'social:list-friends',
  SOCIAL_UNFRIEND: 'social:unfriend',
  SOCIAL_BLOCK: 'social:block',
  SOCIAL_UNBLOCK: 'social:unblock',
  SOCIAL_LIST_BLOCKS: 'social:list-blocks',
  SOCIAL_PRESENCE_CONNECT: 'social:presence-connect',
  SOCIAL_PRESENCE_DISCONNECT: 'social:presence-disconnect',
  SOCIAL_PRESENCE_SEND: 'social:presence-send',
  SOCIAL_PRESENCE_EVENT: 'social:presence-event',
  MARKETPLACE_INSTALL: 'marketplace:install',
  MARKETPLACE_THUMB: 'marketplace:thumb',
  MARKETPLACE_THUMB_GET: 'marketplace:thumb:get',
  MARKETPLACE_COMMENT: 'marketplace:comment',
  MARKETPLACE_THEME_LIKE: 'marketplace:theme:like',
  // Report a marketplace item itself, not a review (Apple requires it of apps showing other people's content).
  MARKETPLACE_REPORT_ITEM: 'marketplace:report-item',
  REMOTE_ATTENTION_CHANGED: 'remote:attention-changed',
  ANALYTICS_GET_OPT_IN: 'analytics:get-opt-in',
  ANALYTICS_SET_OPT_IN: 'analytics:set-opt-in',
  // More channel names. Every name belongs in this list, never a bare string in a bridge.
  ARCADE_LEADERBOARD: 'arcade:leaderboard',
  ARCADE_RECORDS: 'arcade:records',
  ARCADE_ROOM_TICKET: 'arcade:room-ticket',
  ARCADE_STATUS: 'arcade:status',
  ARCADE_SUBMIT_SCORE: 'arcade:submit-score',
  ARTIFACTS_APPEND_VERSION: 'artifacts:append-version',
  ARTIFACTS_CHANGED: 'artifacts:changed',
  ARTIFACTS_CHECK_EXISTENCE: 'artifacts:check-existence',
  ARTIFACTS_DELETE_PROJECT: 'artifacts:delete-project',
  ARTIFACTS_DOWNLOAD: 'artifacts:download',
  ARTIFACTS_EXCLUDE: 'artifacts:exclude',
  ARTIFACTS_GET: 'artifacts:get',
  ARTIFACTS_IMPORT_FILE: 'artifacts:import-file',
  ARTIFACTS_INCLUDE_EXTERNAL: 'artifacts:include-external',
  // list-project = files the assistant made or edited; list-all-files = every document in the folder on disk. Never merge them.
  ARTIFACTS_LIST_ALL_FILES: 'artifacts:list-all-files',
  ARTIFACTS_LIST_FOLDER: 'artifacts:list-folder',
  ARTIFACTS_LIST_PROJECT: 'artifacts:list-project',
  ARTIFACTS_LIST_PROJECTS_INDEX: 'artifacts:list-projects-index',
  ARTIFACTS_LIST_SESSION: 'artifacts:list-session',
  ARTIFACTS_READ_BINARY: 'artifacts:read-binary',
  ARTIFACTS_REMOVE_RECORD: 'artifacts:remove-record',
  ARTIFACTS_RENAME: 'artifacts:rename',
  ARTIFACTS_RESOLVE_PATH: 'artifacts:resolve-path',
  ARTIFACTS_RESTORE_VERSION: 'artifacts:restore-version',
  ARTIFACTS_SAVE: 'artifacts:save',
  ARTIFACTS_SEARCH_CONTENT: 'artifacts:search-content',
  ARTIFACTS_UNWATCH_PROJECT: 'artifacts:unwatch-project',
  ARTIFACTS_VERSIONS: 'artifacts:versions',
  ARTIFACTS_WATCH_PROJECT: 'artifacts:watch-project',
  CHATSEARCH_READ: 'chatsearch:read',
  CHATSEARCH_RESOLVE: 'chatsearch:resolve',
  CHATSEARCH_SEARCH: 'chatsearch:search',
  DOC_COMMENTS_ADD: 'docComments:add',
  DOC_COMMENTS_CHANGED: 'docComments:changed',
  DOC_COMMENTS_DELETE: 'docComments:delete',
  DOC_COMMENTS_DELETE_REPLY: 'docComments:delete-reply',
  DOC_COMMENTS_EDIT: 'docComments:edit',
  DOC_COMMENTS_EDIT_REPLY: 'docComments:edit-reply',
  DOC_COMMENTS_LIST: 'docComments:list',
  DOC_COMMENTS_MOVE: 'docComments:move',
  DOC_COMMENTS_REOPEN: 'docComments:reopen',
  DOC_COMMENTS_REPLY: 'docComments:reply',
  DOC_COMMENTS_RESOLVE: 'docComments:resolve',
  DOC_COMMENTS_UNWATCH: 'docComments:unwatch',
  DOC_COMMENTS_WATCH: 'docComments:watch',
  FAVORITES_GET: 'favorites:get',
  FAVORITES_SET: 'favorites:set',
  GAME_GET_INCOGNITO: 'game:getIncognito',
  GAME_SET_INCOGNITO: 'game:setIncognito',
  GIT_CHANGED: 'git:changed',
  GIT_COMMIT: 'git:commit',
  GIT_COMMIT_FILE_DIFF: 'git:commit-file-diff',
  GIT_DISCARD: 'git:discard',
  GIT_FILE_REVIEW: 'git:file-review',
  GIT_FILE_STATUS: 'git:file-status',
  GIT_STAGE: 'git:stage',
  GIT_UNSTAGE: 'git:unstage',
  GIT_UNWATCH: 'git:unwatch',
  GIT_WATCH: 'git:watch',
  PROJECT_LIST_CONTEXT: 'project:list-context',
  PROJECT_LIST_CONVERSATIONS: 'project:list-conversations',
  PROJECT_READ_CONTEXT_FILE: 'project:read-context-file',
  PROJECT_REPO_INFO: 'project:repo-info',
  PROJECT_WRITE_CONTEXT_FILE: 'project:write-context-file',
  SYNC_ADD_BACKEND: 'sync:add-backend',
  SYNC_OPEN_FOLDER: 'sync:open-folder',
  SYNC_PUSH_BACKEND: 'sync:push-backend',
  SYNC_REMOVE_BACKEND: 'sync:remove-backend',
  SYNC_SETUP_AUTH_GDRIVE: 'sync:setup:auth-gdrive',
  SYNC_SETUP_AUTH_GITHUB: 'sync:setup:auth-github',
  SYNC_SETUP_CHECK_GDRIVE: 'sync:setup:check-gdrive',
  SYNC_SETUP_CHECK_PREREQS: 'sync:setup:check-prereqs',
  SYNC_SETUP_CREATE_REPO: 'sync:setup:create-repo',
  SYNC_SETUP_INSTALL_RCLONE: 'sync:setup:install-rclone',
  SYNC_UPDATE_BACKEND: 'sync:update-backend',
  WINDOW_FULLSCREEN_CHANGED: 'window:fullscreen-changed',
} as const;


// ── The channel table's entry shape ────────────────────────────────────────────

/** handle = request/response; on = fire-and-forget request. Pushes have no entry. */
type ChannelKind = 'handle' | 'on';

/** The phone door's answer when it refuses: reply = fixed answer; unsupported = "not available over remote";
 *  silent = no answer (a push, or a no-op nobody awaits). */
type RemoteRefusal =
  | { kind: 'reply'; payload: unknown }
  | { kind: 'unsupported' }
  | { kind: 'silent' };

/** What a handler is given besides the payload. Both doors fill the same fields; `Rt` is the
 *  native-runtime type (main/create-runtime.ts), left generic so shared/ never imports main/. */
export interface ChannelCtx<Rt = unknown> {
  /** Which door the call came in through. Handlers should almost never branch on it. */
  door: 'desktop' | 'remote';
  /** The runtime both doors share; null before it is built (the phone door can beat it). */
  runtime: Rt | null;
  /** Remote only: the paired device making the call. */
  deviceId?: string;
  /** Desktop only: the Electron webContents id of the calling window. */
  windowId?: number;
  /** Remote only: the connected phone's id. A handoff attempt is owned by it, so closing that connection can cancel it. */
  clientId?: string;
  /** Remote only: is that phone still connected? A call that WAITS must not run after it left. */
  isConnected?(): boolean;
  /** Tell EVERY screen something changed: this computer's windows and every paired phone, whichever door it came through. */
  broadcast(channel: string, payload: unknown): void;
}

// TABLE_ERROR_FLAG has its own file so the phone's page can import it without this whole contract.
export { TABLE_ERROR_FLAG } from './table-error-flag';

export interface ChannelDef<Ctx = ChannelCtx, Payload = any, Result = any> {
  /** One of the IPC names above. */
  name: string;
  kind: ChannelKind;
  /** Runs the feature. ONE object argument in, a plain value out (never wrapped for the door). */
  handler: (payload: Payload, ctx: Ctx) => Result | Promise<Result>;
  /** Electron-only (windows, dialogs, detach): the phone door refuses it from the table. */
  desktopOnly?: boolean;
  /** false = the phone door refuses even though the feature exists (host-admin channels). Default true. */
  remoteAllowed?: boolean;
  /** What the phone door answers when it refuses; default { kind: 'unsupported' }. */
  refusal?: RemoteRefusal;
  /** Phone door only: what a phone is told when the handler THROWS (default `{ ok:false, error }`). A caller expecting a
   *  list, boolean or null needs a soft answer here, or that object takes the screen down. */
  remoteOnError?: (error: unknown, payload: Payload) => unknown;
  /** Phone door only: runs BEFORE the handler; return undefined to let it through, or the answer to give instead.
   *  Refusals that apply to phones and not the computer's windows are declared here. */
  remoteGuard?: (payload: Payload, ctx: Ctx) => unknown | undefined | Promise<unknown | undefined>;
  /** Phone door only, after remoteGuard: the payload the handler gets, so a phone cannot raise a limit such as a file-read ceiling. */
  remotePayload?: (payload: Payload, ctx: Ctx) => Payload | Promise<Payload>;
  /** Phone door only: reshapes a successful answer where the phone's page reads a different shape than a window. */
  remoteReply?: (result: Result, payload: Payload) => unknown;
  /** Only the phone door registers it (e.g. file:upload would add a write-to-disk channel to the window surface). */
  remoteOnly?: boolean;
  /** A paired DEVICE of this person's own set (the Mesh), not a phone, may call it: the third door (design 5.5 "peer door"). Default false = refused. WHY a flag on the entry and not a list elsewhere: a feature added to the table can never become peer-callable by accident; only this line makes it so (tests/mesh/peer-channels-parity.test.ts pins it against mesh/watch/policy.ts). */
  peerAllowed?: boolean;
  /** The call is about ONE session (its payload names it, or the mesh router fills it in from the chat the peer is watching). Documents which peer channels are per-session. */
  scope?: 'session';
  /** What happens when the chat only WATCHES here (it runs on another device). Required on every `peerAllowed` entry, and only there.
   *  A function answers from the running device (undefined = not a watched chat, so the handler runs); 'watch-call' = the screen asks that device itself (mesh:watch-call), so nothing is forwarded here. */
  watched?: 'watch-call' | ((payload: Payload, channel: string) => unknown);
  /** While this device's chat takes no message (it is being moved away, or needs "Continue here") the handler does not run; `answer` is what the caller is told instead (`to` is '' when no device is taking it). `when` narrows it to the payloads that would change the chat (default: all). */
  /** Is this call a message a person sent the chat (not a key press answering a question, not a stop)? */
  personSaid?: (payload: Payload) => boolean;
  holdWhileMoving?: { answer: (to: import('./mesh-devices-types').SendHold, payload: Payload) => unknown; when?: (payload: Payload) => boolean; /** still goes through in a chat that waits for "Continue here" */ alsoWhenClosed?: (payload: Payload) => boolean };
}

/** Every table channel's request and response, read by both the table entry and window.claude, so no side can disagree.
 *  `request` is the ONE object sent (void = none). */
export interface ChannelTypes extends ConversationQueueChannelTypes, BrowserChannelTypes, MediaChannelTypes, TtsChannelTypes, MarketplaceChannelTypes, SyncChannelTypes, SessionChannelTypes, NativeChannelTypes, ModelsChannelTypes, FilesChannelTypes, AppChannelTypes, OfficeChannelTypes, MeshChannelTypes, LinkedAgentsChannelTypes, PageShareChannelTypes, WallChannelTypes, McpChannelTypes, ChatImportChannelTypes {
  'tags:list': { request: void; response: TagListResult };
  'tags:create': { request: { label: string; color: string }; response: TagMutationResult };
  'tags:update': { request: { id: string; patch: TagPatch }; response: TagMutationResult };
  'tags:delete': { request: { id: string }; response: TagDeleteResult };
  'folders:list': { request: void; response: PickerFolder[] };
  'folders:add': { request: { folderPath: string; nickname?: string }; response: SavedFolder | null };
  'folders:remove': { request: { folderPath: string }; response: boolean };
  'folders:rename': { request: { folderPath: string; nickname: string }; response: boolean };
  'folders:set-description': { request: { folderPath: string; description: string }; response: boolean };
  'defaults:get': { request: void; response: SessionDefaults };
  'defaults:set': { request: Partial<SessionDefaults>; response: SessionDefaults | null };
  'settings:get': { request: { field: string }; response: unknown };
  'alerts:get': { request: void; response: import('./alert-types').AlertSettings };
  'alerts:set': { request: Partial<import('./alert-types').AlertPrefs>; response: import('./alert-types').AlertSettings };
  'alerts:test': { request: void; response: import('./alert-types').AlertTestResult };
  'settings:set': { request: { field: string; value: unknown }; response: boolean };
  'settings:repair-notice': { request: void; response: DamagedFileNotice | null };
  'modes:get': { request: { sessionId?: string } | void; response: ModelModes };
  'modes:set': { request: Partial<ModelModes> & { sessionId?: string }; response: ModelModes };
  'analytics:get-opt-in': { request: void; response: boolean };
  'analytics:set-opt-in': { request: { enabled: boolean }; response: void };
  // dev:*. log-tail stays a bare number on the wire: Android reads it that way.
  'dev:log-tail': { request: number | undefined; response: string };
  'dev:diagnostics': { request: void; response: string };
  'dev:summarize-issue': { request: DevSummarizeArgs; response: DevSummaryResult };
  'dev:submit-issue': { request: DevSubmitArgs; response: DevSubmitResult };
  'dev:setup-workspace': { request: void; response: DevSetupWorkspaceResult };
  'dev:setup-status': { request: void; response: DevSetupStatus };
  'dev:setup-clear': { request: void; response: void };
  'dev:open-session-in': { request: DevOpenSessionInArgs; response: Pick<SessionInfo, 'id'> };
  // update:* — update:progress is a push, not an entry.
  'update:changelog': { request: { forceRefresh?: boolean } | undefined; response: UpdateChangelogResult };
  'update:download': { request: void; response: UpdateDownloadResult };
  'update:cancel': { request: { jobId: string }; response: { success: boolean } };
  'update:launch': { request: { jobId: string; filePath: string }; response: UpdateLaunchResult };
  'update:get-cached-download': { request: { version: string }; response: UpdateCachedDownloadResult | null };
  'update:get-beta-channel': { request: void; response: UpdateBetaChannelState };
  'update:set-beta-channel': { request: { enabled: boolean }; response: UpdateBetaChannelState };
  'update:get-auto-install': { request: void; response: UpdateAutoInstallState };
  'update:set-auto-install': { request: { enabled: boolean }; response: UpdateAutoInstallState };
  'update:restart-to-update': { request: void; response: UpdateRestartResult };
  // account:*
  'account:start': { request: void; response: ApiResult<AuthStartResponse> };
  'account:poll': { request: { deviceCode: string }; response: ApiResult<AuthPollResponse> };
  'account:signed-in': { request: void; response: boolean };
  'account:user': { request: void; response: MarketplaceUser | null };
  'account:refresh': { request: void; response: MarketplaceUser | null };
  'account:sign-out': { request: void; response: void };
  'account:sign-out-all': { request: void; response: ApiResult<void> };
  'account:update-profile': { request: { displayName: string }; response: ApiResult<{ display_name: string }> };
  'account:set-handle': { request: { handle: string }; response: ApiResult<{ handle: string }> };
  'account:delete': { request: void; response: ApiResult<void> };
  'account:export': { request: void; response: AccountExportResult };
}

// ── The window.claude bridge: session, on ──
//
// preload.ts and remote-shim.ts are two hand-written copies of one surface, and a member missing from either crashes React on
// that platform. Both end in `satisfies`: preload is checked EXACTLY against SharedBridge for `session` and `on`;
// remote-shim against RemoteBridge (all of it, plus extras such as on.prompt*).
// Types are checked, names are not: same-typed positional parameters could be swapped unnoticed.

/** A listener handle as the bridges return it — pass it back to `off()`. */
type BridgeHandler = (...args: any[]) => void;

/** window.claude.session — every member both bridges must implement. */
interface SessionBridge {
  queue: ConversationQueueBridge;
  // The same attempt API on both bridges, including Android's honest refusal.
  handoff: {
    begin(conversationId: string, provider: 'claude' | 'native', create?: HandoffCreateParams): Promise<HandoffAttemptResult>;
    status(id: string): Promise<HandoffAttemptResult>;
    wait(id: string): Promise<HandoffAttemptResult>;
    retry(id: string): Promise<HandoffAttemptResult>;
    savedCopy(id: string, consent: boolean): Promise<HandoffAttemptResult>;
    force(id: string, consent: boolean, expectedHolderId: string): Promise<HandoffAttemptResult>;
    cancel(id: string): Promise<HandoffAttemptResult>;
  };
  create(opts: { name: string; cwd: string; skipPermissions: boolean; skipPermissionsChosen?: boolean; cols?: number; rows?: number; resumeSessionId?: string; provider?: 'claude' | 'native' | 'antigravity' | 'shell'; model?: string; binding?: { providerId: string; modelId: string }; agyNoticeAccepted?: boolean; effort?: string; startWith?: string }): Promise<any>;
  /** The ONE way a conversation is filled (main/session-open.ts). Undefined when this bridge has no host record (Android's own runtime). */
  open(req: { sessionId: string; claudeSessionId?: string; projectSlug?: string; fresh?: boolean }): Promise<import('./session-open-types').OpenReply | undefined>;
  /** Ends a phone's watch (`open` starts it). A window answers ok and changes nothing. */
  unwatch(sessionId: string): Promise<{ ok: true }>;
  /** Your titles for the Claude Code sessions open in YouCoded, keyed by the code or `uds:` address Claude Code uses for them
   *  (main/peer-sessions.ts). Sessions not open in YouCoded are absent and keep their code. */
  peerTitles(): Promise<Record<string, string>>;
  /** Stops one running workflow by driving Claude Code's /workflows screen on the computer. */
  stopWorkflow(sessionId: string, name?: string): Promise<import('./workflow-stop-driver').WorkflowStopResult>;
  /** "Continue when my limit resets": press, cancel, or send now once the reset was missed (main/limit-resume.ts). */
  limitResume(sessionId: string, action: import('./session-live-types').LimitResumeAction): Promise<{ ok: boolean }>;
  /** Hand an open's pushes (`before` / `after`) to the same listeners a live push reaches. */
  play(pushes: Array<{ type: string; payload: unknown }>): void;
  /** The computer asks this screen to fill a conversation again (its first fill never completed). */
  onRefill(cb: (sessionId: string) => void): () => void;
  /** Mesh watching: the connection state of a chat this window shows but another device runs (connecting / live / host-offline / ...). Data only. */
  onWatchState(cb: (e: { sessionId: string; hostDevice: string; version: string; state: string }) => void): () => void;
  destroy(sessionId: string, what: SessionEnd): Promise<boolean>;
  list(): Promise<any[]>;
  /** False on a remote client whose connection is down; always true on desktop. */
  canSend(): boolean;
  /** A stable sendId permits lost-reply reconciliation via sendOutcomes. `notice` is accepted but unread. */
  sendInput(sessionId: string, text: string, notice?: 'model-switch', sendId?: string): void;
  control(sessionId: string, request: ClaudeControlRequest): Promise<ClaudeControlResult>; // explicit intent; only unavailable permits legacy fallback
  /** What the computer's record noted for these send ids. Undefined on a bridge with no host record (Android's own runtime),
   *  where nothing can be lost on a network. */
  sendOutcomes(sessionId: string, ids: string[]): Promise<import('./send-outcome-types').SendOutcomesReply | undefined>;
  resize(sessionId: string, cols: number, rows: number): void;
  signalReady(sessionId: string): void;
  /** Terminal flow control: the terminal finished parsing `chars` characters of this session's output.
   *  Fire-and-forget. A desktop window sends it to main; a remote client / the phone app drops it (only the
   *  desktop's own window may brake a program, so a slow phone can never stall it). */
  ackOutput(sessionId: string, chars: number): void;
  noteSendRefused(sessionId: string, reason: import('./send-refusal').SendRefusal): void;
  /** Ask the program to repaint once after a hidden window's backlog was cut. Desktop window only; a no-op for remote clients. */
  requestRepaint(sessionId: string): void;
  /** Somebody at the computer is looking at this terminal. Desktop window only. */
  terminalLooked(sessionId: string): void;
  respondToPermission(requestId: string, decision: object): Promise<boolean>;
  /** Will resuming this Claude Code chat skip permissions, with the switch left alone? null = the device default applies. */
  resumeMode(req: { sessionId: string; projectPath: string }): Promise<{ skipPermissions: boolean | null }>;
  browse(opts?: { includeOpen?: boolean }): Promise<any[]>;
  switch(sessionId: string): Promise<unknown>;
  noteSelected(sessionId: string | null): void;
  setFlag(sessionId: string, flag: string, value: boolean): Promise<unknown>;
  /** Per-session lock for answering a menu by verified navigation (one device at a time). */
  menuLock(sessionId: string, holder: string, action: 'acquire' | 'release'): Promise<boolean>;
  /** Answer a question card, plan menu or question on the device that runs the chat (watching: a paired device does the typing). */
  promptAnswer(sessionId: string, request: import('./prompt-answer-types').PromptAnswerRequest): Promise<import('./prompt-answer-types').PromptAnswerResult>;
  setTag(sessionId: string, tagId: string, value: boolean): Promise<unknown>;
  setNote(sessionId: string, note: string): Promise<unknown>;
  reopenList(): Promise<ReopenEntry[]>;
  forgetReopen(ids: string[]): Promise<{ ok: boolean }>;
  getMeta(sessionId: string): Promise<SessionMetaResult>;
  terminalPrograms(): Promise<Array<{ id: string; name: string }>>;
  exportDocument(request: ChatExportRequest): Promise<ChatExportResult>;
}

/** window.claude.on — the push subscriptions both bridges must implement.
 *  Members returning `() => void` hand back an unsubscribe function; the rest
 *  return a handle for `off()`. */
interface BridgeListeners {
  sessionCreated(cb: (info: any) => void): BridgeHandler;
  sessionDestroyed(cb: (id: string, exitCode: number, focusSessionId?: string | null, resume?: { claudeSessionId: string; projectSlug: string; projectPath: string }, chat?: string) => void): BridgeHandler;
  /** `oldId` ended and `newId` is the tab that shows the chat now. */
  sessionReplaced(cb: (oldId: string, newId: string, chatId?: string) => void): BridgeHandler;
  ptyOutput(cb: (sessionId: string, data: string) => void): BridgeHandler;
  ptyOutputForSession(sessionId: string, cb: (data: string) => void): () => void;
  ptyResetForSession(sessionId: string, cb: () => void): () => void;
  hookReplayComplete(cb: (payload: { sessionId: string; pendingRequestIds: string[] }) => void): () => void;
  remoteConversationStatus(cb: (status: { phase: string }) => void): () => void;
  hookEvent(cb: (event: any) => void): BridgeHandler;
  statusData(cb: (data: any) => void): BridgeHandler;
  /** The shared lines and live facts of a session the screen shows (shared/session-live-types.ts). */
  sessionLive(cb: (live: import('./session-live-types').SessionLive) => void): () => void;
  /** Per-session summaries pushed about every session: `{ summaries: { [sessionId]: SessionSummary } }`. */
  sessionSummary(cb: (payload: { summaries: Record<string, import('./session-summary-types').SessionSummary> }) => void): () => void;
  /** Play the "response ready" sound now (the computer decides when, once per burst). */
  attentionChime(cb: () => void): () => void;
  sessionRenamed(cb: (sessionId: string, name: string) => void): BridgeHandler;
  sessionMoved(cb: (payload: { sessionId: string; device?: string; claudeSessionId?: string; projectSlug?: string; projectPath?: string }) => void): BridgeHandler;
  sessionMetaChanged(cb: (sessionId: string, meta: { flag: string; value: boolean }) => void): () => void;
  tagsChanged(cb: (payload: any) => void): () => void;
  specialistEvent(cb: (e: SpecialistsEvent) => void): () => void;
  shellEvent(cb: (e: ShellEvent) => void): () => void;
  /** An Antigravity chat's side update (shared/agy-side-update.ts): everything its stream carries that is not a transcript line. */
  agySideUpdate(cb: (e: import('./agy-side-update').AgySideUpdateEvent) => void): () => void;
  sessionPermissionMode(cb: (sessionId: string, mode: string) => void): BridgeHandler;
  uiAction(cb: (action: any) => void): BridgeHandler;
  transcriptEvent(cb: (event: TranscriptEvent) => void): BridgeHandler;
}

/** The members of window.claude these types pin. Every other member is
 *  unchecked here (`Record<string, unknown>` below lets it through). */
interface SharedBridge {
  /** What this screen can do, plus the handshake version: from preload on the computer, from `auth:ok` on a phone (conservative
   *  until then). No screen guesses from the platform. */
  capabilities: Capabilities;
  protocolVersion: number;
  session: SessionBridge;
  on: BridgeListeners;
  /** The arcade's favourite games (favorites:get / favorites:set). */
  getFavorites(): Promise<string[]>;
  setFavorites(favorites: string[]): Promise<unknown>;
}

/** What preload.ts's exposed object satisfies: SharedBridge, with `session`
 *  and `on` exact, plus any other top-level member. */
export type PreloadBridge = SharedBridge & Record<string, unknown>;

/** What remote-shim.ts's window.claude satisfies: at least SharedBridge, with
 *  room for remote-only extras inside `session` and `on`. */
export type RemoteBridge = Omit<SharedBridge, 'session' | 'on'> & {
  session: SessionBridge & Record<string, unknown>;
  on: BridgeListeners & Record<string, unknown>;
} & Record<string, unknown>;

// ── window.claude, as the renderer sees it ─────────────────────────────────────
// Some namespaces are still loosely typed; `session` and `on` come from the checked bridge types above.
type Shared = ReturnType<typeof import('./bridge-methods').bridgeMethods>;
type Ask<N extends keyof ChannelTypes> = ChannelTypes[N]['request'];
type Push<T> = (cb: (payload: T) => void) => () => void;

interface ClaudeApi {
  assistants: Shared['assistants'];
  commands: Shared['commands'];
  integrations: Shared['integrations'];
  model: Shared['model'];
  network: Shared['network'];
  search: Shared['search'];
  arcade: Shared['arcade'];
  project: Shared['project'];
  chatsearch: Shared['chatsearch'];
  appearance: Shared['appearance'] & { getFavoriteThemes: () => Promise<string[]>; broadcast: (prefs: Record<string, unknown>) => void; onSync: Push<Record<string, unknown>> };
  sessionNaming: Shared['sessionNaming'] & { set: (value: unknown) => Promise<void>; rename: (sessionId: string, title: string) => Promise<void> };
  sync: Shared['sync'] & { force: () => Promise<any>; setup: Shared['sync']['setup'] & { authGdrive: (existingRemote?: string) => Promise<any>; authGithub: () => Promise<any> } };
  github: Shared['github'] & { onConnectDone: Push<{ ok: boolean; login?: string; error?: string }> };
  git: Shared['git'] & { onChanged: Push<any> };
  docComments: Shared['docComments'] & { onChanged: Push<{ path: string; projectRoot?: string }> };
  artifacts: Shared['artifacts'] & {
    listProjectsIndex: (opts?: Ask<'artifacts:list-projects-index'>) => Promise<any>;
    readBinary: (absolutePath: string, opts?: { raw?: boolean; attachment?: boolean }) => Promise<any>;
    download: (absolutePath: string, opts?: { projectRoot?: string; artifactId?: string }) => Promise<any>;
    onChanged: Push<any>;
  };
  theme: Shared['theme'] & {
    list: () => Promise<any>;
    readFile: (slug: string) => Promise<any>;
    writeFile: (slug: string, content: string) => Promise<any>;
    onReload: Push<string>;
    marketplace: Shared['theme']['marketplace'] & { resolvePublishState: (slug: string) => Promise<any>; refreshRegistry: () => Promise<any[]> };
  };
  antigravity: Shared['antigravity'] & { signIn: () => Promise<boolean>; cancelSignIn: () => Promise<boolean>; signOut: () => Promise<boolean> };
  claudeCode: Shared['claudeCode'] & {
    signIn: () => Promise<boolean>; cancelSignIn: () => Promise<boolean>;
    onInstallProgress: (cb: (p: import('./claude-install-types').ClaudeInstallProgress) => void) => () => void;
  };
  chatgpt: { supported: boolean; status: () => Promise<import('./chatgpt-types').ChatGptAccountStatus>; signIn: () => Promise<boolean>; cancelSignIn: () => Promise<boolean>; signOut: () => Promise<boolean> };
  mcp: McpBridge;
  openrouter: { supported: boolean; status: () => Promise<any>; signIn: () => Promise<boolean>; cancelSignIn: () => Promise<boolean> };
  /** The usage view. `supported` false on a phone or browser: its chips keep their website links. */
  usage: { supported: boolean; history: () => Promise<import('./usage-types').UsageHistory | null>; accounts: () => Promise<import('./usage-types').UsageAccounts | null> };
  zoom: { zoomIn: () => Promise<number>; zoomOut: () => Promise<number>; reset: () => Promise<number>; get: () => Promise<number> };
  getPlatform: () => Promise<'darwin' | 'win32' | 'linux' | 'android'>;
  getIncognito: () => Promise<boolean>;
  setIncognito: (incognito: boolean) => Promise<any>;
  // Desktop only: absent over remote access and on Android, so callers check first.
  platformFacts?: { platform: string; wayland: boolean };
  fireRemoteAttentionChanged?: (payload: { sessionId: string; state: string }) => void;
  window?: {
    minimize: () => Promise<any>;
    maximize: () => Promise<any>;
    close: () => Promise<any>;
    setIcon: (icons: { app: string; windows?: string; macGlass?: string; tray?: string; trayAlert?: string } | null) => Promise<any>;
    setTrafficLightPosition: (pos: { x: number; y: number } | null) => Promise<any>;
    onFullscreenChanged: Push<boolean>;
    getId: () => Promise<number>;
    onCloseRequest: Push<{ requestId: string; sessions: number; reason?: 'update' | 'restart' }>;
    answerClose: (answer: { requestId: string; close: boolean; reopen?: boolean }) => Promise<any>;
    onCloseRequestCancelled: Push<{ requestId: string }>;
  };
  /** See SharedBridge (platform.ts's getCapabilities() reads it, with conservative defaults when it is missing). */
  capabilities: Capabilities;
  protocolVersion: number;
  /** Dev-instance label (run-dev.sh --label). null in the built app and on remote. */
  devLabel?: string | null;
  session: SessionBridge;
  // Member types live beside their channel rows.
  skills: SkillsBridge;
  marketplace: MarketplaceBridge;
  firstRun: FirstRunBridge;
  on: BridgeListeners;
  dialog: {
    /** `anchor`: what was pressed (a remote screen opens its "This device / Your computer" menu beside it).
     *  `onUploading`: called by a phone or browser once files are picked here, before they are sent up. */
    openFile: (anchor?: Element | null, onUploading?: () => void) => Promise<string[]>;
    /** Desktop only: a dropped file's on-disk path (Electron removed File.path). Absent on remote/Android. */
    pathForFile?: (file: File) => string;
    /** Remote pages only (no pathForFile there): send a dropped File to the computer. Null = refused, already announced. */
    uploadFile?: (file: File) => Promise<string | null>;
    openFolder: () => Promise<string | null>;
    openSound: () => Promise<string | null>;
    saveClipboardImage: (pasted?: File, onUploading?: () => void) => Promise<string | null | undefined>;   // path | null = tried, got nothing (reported) | undefined = nothing to attach (SILENT). `pasted` = the picture from the paste event: only remote/phone uses it (desktop reads its own clipboard)
  };
  shell: {
    showItemInFolder: (filePath: string, originSessionId?: string) => Promise<void>;
    openChangelog: () => Promise<void>;
    openExternal: (url: string) => Promise<void>;
    // originSessionId: the chat whose content named the path (chat-shell.ts); omitted for Settings, projects, downloads.
    openPath: (filePath: string, originSessionId?: string) => Promise<string>;
    // Chat picture right-click: the computer fetches the picture, then copies or saves it.
    pictureAction: (action: 'copy' | 'save', src: string) => Promise<{ ok: boolean; canceled?: boolean; reason?: string }>;
  };
  // Shared update results keep both bridges typed against the same protocol.
  update: {
    changelog: (opts: { forceRefresh: boolean }) => Promise<UpdateChangelogResult>;
    // In-app update installer
    download: () => Promise<UpdateDownloadResult>;
    cancel: (jobId: string) => Promise<{ success: boolean }>;
    launch: (jobId: string, filePath: string) => Promise<UpdateLaunchResult>;
    getCachedDownload: (version: string) => Promise<UpdateCachedDownloadResult | null>;
    // Beta update channel. `betaChannel` is the saved answer (null = never
    // chosen); `effective` is what the next check will use, which for an
    // unchosen install is whether this build is itself a pre-release.
    getBetaChannel: () => Promise<UpdateBetaChannelState>;
    setBetaChannel: (enabled: boolean) => Promise<UpdateBetaChannelState>;
    // "Install updates automatically". `supported:false` where there is no in-app updater.
    getAutoInstall: () => Promise<UpdateAutoInstallState>;
    setAutoInstall: (enabled: boolean) => Promise<UpdateAutoInstallState>;
    // Restart to update (#183 T3): asks about open chats, installs at exit, reopens. Desktop only.
    restartToUpdate: () => Promise<UpdateRestartResult>;
    onProgress: (handler: (ev: import('./update-install-types').UpdateProgressEvent) => void) => () => void;
    onInstallProgress: (handler: (ev: import('./update-install-types').UpdateInstallProgressEvent) => void) => () => void;
  };
  remote: {
    installTailscale?: () => Promise<any>;
    authTailscale?: () => Promise<any>;
    rehydrate: () => Promise<any>;
    reportFill: (report: { round?: number; failed?: number }) => void;
    getConfig: () => Promise<any>;
    // Returns false when the password is under the minimum length.
    setPassword: (pw: string) => Promise<boolean>;
    setConfig: (config: any) => Promise<void>;
    detectTailscale: () => Promise<any>;
    getClientCount: () => Promise<number>;
    getStatus: () => Promise<{ state: string; reason?: string; port: number; clientCount: number } | null>;
    onStatus: (cb: (status: any) => void) => () => void;
    devices: {
      list: () => Promise<any[]>;
      rename: (deviceId: string, name: string) => Promise<boolean>;
      unpair: (deviceId: string) => Promise<boolean>;
    };
    broadcastAction: (action: any) => void;
  };
  off: (channel: string, handler: (...args: any[]) => void) => void;
  getFavorites: () => Promise<any>;
  setFavorites: (favorites: any) => Promise<void>;
  // start/poll/updateProfile/setHandle/deleteAccount return ApiResult; signedIn/user/signOut return plain values.
  // Keep these types local: no imports from main.
  account: {
    start: () => Promise<ApiResult<AuthStartResponse>>;
    poll: (deviceCode: string) => Promise<ApiResult<AuthPollResponse>>;
    signedIn: () => Promise<boolean>;
    user: () => Promise<MarketplaceUser | null>;
    // Force a /auth/me round-trip; returns the fresh profile or null (401-cleared).
    refresh: () => Promise<MarketplaceUser | null>;
    signOut: () => Promise<void>;
    // Ends the sign-in on EVERY device; signs this computer out only if the server confirmed.
    signOutAll: () => Promise<ApiResult<void>>;
    updateProfile: (displayName: string) => Promise<ApiResult<{ display_name: string }>>;
    setHandle: (handle: string) => Promise<ApiResult<{ handle: string }>>;
    deleteAccount: () => Promise<ApiResult<void>>;
    // Export all account data (GET /auth/export). Not ApiResult — resolves to
    // { path } on save, { canceled: true } on cancel, { ok:false, ... } on error.
    exportData: () => Promise<AccountExportResult>;
  };
  // Social graph. ApiResult so callers can read .status (404 unknown/blocked handle, 429 caps, 400 self-request).
  social: {
    lookupHandle: (handle: string) => Promise<ApiResult<import('../renderer/state/marketplace-api-client').SocialUserCard>>;
    sendRequest: (handle: string) => Promise<ApiResult<{ status: 'pending' | 'friends' }>>;
    listRequests: () => Promise<ApiResult<import('../renderer/state/marketplace-api-client').RequestsPayload>>;
    acceptRequest: (id: string) => Promise<ApiResult<void>>;
    declineRequest: (id: string) => Promise<ApiResult<void>>;
    cancelRequest: (id: string) => Promise<ApiResult<void>>;
    listFriends: () => Promise<ApiResult<import('../renderer/state/marketplace-api-client').FriendRow[]>>;
    unfriend: (userId: string) => Promise<ApiResult<void>>;
    block: (userId: string) => Promise<ApiResult<void>>;
    unblock: (userId: string) => Promise<ApiResult<void>>;
    listBlocks: () => Promise<ApiResult<import('../renderer/state/marketplace-api-client').BlockRow[]>>;
    // Presence socket. Data arrives via onPresenceEvent: a relayed server frame or a synthetic
    // connected/disconnected/error event, each with a `type` discriminator.
    presenceConnect: (opts?: { hidden?: boolean }) => Promise<{ ok: true }>; // hidden = incognito (presence-socket.ts)
    presenceDisconnect: () => Promise<{ ok: true }>;
    // { ok:false, status:0, message:'not connected' } when there is no live socket.
    presenceSend: (message: Record<string, unknown>) => Promise<{ ok: true } | { ok: false; status: number; message: string }>;
    onPresenceEvent: (cb: (ev: { type: string; [k: string]: unknown }) => void) => () => void;
  };
  // Methods return ApiResult<T> so callers can tell a 403 install-gate from other failures.
  marketplaceApi: {
    install(pluginId: string): Promise<ApiResult<void>>;
    likeTheme(themeId: string): Promise<ApiResult<{ liked: boolean }>>;
    /** One-tap vote. Returns the plugin's NEW totals, because /stats is cached for five minutes. */
    thumb(input: { plugin_id: string; value: 'up' | 'down' | null }): Promise<ApiResult<{ vote: 'up' | 'down' | null; thumbs_up: number; thumbs_down: number }>>;
    /** The caller's own vote, so the buttons don't forget it between visits. */
    myThumb(pluginId: string): Promise<ApiResult<{ vote: 'up' | 'down' | null; thumbs_up: number; thumbs_down: number }>>;
    comment(input: { plugin_id: string; text: string }): Promise<ApiResult<{ id: string; hidden: boolean }>>;
    /** Report a marketplace item itself (POST /reports/item). */
    reportItem(input: { item_kind: 'plugin' | 'theme'; item_id: string; reason?: string }): Promise<ApiResult<void>>;
  };
  buddy: import('./types').BuddyApi;
  attention: import('./types').AttentionApi;
  // Multi-window detach and window directory, loosely typed so the buddy can call them without importing from main.
  detach: {
    onLeaderChanged: Push<number>;
    onOwnershipAcquired: Push<any>;
    onOwnershipLost: Push<any>;
    onCrossWindowCursor: Push<{ screenX: number; screenY: number }>;
    openDetached: (payload: { sessionId: string; draft?: { text: string; attachments: string[] } }) => void;
    detachStart: (payload: { sessionId: string; screenX: number; screenY: number }) => void;
    detachLive?: (payload: { sessionId: string; screenX: number; screenY: number }) => Promise<{ windowId: number }>;
    dragWindowMove?: (payload: { windowId: number; screenX: number; screenY: number }) => void;
    dragStarted: (payload: { sessionId: string }) => void;
    dragEnded: () => void;
    dragDropped: (payload: { sessionId: string; targetWindowId: number; insertIndex: number }) => void;
    dragAdopt: (payload: { sessionId: string }) => void;
    releaseStuckDrag: () => void;
    focusAndSwitch: (payload: { windowId: number; sessionId: string }) => void;
    dropResolve: () => Promise<{ targetWindowId: number | null }>;
    getDirectory: () => Promise<import('./types').WindowDirectory>;
    onDirectoryUpdated: (cb: (dir: import('./types').WindowDirectory) => void) => () => void;
    /** Ownership handoffs main queued while this window was booting (the hand-off itself: which session, the unsent
     *  draft, whether to open on it; the session's CONTENT arrives through session.open). */
    claimPending: () => Promise<import('./types').SessionOwnershipAcquired[]>;
    /** One page of history. `beforeCursor` null = newest; a previous page's `cursor` gives the one before it. */
    requestTranscriptPage: (req: { sessionId: string; beforeCursor: import('./types').PageCursor | null; claudeSessionId?: string; projectSlug?: string })
      => Promise<import('./types').TranscriptPageResult>;
  };
  // App-level defaults (skipPermissions, model, projectFolder). Types come from ChannelTypes.
  defaults: {
    get: () => Promise<ChannelTypes['defaults:get']['response']>;
    set: (updates: ChannelTypes['defaults:set']['request']) => Promise<ChannelTypes['defaults:set']['response']>;
  };
  // Anonymous analytics opt-out, the gate analytics-service checks on launch.
  analytics: {
    getOptIn: () => Promise<boolean>;
    setOptIn: (enabled: boolean) => Promise<void>;
  };
  // Custom session tags: the registry, shared across sessions (tags:changed says it moved).
  tags: {
    list: () => Promise<TagListResult>;
    create: (label: string, color: string) => Promise<TagMutationResult>;
    update: (id: string, patch: TagPatch) => Promise<TagMutationResult>;
    delete: (id: string) => Promise<TagDeleteResult>;
  };
  // The new-session folder picker's saved folders.
  folders: {
    list: () => Promise<PickerFolder[]>;
    add: (folderPath: string, nickname?: string) => Promise<SavedFolder | null>;
    remove: (folderPath: string) => Promise<boolean>;
    rename: (folderPath: string, nickname: string) => Promise<boolean>;
    setDescription: (folderPath: string, description: string) => Promise<boolean>;
  };
  // Claude Code's settings.json, one dot-path field at a time (e.g. 'permissions.defaultMode').
  settings: {
    takeRepairNotice: () => Promise<DamagedFileNotice | null>;
    get: (field: string) => Promise<unknown>;
    set: (field: string, value: unknown) => Promise<boolean>;
  };
  // Fast mode + effort level — local-only state for the /fast and /effort UI.
  modes: {
    // WHY a sessionId (2026-12-18): Fast mode and effort are per chat; with it `get` answers that chat's own values (null: a chat on another device that has none recorded yet) and `set` saves them for that chat too, and as this device's last choice.
    get: (opts?: { sessionId?: string }) => Promise<ModelModes>;
    set: (modes: Partial<ModelModes> & { sessionId?: string }) => Promise<ModelModes>;
  };
  // Settings → Development (bug report, contribute, known issues).
  dev: {
    logTail: (maxLines?: number) => Promise<string>;
    // Environment snapshot prepended to the log tail of a bug report (dev-tools.ts gatherDiagnostics()).
    diagnostics: () => Promise<string>;
    // `assisted: false` means NOTHING rewrote the text: the fields are the user's own words, so say `unavailable`
    // rather than presenting them as a result.
    summarizeIssue: (args: DevSummarizeArgs) => Promise<DevSummaryResult>;
    // The body is assembled in main from raw fields. `summary` is optional (AI help is a separate choice).
    // A discriminated union, so a failed submit can say why.
    submitIssue: (args: DevSubmitArgs) => Promise<DevSubmitResult>;
    openSessionIn: (args: DevOpenSessionInArgs) => Promise<{ id: string }>;
    // Contribution workspace as a managed project.
    setupWorkspace: () => Promise<DevSetupWorkspaceResult>;
    // Setup runs in main, so closing the dialog does not cancel it; the screen asks where it got to on reopening.
    setupStatus: () => Promise<DevSetupStatus>;
    /** Forget a finished outcome, or one failure keeps the start button unreachable. */
    clearSetupStatus: () => Promise<void>;
  };
  /** shared/browser-types.ts. */
  browser: BrowserBridge;
  /** shared/media-types.ts. */
  media: MediaBridge;
  /** Read aloud (shared/tts-types.ts). */
  tts: TtsBridge;
  /** Computer alerts (shared/alert-types.ts). */
  alerts: {
    get: () => Promise<import('./alert-types').AlertSettings>;
    set: (patch: Partial<import('./alert-types').AlertPrefs>) => Promise<import('./alert-types').AlertSettings>;
    test: () => Promise<import('./alert-types').AlertTestResult>;
  };
  performance: {
    get: () => Promise<import('./types').PerformanceConfigSnapshot>;
    set: (preferPowerSaving: boolean) => Promise<{ ok: true }>;
    /** Whether this computer is drawing without its graphics chip (the Reduce visual effects offer). `claim: true` asks to show
     *  the offer: `claimed` is true for one window per launch, so several windows never each show it. */
    drawing: (opts?: { claim?: boolean }) => Promise<{ withoutGpu: boolean; claimed?: boolean }>;
    onDrawingChanged: (cb: (state: { withoutGpu: boolean }) => void) => () => void;
  };
  // Named 'app' so other restart-required settings can reuse the restart channel.
  app: {
    restart: () => Promise<void>;
  };
  // Native capability is a plain handshake/preload flag; Electron defaults on unless YOUCODED_NATIVE=0.
  native: {
    supported: boolean;
    startupAction: (sessionId: string, attemptId: string, action: import('./native-startup').NativeStartupAction) => Promise<{ ok: boolean; state?: import('./native-startup').NativeStartupState }>;
    // Acks sent/queued/failed; InputBar waits to show the bubble or a failure toast. attachments: absolute paths; images are
    // attached to the message when the model can see them but ALSO stay in `text`, the optimistic bubble's dedup key.
    send: (sessionId: string, text: string, attachments?: string[], sendId?: string) => Promise<NativeSendResult>;
    // Cancel or edit a queued message. false = too late or the session isn't live; never throws.
    queueRemove: (sessionId: string, queueId: string) => Promise<boolean>;
    /** Stop the current task and send this waiting message next. false = already sending. */
    queueSendNow: (sessionId: string, queueId: string) => Promise<boolean>;
    interrupt: (sessionId: string) => void;
    // Stalled-turn Retry — fire-and-forget, same shape as interrupt above.
    retry: (sessionId: string) => void;
    /** Try again / Keep going on an ENDED turn: runs again, no new message. False = refused (starting or mid-turn);
     *  undefined = never sent. */
    continueTurn: (sessionId: string) => Promise<boolean | undefined>;
    // User /compact: a coded result so a refusal can be explained: turn-in-flight | nothing-to-compact |
    // summary-failed | not-live | error.
    compact: (sessionId: string, focus?: string) => Promise<{ ok: true } | { ok: false; reason: string; detail?: string }>;
    // /clear appends a marker so the model stops seeing prior turns; the log is never rewritten.
    clear: (sessionId: string) => Promise<{ ok: true } | { ok: false; reason: string; detail?: string }>;
    // /skill-name: loads a skill's instructions as a turn, which works on every model (small windows get no Skill tool).
    // `reason`: not-a-skill | unreadable | turn-in-flight | messages-waiting | not-live | queue-full | error.
    invokeSkill: (sessionId: string, skill: string, args?: string) => Promise<{ ok: true } | { ok: false; reason: string; detail?: string; file?: string }>;
    setBinding: (sessionId: string, binding: { providerId: string; modelId: string }) => Promise<boolean>;
    // Switches only if the chat fits the model; else 'needs-summary' (nothing changed) until summarize=true.
    switchModel: (sessionId: string, binding: { providerId: string; modelId: string; /** Antigravity only: set the thinking level (modelId ''). */ effort?: string; /** Antigravity only: set its mode (modelId ''). */ mode?: string }, summarize?: boolean) => Promise<import('./types').NativeSwitchResult>;
    /** Change one chat's size from the Context popup. */
    setContextSize: (sessionId: string, mode: import('./context-preferences').ContextMode, summarize?: boolean) => Promise<import('./types').NativeContextSizeResult>;
    setEffort: (sessionId: string, effort: import('./reasoning-types').ChatEffort) => Promise<import('./types').NativeEffortResult>;
    // Per-session permission mode. The returned (applied) mode is authoritative.
    setPermissionMode: (sessionId: string, mode: 'ask' | 'auto-edit' | 'plan' | 'full-auto') => Promise<'ask' | 'auto-edit' | 'plan' | 'full-auto'>;
    // Push: a session's mode was seeded or changed anywhere. Returns unsubscribe.
    onPermissionMode?: (cb: (e: { sessionId: string; mode: string }) => void) => () => void;
    getContextPreferences: () => Promise<import('./context-preferences').ContextPreferences>;
    setContextPreferences: (patch: Partial<import('./context-preferences').ContextPreferences>) => Promise<import('./context-preferences').ContextPreferences>;
    getStepGuard: () => Promise<number | null>;
    setStepGuard: (value: number | null) => Promise<number | null>;
    getSpendPause: () => Promise<number | null>;
    setSpendPause: (value: number | null) => Promise<number | null>;
    /** Full auto's extra check before commands and some other steps. Off unless switched on. */
    getAutoCheck: () => Promise<boolean | null>;
    setAutoCheck: (value: boolean) => Promise<boolean | null>;
    sessionsList: () => Promise<any[]>;
    killShell: (sessionId: string, shellId: string) => Promise<{ ok: true } | { ok: false; reason: string }>;
    // The admin-password card's Confirm. false = the ask expired: show it as ended, never retry the field.
    submitAdminPassword: (requestId: string, password: string) => Promise<boolean>;
    // Per-session model residency push: { sessionId, modelId, state: 'unloaded'|'loading'|'loaded'|'sleeping', sizeBytes }.
    onModelState: (cb: (s: any) => void) => () => void;
    // "What the assistant was given". sessionContextText answers { error } rather than throwing.
    sessionContextText: (sessionId: string, kind: 'project' | 'user' | 'skill', id?: string) => Promise<SessionContextText | { error: string }>;
    onSessionContext: (cb: (e: { sessionId: string; context: SessionContext | null }) => void) => () => void;
  };
  // Model providers. Served to the computer's windows and, through the channel table, to phones.
  providers: {
    list: () => Promise<any[]>;
    upsert: (config: any) => Promise<string>;
    remove: (id: string) => Promise<boolean>;
    /** `key` checks a candidate instead of the saved key. `verdict` is set
     *  where the provider can tell a refused key from an unreachable one. */
    test: (id: string, key?: string) => Promise<{ ok: boolean; message: string; verdict?: 'verified' | 'rejected' | 'unchecked' }>;
    setKey: (id: string, key: string) => Promise<boolean>;
    /** `antigravity`: the caller is showing Antigravity's models, so it may be asked for newer ones. Without it only the saved list is read. */
    catalog: (opts?: { antigravity?: boolean }) => Promise<any[]>;
    /** The services Add provider can search (models.dev, cached). */
    services: () => Promise<import('./provider-types').ServiceEntry[]>;
    /** "Check for new models": re-download every model list now. */
    refreshCatalog: () => Promise<{ added: number; failed: string[] }>;
    /** The last import of the user's Claude skills into Antigravity: what arrived and what did not convert. Null before any Antigravity chat. Reads saved state; runs nothing. */
    agySkillsStatus: () => Promise<import('./agy-skills-status').AgySkillsStatus | null>;
    /** Ask for newer Antigravity plan limits: answers with them when they are in (up to a minute), null when none came. status:data carries them too. */
    refreshAgyUsage: () => Promise<import('./agy-usage').AgyUsage | null>;
  };
  // Saved "Always allow" rules, keyed by PROJECT SLUG. fs: first bytes of a user-chosen file for a preview tile,
  // capped in main (shared/read-head.ts).
  fs: {
    readHead: (filePath: string, maxBytes?: number) => Promise<import('./read-head').ReadHeadResult>;
    /** The "@" list: file names under a chat's folder. The computer's windows only; a phone is refused. */
    findFiles: (folder: string, query: string) => Promise<{ ok: boolean; files: string[]; truncated: boolean }>;
    /** Save a very long paste as a file to attach. null = not saved, keep the words in the box. */
    savePastedText: (text: string) => Promise<string | null>;
    /** The computer's own folders, for the picker a remote screen draws (HostFilePicker). */
    places: (foldersOnly?: boolean) => Promise<import('./computer-files').ComputerPlaces>;
    list: (dir: string, foldersOnly?: boolean) => Promise<import('./computer-files').ComputerFilesAnswer>;
    /** No `dir` = the home folder. */
    search: (query: string, dir?: string, foldersOnly?: boolean) => Promise<import('./computer-files').ComputerFilesAnswer>;
  };
  permissions: {
    list: () => Promise<import('./permission-types').StoredProject[]>;
    remove: (slug: string, rule: import('./permission-types').PermissionRule) => Promise<boolean>;
    removeProject: (slug: string) => Promise<boolean>;
  };
  // Specialists. list ALWAYS re-reads the definition folders; ensurePersonalFolder is opt-in (only "Open folder" needs it).
  specialists: {
    // Always pass the active session's cwd when there is one, or that project's OWN specialists are silently missing
    // (callers go through hooks/useSpecialists.ts).
    list: (opts?: { cwd?: string; ensurePersonalFolder?: boolean }) => Promise<import('./types').SpecialistsListResult>;
    getDelegatedModels: () => Promise<import('./types').DelegatedModelsView>;
    setDelegatedModel: (
      tier: 'budget' | 'frontier',
      binding: { providerId: string; modelId: string } | null,
    ) => Promise<{ ok: true } | { ok: false; error: string }>;
    steer: (sessionId: string, childId: string, text: string) => Promise<{ ok: true } | { ok: false; error: string }>;
    interrupt: (sessionId: string, childId: string) => Promise<{ ok: true } | { ok: false; error: string }>;
    // The editor in Settings: your own specialist files, on the computer's own window only.
    read: (id: string, cwd?: string) => Promise<import('./types').SpecialistReadResult>;
    save: (request: import('./types').SpecialistSaveRequest) => Promise<import('./types').SpecialistSaveResult>;
    delete: (id: string, cwd?: string) => Promise<{ ok: true } | { ok: false; error: string }>;
  };
  // Outside agents a chat can hand work to (shared/linked-agents.ts).
  linkedAgents: LinkedAgentsBridge;
  // Local llama.cpp engine. install() streams via onInstallProgress; onStatusChanged pushes state changes.
  engine: {
    status: () => Promise<any>;
    install: () => Promise<any>;
    restart: () => Promise<any>;
    // A thin alias for setConfig({contextSize}).
    setContext: (contextSize: number) => Promise<any>;
    /** Every engine-wide setting in one write: the context length and the two
     *  speed switches. The value saves immediately; it reaches the engine
     *  once the reply that is streaming right now has finished, which is what
     *  the returned status's `configApplyPending` reports. */
    setConfig: (patch: {
      contextSize?: number;
      speed?: Partial<import('./engine-types').EngineSpeedSettings>;
    }) => Promise<any>;
    onInstallProgress: (cb: (p: any) => void) => () => void;
    onStatusChanged: (cb: (s: any) => void) => () => void;
    // Live per-model residency.
    models: () => Promise<import('./engine-types').EngineModel[]>;
    /** What a faster backend needs before it can be installed (Linux ROCm). */
    prereqs: (backend: string) => Promise<import('./engine-types').EnginePrereqs>;
    /** What the every-model settings window needs to know about the computer. */
    settingsFacts: () => Promise<import('./engine-types').EngineSettingsFacts | null>;
    /** Opens a plain shell and TYPES an install command without running it; resolves with the new session. */
    runInTerminal: (command: string) => Promise<{ sessionId: string }>;
  };
  // Voice. Optional: absent where there is no speech engine, and the composer then hides the mic (shared/voice-types.ts).
  voice?: VoiceBridge;
  voiceVocabulary?: VoiceVocabularyBridge;
  // Pages. Optional: without it the header hides pinned buttons and the library shows an error (shared/pages-types.ts).
  pages?: PagesBridge;
  // Pages sharing (task 16): share, add, update. Shape: shared/page-share-types.ts.
  pageShare?: PageShareBridge;
  // The walled-off address for untrusted documents (task 18). Shape: shared/wall-types.ts.
  wall?: WallBridge;
  // Automations (pages-finish step 4). Shape: shared/automation-types.ts.
  automations?: AutomationsBridge;
  // Office (build plan Task 5). Optional: absent in any host with no Office channels, and the file panels then keep their
  // usual buttons. The remote client and the phone carry it, but their hosts refuse every call (desktop only).
  // Shape: shared/office-types.ts.
  office?: OfficeBridge;
  chatImport: ChatImportBridge;
  /** The Mesh's Devices screens (design 2.4). Absent on a host with no Mesh channels; every call answers "off" while the Mesh switch is off. */
  mesh?: MeshBridge;
  // Model manager: catalog, HF search, downloads, endpoint detectors, engine backend switch.
  models: {
    curated: () => Promise<any[]>;
    search: (query: string) => Promise<any[]>;
    quants: (repo: string) => Promise<any[]>;
    download: (repo: string, quant: any) => Promise<{ downloadId: string }>;
    downloadCancel: (downloadId: string) => Promise<boolean>;
    /** `shownFiles`: the file names a confirmation listed (a model in an added folder) - the delete refuses if the fresh list differs. */
    delete: (id: string, shownFiles?: string[]) => Promise<boolean>;
    installed: () => Promise<import('./model-manager-types').InstalledLocalModel[]>;
    // Main reads the manifest beside the .partial; no Hugging Face round trip.
    resume: (modelId: string) => Promise<{ downloadId: string }>;
    detectEndpoints: () => Promise<any[]>;
    setBackend: (backend: string) => Promise<any>;
    onDownloadProgress: (cb: (p: any) => void) => () => void;
    // Memory guard before create/swap, and [Reload Model].
    memoryCheck: (modelId: string) => Promise<{ verdict: 'ok' | 'tight' | 'too-large'; headline: string; detail: string }>;
    load: (modelId: string, sessionId?: string) => Promise<boolean>;
    /** One model's settings as STORED: the dialog also shows a pending save and why the model last failed to load. */
    settings: (modelId: string) => Promise<import('./model-manager-types').StoredModelSettings>;
    /** Saves a model's settings and remembers (or forgets) its memory warning: one write for all the dialog owns. */
    setSettings: (
      modelId: string,
      patch: import('./model-manager-types').ModelSettingsWrite,
    ) => Promise<import('./model-manager-types').StoredModelSettings>;
    /** What one model's file allows, and the reply values in force when a setting is left alone. */
    settingsFacts: (modelId: string) => Promise<import('./model-manager-types').ModelSettingsFacts | null>;
    /** Puts back what the last save replaced. */
    undoLastChange: (modelId: string) => Promise<import('./model-manager-types').StoredModelSettings | null>;
    /** One fixed task, timed; the result is stored with the settings. */
    speedTest: (modelId: string) => Promise<import('./model-manager-types').StoredModelSettings | null>;
    /** Fetch a local model's vision projector and move both into a folder. */
    addVision: (modelId: string) => Promise<{ downloadId: string }>;
    /** The folders models are read from, own folder first. `probe`: cheap re-check (scans only if a folder root changed). */
    folders: (probe?: boolean) => Promise<import('./model-manager-types').ModelFolderInfo[]>;
    /** Computer only: list an extra folder (nothing is copied or moved). */
    addFolder: (path: string) => Promise<import('./model-manager-types').ModelFolderInfo[]>;
    /** Computer only: stop listing a folder (no file is touched). */
    removeFolder: (path: string) => Promise<import('./model-manager-types').ModelFolderInfo[]>;
    /** Computer only: where new downloads go; null = the app's own folder. */
    setDownloadFolder: (path: string | null) => Promise<import('./model-manager-types').ModelFolderInfo[]>;
  };
  // Android hardware back button; no-op stubs on desktop.
  system?: {
    notifyStackState: (empty: boolean) => void;
    onBack: (cb: () => void) => () => void;
  };
  // Cross-device sync spaces. Optional for remote/Android builds without the member.
  syncSpaces?: {
    status: () => Promise<any>;
    enable: (enabled: boolean) => Promise<any>;
    // Optional spaceId narrows to one space (Project View "Sync now"); omit for all.
    syncNow: (spaceId?: string) => Promise<{ ok: boolean }>;
    createProject: (name: string) => Promise<{ ok: true; path: string } | { ok: false; error: string }>;
    // Display-name-only rename, on every device; and stop syncing.
    renameProject?: (name: string, displayName: string) => Promise<{ ok: boolean; error?: string }>;
    stopProject?: (name: string) => Promise<{ ok: boolean; error?: string }>;
    // Remove a synced project everywhere.
    removeProject?: (name: string) => Promise<{ ok: boolean; error?: string }>;
    // Conversation-lease takeover. Optional for older builds. leaseTakeover asks the holder to hand off, then acquires;
    // leaseForce overwrites a stale lease. `self` comes from the deviceId, so our own lease skips the dialog.
    leaseQuery?: (claudeSessionId: string) => Promise<{ held: boolean; device?: string; deviceId?: string; self?: boolean; source?: string }>;
    // 'undeliverable' = the holder was never asked; 'timeout' = asked, no answer.
    leaseTakeover?: (claudeSessionId: string) => Promise<{ outcome: 'ready' | 'timeout' | 'error' | 'undeliverable' }>;
    leaseForce?: (claudeSessionId: string) => Promise<{ ok: boolean }>;
    // "Your devices". Optional for older builds, so callers check `typeof fn === 'function'`. self:true marks this machine.
    listDevices?: () => Promise<Array<{ schemaVersion: number; id: string; name: string; platform: string; lastSeen: number; updatedAt: number; self: boolean }>>;
    renameDevice?: (id: string, name: string) => Promise<{ ok: boolean }>;
    // { ok:false, error } for THIS machine's own row, which would be re-created next launch.
    removeDevice?: (id: string) => Promise<{ ok: boolean; error?: string }>;
    onEvent: (cb: (e: unknown) => void) => () => void;
  };
}

// Declared here, derived from the contract, so renderer calls see the type the bridges are checked against.
declare global {
  interface Window {
    claude: ClaudeApi;
  }
}
