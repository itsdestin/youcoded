import { contextBridge, ipcRenderer, IpcRendererEvent, webFrame, webUtils } from 'electron';
import type { AuthStartResponse, AuthPollResponse, PostRatingInput } from '../renderer/state/marketplace-api-client';
import type { MarketplaceUser } from './marketplace-auth-store';
import type { ApiResult } from './marketplace-api-handlers';
import type { AttentionSummary, AttentionReport, PerformanceConfigSnapshot, ReopenEntry, SessionMetaResult, TranscriptEvent } from '../shared/types';
// Type-only (erased at build), so the sandboxed preload still resolves nothing at
// runtime — same footing as the '../shared/types' line above.
import type { FirstRunState } from '../shared/first-run-types';
import type { ChatGptAccountStatus } from '../shared/chatgpt-types';
import type { ClaudeAccountStatus } from '../shared/claude-account-types';
import type { PreloadBridge } from '../shared/backend-contract';

// WHY: buddy geometry and pointer offsets are native DIPs, so its CSS pixels
// must stay at 100% even when a same-origin main window is zoomed. In Electron
// 41 webFrame sets a temporary per-frame zoom (unlike webContents' host zoom).
// Reapply on every preload/reload, without splitting theme protocol or storage
// into another session, or resetting the main window's chosen zoom.
const buddyMode = new URLSearchParams(location.search).get('mode');
if (['buddy-mascot', 'buddy-chat', 'buddy-bar'].includes(buddyMode ?? '')) {
  webFrame.setZoomFactor(1);
}

// WHY type-only shared alias: avoid a drifting mirrored update result in the sandbox.
type ChangelogIpcResult = import('../shared/update-install-types').UpdateChangelogResult;

// IPC channel names inlined here because Electron's sandboxed preload
// cannot resolve relative imports to other modules. The list below is GENERATED from
// shared/backend-contract.ts (WHY one-core R2, Destin 2026-09-29: generated, still statically
// enumerated): every channel is a literal in this file, no Proxy, no runtime lookup.
// Edit the contract, then `node scripts/generate-preload-channels.mjs` (build/dev do it for you).
// >>> GENERATED-CHANNELS — written by scripts/generate-preload-channels.mjs from shared/backend-contract.ts. Do not edit by hand.
const IPC = {
  SESSION_CREATE: 'session:create',
  HANDOFF_BEGIN: 'handoff:begin',
  HANDOFF_STATUS: 'handoff:status',
  HANDOFF_WAIT: 'handoff:wait',
  HANDOFF_RETRY: 'handoff:retry',
  HANDOFF_SAVED_COPY: 'handoff:saved-copy',
  HANDOFF_FORCE: 'handoff:force',
  HANDOFF_CANCEL: 'handoff:cancel',
  HANDOFF_CREATE_PARAMS: 'handoff:create-params',
  SESSION_DESTROY: 'session:destroy',
  SESSION_INPUT: 'session:input',
  SESSION_CLAUDE_CONTROL: 'session:claude-control',
  SESSION_QUEUE_ACTION: 'session:queue-action',
  SESSION_RESIZE: 'session:resize',
  SESSION_LIST: 'session:list',
  SESSION_SWITCH: 'session:switch',
  SESSION_SELECTED: 'session:selected',
  SKILLS_LIST: 'skills:list',
  COMMANDS_LIST: 'commands:list',
  SKILLS_LIST_MARKETPLACE: 'skills:list-marketplace',
  SKILLS_GET_DETAIL: 'skills:get-detail',
  SKILLS_SEARCH: 'skills:search',
  SKILLS_INSTALL: 'skills:install',
  SKILLS_UNINSTALL: 'skills:uninstall',
  SKILLS_GET_FAVORITES: 'skills:get-favorites',
  SKILLS_SET_FAVORITE: 'skills:set-favorite',
  SKILLS_GET_CHIPS: 'skills:get-chips',
  SKILLS_SET_CHIPS: 'skills:set-chips',
  SKILLS_GET_OVERRIDE: 'skills:get-override',
  SKILLS_SET_OVERRIDE: 'skills:set-override',
  SKILLS_CREATE_PROMPT: 'skills:create-prompt',
  SKILLS_DELETE_PROMPT: 'skills:delete-prompt',
  SKILLS_PUBLISH: 'skills:publish',
  SKILLS_GET_SHARE_LINK: 'skills:get-share-link',
  SKILLS_IMPORT_FROM_LINK: 'skills:import-from-link',
  SKILLS_GET_CURATED_DEFAULTS: 'skills:get-curated-defaults',
  SKILLS_GET_FEATURED: 'skills:get-featured',
  INTEGRATIONS_LIST: 'integrations:list',
  INTEGRATIONS_INSTALL: 'integrations:install',
  INTEGRATIONS_UNINSTALL: 'integrations:uninstall',
  INTEGRATIONS_STATUS: 'integrations:status',
  INTEGRATIONS_CONFIGURE: 'integrations:configure',
  INTEGRATIONS_CONNECT: 'integrations:connect',
  PLATFORM_GET: 'platform:get',
  SKILLS_GET_INTEGRATION_INFO: 'skills:get-integration-info',
  SKILLS_INSTALL_MANY: 'skills:install-many',
  TERMINAL_READY: 'session:terminal-ready',
  TERMINAL_ACK: 'session:terminal-ack',
  NOTE_SEND_REFUSED: 'session:note-send-refused',
  TERMINAL_REPAINT: 'session:terminal-repaint',
  SESSION_CREATED: 'session:created',
  SESSION_DESTROYED: 'session:destroyed',
  SESSION_HANDED_OVER: 'session:handed-over',
  SESSION_MOVED: 'session:moved',
  PTY_OUTPUT: 'pty:output',
  HOOK_EVENT: 'hook:event',
  SESSION_RENAMED: 'session:renamed',
  DIALOG_OPEN_FILE: 'dialog:open-file',
  DIALOG_OPEN_FOLDER: 'dialog:open-folder',
  DIALOG_OPEN_SOUND: 'dialog:open-sound',
  CLIPBOARD_SAVE_IMAGE: 'clipboard:save-image',
  STATUS_DATA: 'status:data',
  READ_TRANSCRIPT_META: 'transcript:read-meta',
  OPEN_CHANGELOG: 'shell:open-changelog',
  UPDATE_CHANGELOG: 'update:changelog',
  UPDATE_DOWNLOAD: 'update:download',
  UPDATE_CANCEL: 'update:cancel',
  UPDATE_LAUNCH: 'update:launch',
  UPDATE_PROGRESS: 'update:progress',
  UPDATE_INSTALL_PROGRESS: 'update:install-progress',
  UPDATE_GET_CACHED_DOWNLOAD: 'update:get-cached-download',
  UPDATE_GET_BETA_CHANNEL: 'update:get-beta-channel',
  UPDATE_SET_BETA_CHANNEL: 'update:set-beta-channel',
  UPDATE_GET_AUTO_INSTALL: 'update:get-auto-install',
  UPDATE_SET_AUTO_INSTALL: 'update:set-auto-install',
  UPDATE_RESTART_TO_UPDATE: 'update:restart-to-update',
  OPEN_EXTERNAL: 'shell:open-external',
  SHOW_ITEM_IN_FOLDER: 'shell:show-item-in-folder',
  PICTURE_ACTION: 'shell:picture-action',
  OPEN_PATH: 'shell:open-path',
  PERMISSION_RESPOND: 'permission:respond',
  REMOTE_GET_CONFIG: 'remote:get-config',
  REMOTE_SET_PASSWORD: 'remote:set-password',
  REMOTE_SET_CONFIG: 'remote:set-config',
  REMOTE_DETECT_TAILSCALE: 'remote:detect-tailscale',
  REMOTE_GET_CLIENT_COUNT: 'remote:get-client-count',
  REMOTE_GET_CLIENT_LIST: 'remote:get-client-list',
  REMOTE_STATUS: 'remote:status',
  REMOTE_DEVICES_LIST: 'remote:devices:list',
  REMOTE_DEVICES_RENAME: 'remote:devices:rename',
  REMOTE_DEVICES_UNPAIR: 'remote:devices:unpair',
  REMOTE_INSTALL_TAILSCALE: 'remote:install-tailscale',
  REMOTE_AUTH_TAILSCALE: 'remote:auth-tailscale',
  REMOTE_REHYDRATE: 'remote:rehydrate',
  UI_ACTION_BROADCAST: 'ui:action:broadcast',
  UI_ACTION_RECEIVED: 'ui:action:received',
  TRANSCRIPT_EVENT: 'transcript:event',
  TRANSCRIPT_SHRINK: 'transcript:shrink',
  SESSION_BROWSE: 'session:browse',
  SESSION_RESUME_MODE: 'session:resume-mode',
  SESSION_HISTORY: 'session:history',
  SESSION_SET_FLAG: 'session:set-flag',
  SESSION_MENU_LOCK: 'session:menu-lock',
  PROMPT_ANSWER: 'prompt:answer',
  PROMPT_MENU: 'prompt:menu',
  MODELS_AVAILABLE: 'models:available',
  MODE_CYCLE: 'mode:cycle',
  MODE_SET: 'mode:set',
  SESSION_META_CHANGED: 'session:meta-changed',
  SESSION_SET_TAG: 'session:set-tag',
  SESSION_SET_NOTE: 'session:set-note',
  SESSION_NAMING_GET: 'session-naming:get',
  SESSION_NAMING_SET: 'session-naming:set',
  SESSION_NAMING_TITLE: 'session-naming:title',
  SESSION_NAMING_RENAME: 'session-naming:rename',
  SESSION_WORKFLOW_STOP: 'session:workflow-stop',
  SESSION_PEER_TITLES: 'session:peer-titles',
  SESSION_GET_META: 'session:get-meta',
  SESSION_REOPEN_LIST: 'session:reopen-list',
  SESSION_FORGET_REOPEN: 'session:forget-reopen',
  TAGS_LIST: 'tags:list',
  TAGS_CREATE: 'tags:create',
  TAGS_UPDATE: 'tags:update',
  TAGS_DELETE: 'tags:delete',
  TAGS_CHANGED: 'tags:changed',
  FOLDERS_LIST: 'folders:list',
  FOLDERS_ADD: 'folders:add',
  FOLDERS_REMOVE: 'folders:remove',
  FOLDERS_RENAME: 'folders:rename',
  FOLDERS_SET_DESCRIPTION: 'folders:set-description',
  THEME_RELOAD: 'theme:reload',
  THEME_LIST: 'theme:list',
  THEME_READ_FILE: 'theme:read-file',
  THEME_WRITE_FILE: 'theme:write-file',
  WINDOW_MINIMIZE: 'window:minimize',
  WINDOW_MAXIMIZE: 'window:maximize',
  WINDOW_CLOSE: 'window:close',
  WINDOW_SET_ICON: 'window:set-icon',
  WINDOW_SET_TRAFFIC_LIGHT_POS: 'window:set-traffic-light-pos',
  WINDOW_CLOSE_REQUEST: 'window:close-request',
  WINDOW_ANSWER_CLOSE: 'window:answer-close',
  WINDOW_CLOSE_REQUEST_CANCELLED: 'window:close-request-cancelled',
  ZOOM_IN: 'zoom:in',
  ZOOM_OUT: 'zoom:out',
  ZOOM_RESET: 'zoom:reset',
  ZOOM_GET: 'zoom:get',
  THEME_MARKETPLACE_LIST: 'theme-marketplace:list',
  THEME_MARKETPLACE_DETAIL: 'theme-marketplace:detail',
  THEME_MARKETPLACE_INSTALL: 'theme-marketplace:install',
  THEME_MARKETPLACE_UNINSTALL: 'theme-marketplace:uninstall',
  THEME_MARKETPLACE_UPDATE: 'theme-marketplace:update',
  THEME_MARKETPLACE_PUBLISH: 'theme-marketplace:publish',
  THEME_MARKETPLACE_GENERATE_PREVIEW: 'theme-marketplace:generate-preview',
  THEME_MARKETPLACE_RESOLVE_PUBLISH_STATE: 'theme-marketplace:resolve-publish-state',
  THEME_MARKETPLACE_REFRESH_REGISTRY: 'theme-marketplace:refresh-registry',
  MARKETPLACE_GET_PACKAGES: 'marketplace:get-packages',
  SKILLS_UPDATE: 'skills:update',
  MARKETPLACE_INVALIDATE_CACHE: 'marketplace:invalidate-cache',
  MARKETPLACE_READ_COMPONENT: 'marketplace:read-component',
  FIRST_RUN_STATE: 'first-run:state',
  FIRST_RUN_RETRY: 'first-run:retry',
  FIRST_RUN_START_AUTH: 'first-run:start-auth',
  FIRST_RUN_SUBMIT_API_KEY: 'first-run:submit-api-key',
  FIRST_RUN_CANCEL_AUTH: 'first-run:cancel-auth',
  FIRST_RUN_SKIP: 'first-run:skip',
  FIRST_RUN_LOCAL_SETUP: 'first-run:local-setup',
  FIRST_RUN_CONNECT_LOCAL_APP: 'first-run:connect-local-app',
  FIRST_RUN_LOCAL_DOWNLOAD: 'first-run:local-download',
  FIRST_RUN_RESUME_LOCAL_DOWNLOAD: 'first-run:resume-local-download',
  SYNC_GET_STATUS: 'sync:get-status',
  SYNC_GET_CONFIG: 'sync:get-config',
  SYNC_SET_CONFIG: 'sync:set-config',
  SYNC_FORCE: 'sync:force',
  SYNC_GET_LOG: 'sync:get-log',
  SYNC_DISMISS_WARNING: 'sync:dismiss-warning',
  SYNC_SPACES_STATUS: 'syncspaces:status',
  SYNC_SPACES_ENABLE: 'syncspaces:enable',
  SYNC_SPACES_SYNC_NOW: 'syncspaces:sync-now',
  SYNC_SPACES_CREATE_PROJECT: 'syncspaces:create-project',
  SYNC_SPACES_IMPORT_PROJECT: 'syncspaces:import-project',
  SYNC_SPACES_RENAME_PROJECT: 'syncspaces:rename-project',
  SYNC_SPACES_SET_PROJECT_DESCRIPTION: 'syncspaces:set-project-description',
  SYNC_SPACES_STOP_PROJECT: 'syncspaces:stop-project',
  SYNC_SPACES_REMOVE_PROJECT: 'syncspaces:remove-project',
  SYNC_SPACES_LEASE_QUERY: 'syncspaces:lease-query',
  SYNC_SPACES_LEASE_TAKEOVER: 'syncspaces:lease-takeover',
  SYNC_SPACES_LEASE_FORCE: 'syncspaces:lease-force',
  SYNC_SPACES_LIST_DEVICES: 'syncspaces:list-devices',
  SYNC_SPACES_RENAME_DEVICE: 'syncspaces:rename-device',
  SYNC_SPACES_REMOVE_DEVICE: 'syncspaces:remove-device',
  SYNC_SPACES_EVENT: 'syncspaces:event',
  GITHUB_STATUS: 'github:status',
  GITHUB_CONNECT_START: 'github:connect-start',
  GITHUB_CONNECT_CANCEL: 'github:connect-cancel',
  GITHUB_INSTALL_GH: 'github:install-gh',
  GITHUB_DISCONNECT: 'github:disconnect',
  GITHUB_CONNECT_DONE: 'github:connect-done',
  WINDOW_GET_ID: 'window:get-id',
  WINDOW_DIRECTORY_UPDATED: 'window:directory-updated',
  WINDOW_GET_DIRECTORY: 'window:get-directory',
  WINDOW_LEADER_CHANGED: 'window:leader-changed',
  WINDOW_OPEN_DETACHED: 'window:open-detached',
  WINDOW_FOCUS_AND_SWITCH: 'window:focus-and-switch',
  SESSION_OWNERSHIP_ACQUIRED: 'session:ownership-acquired',
  SESSION_OWNERSHIP_LOST: 'session:ownership-lost',
  DETACH_CLAIM_PENDING: 'detach:claim-pending',
  SESSION_OPEN: 'session:open',
  SESSION_UNWATCH: 'session:unwatch',
  SESSION_SEND_OUTCOMES: 'session:send-outcomes',
  SESSION_SUMMARY: 'session:summary',
  SESSION_LIVE: 'session:live',
  SESSION_PERMISSION_MODE: 'session:permission-mode',
  SESSION_REFILL: 'session:refill',
  SESSION_WATCH_STATE: 'session:watch-state',
  HOOK_REPLAY_COMPLETE: 'hook:replay-complete',
  SESSION_DETACH_START: 'session:detach-start',
  SESSION_DETACH_LIVE: 'session:detach-live',
  SESSION_DRAG_WINDOW_MOVE: 'session:drag-window-move',
  SESSION_DRAG_STARTED: 'session:drag-started',
  SESSION_DRAG_ENDED: 'session:drag-ended',
  SESSION_DRAG_DROPPED: 'session:drag-dropped',
  SESSION_DRAG_ADOPT: 'session:drag-adopt',
  SESSION_DROP_RESOLVE: 'session:drop-resolve',
  CROSS_WINDOW_CURSOR: 'session:cross-window-cursor',
  TRANSCRIPT_PAGE: 'transcript:page',
  APPEARANCE_BROADCAST: 'appearance:broadcast',
  APPEARANCE_SYNC: 'appearance:sync',
  APPEARANCE_GET_FAVORITE_THEMES: 'appearance:get-favorite-themes',
  APPEARANCE_FAVORITE_THEME: 'appearance:favorite-theme',
  BUDDY_SHOW: 'buddy:show',
  BUDDY_HIDE: 'buddy:hide',
  BUDDY_TOGGLE_CHAT: 'buddy:toggle-chat',
  BUDDY_SET_SESSION: 'buddy:set-session',
  BUDDY_GET_VIEWED_SESSION: 'buddy:get-viewed-session',
  BUDDY_MOVE_MASCOT: 'buddy:move-mascot',
  BUDDY_CAPTURE_DESKTOP: 'buddy:capture-desktop',
  BUDDY_ATTACH_FILE: 'buddy:attach-file',
  BUDDY_DRAG_ENDED: 'buddy:drag-ended',
  BUDDY_MASCOT_HIT: 'buddy:mascot-hit',
  BUDDY_OPEN_MAIN: 'buddy:open-main',
  BUDDY_DISMISS: 'buddy:dismiss',
  BUDDY_GET_STATUS: 'buddy:get-status',
  BUDDY_STATUS_CHANGED: 'buddy:status-changed',
  BUDDY_BAR_STATE: 'buddy:bar-state',
  BUDDY_MASCOT_STATE: 'buddy:mascot-state',
  BUDDY_CHAT_STATE: 'buddy:chat-state',
  BUDDY_TOGGLE_CHAT_SIZE: 'buddy:toggle-chat-size',
  BUDDY_CHAT_SIZE: 'buddy:chat-size',
  BUDDY_HELPER_STATUS: 'buddy:helper-status',
  BUDDY_INSTALL_HELPER: 'buddy:install-helper',
  BUDDY_REMOVE_HELPER: 'buddy:remove-helper',
  SESSION_FOCUS_REQUEST: 'session:focus-request',
  SESSION_SEEN_IN_BUDDY: 'session:seen-in-buddy',
  SESSION_ATTENTION_SUMMARY: 'session:attention-summary',
  ATTENTION_REPORT: 'attention:report',
  ATTENTION_GET_SUMMARY: 'attention:get-summary',
  DEV_LOG_TAIL: 'dev:log-tail',
  DEV_DIAGNOSTICS: 'dev:diagnostics',
  DEV_SUMMARIZE_ISSUE: 'dev:summarize-issue',
  DEV_SUBMIT_ISSUE: 'dev:submit-issue',
  DEV_INSTALL_WORKSPACE: 'dev:install-workspace',
  DEV_SETUP_WORKSPACE: 'dev:setup-workspace',
  DEV_SETUP_STATUS: 'dev:setup-status',
  DEV_SETUP_CLEAR: 'dev:setup-clear',
  DEV_INSTALL_PROGRESS: 'dev:install-progress',
  DEV_OPEN_SESSION_IN: 'dev:open-session-in',
  PERFORMANCE_GET_CONFIG: 'performance:get-config',
  PERFORMANCE_SET_CONFIG: 'performance:set-config',
  APP_RESTART: 'app:restart',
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
  BROWSER_STATE_CHANGED: 'browser:state-changed',
  BROWSER_FRAME: 'browser:frame',
  BROWSER_INFO_CHANGED: 'browser:info-changed',
  SYSTEM_NOTIFY_STACK_STATE: 'system:notify-stack-state',
  SYSTEM_BACK: 'system:back',
  NATIVE_SUPPORTED: 'native:supported',
  NATIVE_SEND: 'native:send',
  NATIVE_QUEUE_REMOVE: 'native:queue-remove',
  NATIVE_QUEUE_SEND_NOW: 'native:queue-send-now',
  NATIVE_INTERRUPT: 'native:interrupt',
  NATIVE_RETRY: 'native:retry',
  NATIVE_CONTINUE_TURN: 'native:continue-turn',
  NATIVE_STARTUP_ACTION: 'native:startup-action',
  NATIVE_COMPACT: 'native:compact',
  NATIVE_CLEAR: 'native:clear',
  NATIVE_INVOKE_SKILL: 'native:invoke-skill',
  NATIVE_SET_BINDING: 'native:set-binding',
  NATIVE_SWITCH_MODEL: 'native:switch-model',
  NATIVE_SET_CONTEXT_SIZE: 'native:set-context-size',
  NATIVE_SET_PERMISSION_MODE: 'native:set-permission-mode',
  NATIVE_GET_PERMISSION_MODE: 'native:get-permission-mode',
  NATIVE_PERMISSION_MODE: 'native:permission-mode',
  NATIVE_GET_CONTEXT_PREFERENCES: 'native:get-context-preferences',
  NATIVE_SET_CONTEXT_PREFERENCES: 'native:set-context-preferences',
  NATIVE_GET_STEP_GUARD: 'native:get-step-guard',
  NATIVE_SET_STEP_GUARD: 'native:set-step-guard',
  NATIVE_SESSIONS_LIST: 'native:sessions-list',
  NATIVE_KILL_SHELL: 'native:kill-shell',
  NATIVE_SUBMIT_ADMIN_PASSWORD: 'native:submit-admin-password',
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
  CHATGPT_STATUS: 'chatgpt:status',
  CHATGPT_SIGN_IN: 'chatgpt:sign-in',
  CHATGPT_CANCEL_SIGN_IN: 'chatgpt:cancel-sign-in',
  CHATGPT_SIGN_OUT: 'chatgpt:sign-out',
  OPENROUTER_SIGN_IN_STATUS: 'openrouter:sign-in-status',
  OPENROUTER_SIGN_IN: 'openrouter:sign-in',
  OPENROUTER_CANCEL_SIGN_IN: 'openrouter:cancel-sign-in',
  CLAUDE_CODE_STATUS: 'claude-code:status',
  CLAUDE_CODE_INSTALL: 'claude-code:install',
  CLAUDE_CODE_SIGN_IN: 'claude-code:sign-in',
  CLAUDE_CODE_CANCEL_SIGN_IN: 'claude-code:cancel-sign-in',
  NETWORK_CHECK: 'network:check',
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
  MESH_CHATS: 'mesh:chats',
  MESH_OPEN_CHAT: 'mesh:open-chat',
  MESH_CONTINUE_HERE: 'mesh:continue-here',
  MESH_MOVE_FACTS: 'mesh:move-facts',
  MESH_MOVE_CHAT: 'mesh:move-chat',
  MESH_UPLOAD_ATTACHMENT: 'mesh:upload-attachment',
  MESH_WATCH_CALL: 'mesh:watch-call',
  MESH_FETCH_PROJECT_FACTS: 'mesh:fetch-project-facts',
  MESH_FETCH_PROJECT: 'mesh:fetch-project',
  MESH_FETCH_PROJECT_CANCEL: 'mesh:fetch-project-cancel',
  MESH_FETCH_PROJECT_ACTIVE: 'mesh:fetch-project-active',
  MESH_FETCH_PROJECT_EVENT: 'mesh:fetch-project-event',
  MESH_SYNC_PROBLEMS: 'mesh:sync-problems',
  MESH_RESETUP_PROJECT: 'mesh:resetup-project',
  MESH_RESTORE_FROM_GITHUB: 'mesh:restore-from-github',
  MESH_RESTORE_FROM_BACKUP: 'mesh:restore-from-backup',
  MESH_BACKUP_NOW: 'mesh:backup-now',
  MESH_SYNC_PROBLEMS_CHANGED: 'mesh:sync-problems-changed',
  MESH_NOTE_SWITCHED: 'mesh:note-switched',
  MESH_NOTICES_CHANGED: 'mesh:notices-changed',
  MESH_TRASH_LIST: 'mesh:trash-list',
  MESH_TRASH_RESTORE: 'mesh:trash-restore',
  MESH_TRASH_RESTORE_ALL: 'mesh:trash-restore-all',
  MESH_BATTERY_EXEMPTION_STATUS: 'mesh:battery-exemption-status',
  MESH_BATTERY_EXEMPTION_REQUEST: 'mesh:battery-exemption-request',
  MESH_BATTERY_ASK_SHOWN: 'mesh:battery-ask-shown',
  MESH_BATTERY_ASK_SHOWN_SET: 'mesh:battery-ask-shown-set',
  MESH_DIRECT_GET: 'mesh:direct-get',
  MESH_DIRECT_SET: 'mesh:direct-set',
  MESH_RENAME_DEVICE: 'mesh:rename-device',
  MESH_MAKE_SUPER_HOST: 'mesh:make-super-host',
  MESH_REMOVE_SUPER_HOST: 'mesh:remove-super-host',
  MESH_DIRECT_ASK_SHOWN: 'mesh:direct-ask-shown',
  MESH_DIRECT_ASK_SHOWN_SET: 'mesh:direct-ask-shown-set',
  SEARCH_LIST: 'search:list',
  SEARCH_SET_KEY: 'search:set-key',
  SEARCH_REMOVE_KEY: 'search:remove-key',
  SEARCH_TEST: 'search:test',
  PAGES_LIST: 'pages:list',
  PAGES_GET: 'pages:get',
  PAGES_SET_PINNED: 'pages:set-pinned',
  PAGES_SET_DATA: 'pages:set-data',
  PAGES_CHANGED: 'pages:changed',
  PAGES_APPROVE: 'pages:approve',
  PAGES_REMOVE_CONNECTION: 'pages:remove-connection',
  PAGES_REFRESH: 'pages:refresh',
  PAGES_SAVED_KEYS: 'pages:saved-keys',
  PAGES_DELETE_SAVED_KEY: 'pages:delete-saved-key',
  PAGES_FETCH: 'pages:fetch',
  PAGES_PLAID: 'pages:plaid',
  PAGES_RUN_PROGRAM: 'pages:run-program',
  PAGES_STOP_PROGRAMS: 'pages:stop-programs',
  PAGES_SOCKET_OPEN: 'pages:socket-open',
  PAGES_SOCKET_SEND: 'pages:socket-send',
  PAGES_SOCKET_CLOSE: 'pages:socket-close',
  PAGES_SOCKET_PING: 'pages:socket-ping',
  PAGES_SOCKET_EVENT: 'pages:socket-event',
  PAGES_VIDEO_START: 'pages:video-start',
  PAGES_VIDEO_STOP: 'pages:video-stop',
  PAGES_VIDEO_PING: 'pages:video-ping',
  FS_READ_HEAD: 'fs:read-head',
  FILE_UPLOAD: 'file:upload',
  PERMISSIONS_LIST: 'permissions:list',
  PERMISSIONS_REMOVE: 'permissions:remove',
  PERMISSIONS_REMOVE_PROJECT: 'permissions:remove-project',
  SPECIALISTS_LIST: 'specialists:list',
  SPECIALISTS_DELEGATED_GET: 'specialists:delegated-get',
  SPECIALISTS_DELEGATED_SET: 'specialists:delegated-set',
  SPECIALISTS_STEER: 'specialists:steer',
  SPECIALISTS_INTERRUPT: 'specialists:interrupt',
  SPECIALISTS_EVENT: 'specialists:event',
  ENGINE_STATUS: 'engine:status',
  ENGINE_INSTALL: 'engine:install',
  ENGINE_RESTART: 'engine:restart',
  ENGINE_INSTALL_PROGRESS: 'engine:install-progress',
  ENGINE_STATUS_CHANGED: 'engine:status-changed',
  ENGINE_SET_BACKEND: 'engine:set-backend',
  ENGINE_SET_CONTEXT: 'engine:set-context',
  ENGINE_SET_CONFIG: 'engine:set-config',
  ENGINE_RUN_IN_TERMINAL: 'engine:run-in-terminal',
  ENGINE_PREREQS: 'engine:prereqs',
  MODELS_CURATED: 'models:curated',
  MODELS_SEARCH: 'models:search',
  MODELS_QUANTS: 'models:quants',
  MODELS_DOWNLOAD: 'models:download',
  MODELS_DOWNLOAD_CANCEL: 'models:download-cancel',
  MODELS_DOWNLOAD_PROGRESS: 'models:download-progress',
  MODELS_DELETE: 'models:delete',
  MODELS_INSTALLED: 'models:installed',
  MODELS_RESUME: 'models:resume',
  MODELS_SETTINGS: 'models:settings',
  MODELS_SET_SETTINGS: 'models:set-settings',
  MODELS_ADD_VISION: 'models:add-vision',
  MODELS_FOLDERS: 'models:folders',
  MODELS_ADD_FOLDER: 'models:add-folder',
  MODELS_REMOVE_FOLDER: 'models:remove-folder',
  MODELS_SET_DOWNLOAD_FOLDER: 'models:set-download-folder',
  ENDPOINTS_DETECT: 'endpoints:detect',
  ENGINE_MODELS: 'engine:models',
  ENGINE_MODELS_CHANGED: 'engine:models-changed',
  NATIVE_MODEL_STATE: 'native:model-state',
  NATIVE_SHELL_EVENT: 'native:shell-event',
  MODELS_MEMORY_CHECK: 'models:memory-check',
  MODELS_LOAD: 'models:load',
  VOICE_STATUS: 'voice:status',
  VOICE_DOWNLOAD: 'voice:download',
  VOICE_START: 'voice:start',
  VOICE_STOP: 'voice:stop',
  VOICE_CANCEL: 'voice:cancel',
  VOICE_MIC_ACCESS: 'voice:mic-access',
  VOICE_VOCABULARY_GET: 'voice:vocabulary-get',
  VOICE_VOCABULARY_SAVE: 'voice:vocabulary-save',
  VOICE_AUDIO: 'voice:audio',
  VOICE_EVENT: 'voice:event',
  PERF_HITCH_BATCH: 'perf:hitch-batch',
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
  OFFICE_CHANGED: 'office:changed',
  OFFICE_JOURNAL_REQUEST: 'office:journal-request',
  OFFICE_UNSAVED_PROMPT: 'office:unsaved-prompt',
  OFFICE_COMMENTS_REQUEST: 'office:comments-request',
  PTY_RAW_BYTES: 'pty:raw-bytes',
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
  MARKETPLACE_RATE: 'marketplace:rate',
  MARKETPLACE_RATE_DELETE: 'marketplace:rate:delete',
  MARKETPLACE_THUMB: 'marketplace:thumb',
  MARKETPLACE_THUMB_GET: 'marketplace:thumb:get',
  MARKETPLACE_COMMENT: 'marketplace:comment',
  MARKETPLACE_THEME_LIKE: 'marketplace:theme:like',
  MARKETPLACE_REPORT: 'marketplace:report',
  REMOTE_ATTENTION_CHANGED: 'remote:attention-changed',
  ANALYTICS_GET_OPT_IN: 'analytics:get-opt-in',
  ANALYTICS_SET_OPT_IN: 'analytics:set-opt-in',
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
  ARTIFACTS_LIST_ALL_FILES: 'artifacts:list-all-files',
  ARTIFACTS_LIST_FOLDER: 'artifacts:list-folder',
  ARTIFACTS_LIST_PROJECT: 'artifacts:list-project',
  ARTIFACTS_LIST_PROJECTS_INDEX: 'artifacts:list-projects-index',
  ARTIFACTS_LIST_SESSION: 'artifacts:list-session',
  ARTIFACTS_READ_BINARY: 'artifacts:read-binary',
  ARTIFACTS_REMOVE_RECORD: 'artifacts:remove-record',
  ARTIFACTS_RENAME: 'artifacts:rename',
  ARTIFACTS_RESOLVE_PATH: 'artifacts:resolve-path',
  ARTIFACTS_SAVE: 'artifacts:save',
  ARTIFACTS_SEARCH_CONTENT: 'artifacts:search-content',
  ARTIFACTS_UNWATCH_PROJECT: 'artifacts:unwatch-project',
  ARTIFACTS_WATCH_PROJECT: 'artifacts:watch-project',
  CHATSEARCH_READ: 'chatsearch:read',
  CHATSEARCH_RESOLVE: 'chatsearch:resolve',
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
  GET_HOME_PATH: 'get-home-path',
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
  TERMINAL_GET_SCREEN_TEXT: 'terminal:get-screen-text',
  WINDOW_FULLSCREEN_CHANGED: 'window:fullscreen-changed',
} as const;
// <<< GENERATED-CHANNELS

// >>> GENERATED-CAPABILITIES — written by scripts/generate-preload-channels.mjs from shared/capabilities.ts. Do not edit by hand.
const PROTOCOL_VERSION = 1;
const DESKTOP_WINDOW_CAPABILITIES = {
  nativeWindows: true,
  openInOs: true,
  openExternal: true,
  git: true,
  themePictures: true,
  themeRigs: true,
  terminalTransport: 'text',
  terminalScreenRead: true,
  nativeSessions: true,
  chatgptAccount: true,
  buddy: true,
  projectWrites: true,
  contentSearch: true,
  liveHandoff: true,
  sessionRecord: true,
  assistantBrowser: true,
  cloudSync: true,
} as const;
// <<< GENERATED-CAPABILITIES

// The pushes `session.open`'s answer replays through the live listeners (see session.play below). A list, not "anything", so a
// confused answer cannot make this window emit a channel it never meant to (an ipcRenderer.emit of an arbitrary name).
const PLAYABLE_PUSHES = new Set<string>([
  'transcript:event', 'transcript:shrink', 'hook:event', 'hook:replay-complete', 'specialists:event',
  'native:shell-event', 'native:session-context', 'native:permission-mode', 'native:model-state',
  // One-core R5-4a: the shared lines and live facts, and a Claude Code session's mode as the host read it.
  'session:live', 'session:permission-mode',
]);

// ── Hitch recorder, renderer half (2026-10-05) ─────────────────────────────────────────
// WHY here: the sandboxed preload cannot import another module, and a second preload file
// would need its own per-window registration. The main half (hitch-recorder.ts) documents
// what is and is not recorded; this half only OBSERVES what the browser already measured:
// it adds no work when nothing is slow (the observers call back only for a >50 ms frame or
// a >=104 ms interaction) and never reads text, keys or element content. Desktop only —
// nothing is added to window.claude, so the shared bridge shape is untouched.
interface HitchEnv {
  PerformanceObserver: any;
  perf: { timeOrigin: number; now?: () => number; getEntriesByType(t: string): any[]; getEntriesByName(n: string): any[] }; // not `performance:` — mock-shim-window.test.ts finds the bridge's namespace by that name
  document: any;
  window: any;
  now: () => number;
  setTimeout: (f: () => void, ms: number) => unknown;
  send: (batch: unknown) => void;
  mode: string | null;
  /** This page's own directory URL: only scripts under it are named. */
  base: string;
  /** Switch marks (below). All optional: a window without them simply records no switches. */
  raf?: (f: () => void) => unknown;
  cancelRaf?: (h: unknown) => void;
  clearTimeout?: (h: unknown) => void;
  MutationObserver?: any;
}
const MAX_PLAUSIBLE = 120_000; // ms: a 'frame' longer than 2 min means the computer slept, not that the page hitched
const HITCH_EVENTS = ['keydown', 'pointerdown', 'pointerup', 'click', 'input'];
export function installHitchRecorder(env: HitchEnv): { mode: string } | null {
  const PO = env.PerformanceObserver;
  if (!PO) return null;
  const supported: string[] = PO.supportedEntryTypes || [];
  const mode = supported.includes('long-animation-frame') ? 'loaf' : supported.includes('longtask') ? 'longtask' : 'none';
  if (mode === 'none') return { mode };
  let buf: any[] = [], swBuf: any[] = []; // switch lines have their own array and cap (switch marks block)
  let tally = { f: 0, fms: 0, over: 0, oms: 0 }; // 50-100 ms frames (count, summed ms); entries past the rate limit (count, summed ms)
  let dropped = 0;
  let timer: unknown = null;
  let winStart = 0, winCount = 0, severeCount = 0;
  // WHY: small inputs must not crowd out severe evidence. Main independently enforces this bounded 30 + 5 policy.
  const SEVERE_PER_MIN = 5, SEVERE_MS = 1000;
  let elsAt = -1e9;
  let els = 0;
  let startupSent = false;
  let sw: any = null; // the switch in flight, or null (switch marks block below)
  let swOver = 0; // switch lines the window itself dropped over its own cap, for the next batch
  const r = (n: unknown) => (typeof n === 'number' && isFinite(n) ? Math.round(n) : 0);
  const kindOf = (t: any): string => {
    try {
      if (!t || !t.closest) return 'other';
      if (t.closest('.xterm')) return 'terminal';
      if (t.closest('textarea,input,[contenteditable="true"]')) return 'text-input';
      if (t.closest('[data-chat-session-id]')) return 'chat';
    } catch { /* detached node */ }
    return 'other';
  };
  // Only scripts of the app's own bundle may be named: Chromium reports a script's URL/function even when it is a user file
  // (e.g. a file:// path), so anything outside this window's own base is "other" with no function name.
  const own = (u: unknown): boolean => typeof u === 'string' && (u === '' || /^(data|blob):/.test(u) || u.startsWith(env.base));
  const base = (u: unknown): string => {
    if (typeof u !== 'string' || !u || /^(data|blob):/.test(u)) return 'inline'; // never carry inline/blob content
    if (!u.startsWith(env.base)) return 'other';
    return u.split(/[?#]/)[0].split('/').pop()!.slice(0, 60);
  };
  // Invoker -> a shape that cannot carry user data: '' for script starts (the invoker IS the script URL), 'url' for anything
  // path/URL-like, TAG.onevent for element listeners (ids and classes dropped), a plain dotted name otherwise.
  const invoker = (type: unknown, raw: unknown): string => {
    if (type === 'classic-script' || type === 'module-script') return '';
    const v = String(raw || '').slice(0, 200);
    if (/[/?\s\\]|:\/\//.test(v)) return 'url';
    const el = /^([A-Za-z][A-Za-z0-9-]*)[#.].*\.(on[a-z]+)$/.exec(v);
    if (el) return `${el[1]}.${el[2]}`;
    const plain = v.replace(/#.*$/, '');
    return /^[A-Za-z0-9_.:-]{1,60}$/.test(plain) && /^[A-Za-z]+(?:[.:][A-Za-z]+)?$/.test(plain) && !/^[A-Z]+\.[a-z-]+$/.test(plain) ? plain : plain ? 'other' : '';
  };
  // Hitch-time context only: no layout reads. The element count walks the tree, so it is
  // cached for 10 s — a burst of hitches pays for it once.
  const ctx = () => {
    const d = env.document;
    const t = env.now();
    if (t - elsAt > 10_000) { elsAt = t; try { els = d.getElementsByTagName('*').length; } catch { els = 0; } }
    return {
      vis: d.visibilityState, foc: !!d.hasFocus(), vm: d.documentElement?.dataset?.viewMode,
      dlg: !!d.querySelector('[role="dialog"]'), scr: !!d.querySelector('[data-screen-open="true"]'),
      dpr: env.window.devicePixelRatio, els,
    };
  };
  const flush = () => {
    timer = null;
    if (!buf.length && !swBuf.length && !tally.f && !tally.over && !dropped && !swOver) return;
    const batch = { v: 1, mode, kind: env.mode, entries: buf, sw: swBuf, swOver, tally, dropped };
    buf = []; swBuf = []; swOver = 0; tally = { f: 0, fms: 0, over: 0, oms: 0 }; dropped = 0;
    try { env.send(batch); } catch { /* instrumentation never throws into the app */ }
  };
  const arm = () => { if (!timer) timer = env.setTimeout(flush, 5000); };
  const keep = (e: any) => {
    const t = env.now();
    if (t - winStart >= 60_000) { winStart = t; winCount = 0; severeCount = 0; }
    if (winCount < 30) winCount++;
    else if (e.d >= SEVERE_MS && severeCount < SEVERE_PER_MIN) severeCount++;
    else { tally.over++; tally.oms += r(e.d); arm(); return; }
    e.ctx = ctx();
    if (buf.length >= 200) { buf.shift(); dropped++; }
    buf.push(e);
    arm();
  };
  const t0 = (e: any) => r(env.perf.timeOrigin + e.startTime);
  // ── Switch marks (2026-10-05) ───────────────────────────────────────────────────────────
  // WHAT: one `switch` line per session switch (format + privacy: docs/hitch-recorder.md, validation: hitch-validate.ts).
  // HOW IT HEARS ABOUT A SWITCH: the page (renderer/state/switch-marks.ts) dispatches a DOM event on `document` — nothing is added
  // to window.claude, so the bridge shape stays shared with Android/remote. The detail is a JSON STRING (a plain object would not
  // survive the world boundary) holding enums, ints and the session id; the id is used ONLY to find the pane in memory and is never
  // sent to main or written. Anything unexpected in the detail is ignored.
  // COST: nothing runs between switches except two idle event listeners. A switch arms: one requestAnimationFrame (first frame),
  // one MutationObserver on the visible chat pane (childList/subtree/characterData only — attributes are not watched), one
  // layout-shift observer and one or two timers, and ALL of it is torn down when the switch settles, is interrupted, or after
  // SW_CAP_MS, whichever is first. No layout reads: entry counts walk a handful of siblings, never the pane's whole subtree.
  // DEFINITIONS (blind spots are documented, not hidden):
  //  - START: the user's input event timestamp (pointerdown/click/keydown) when the page passed one, else the moment the page noticed.
  //  - FIRST FRAME: the first task after the animation frame that followed React's commit of the new pane — i.e. about when that
  //    frame was produced. Not a GPU "presented" time (no browser API gives one to a page).
  //  - SETTLED (chat view): SW_QUIET_MS with no DOM change in the pane and no layout shift; reported as the moment of the LAST change
  //    (never earlier than the first frame). Pure paint/GPU work, CSS animations and attribute-only changes are invisible to it.
  //  - SETTLED (terminal view): xterm draws on a canvas, so a DOM observer sees nothing. It is the moment xterm finished PARSING the
  //    backlog the hidden terminal had queued (an empty write whose callback runs after the drain), or the first frame if there was
  //    none. WebGL repaint after that is not seen.
  //  - A streaming destination whose pane never goes quiet ends at the cap with settled = null, why = "streaming".
  const SW_QUIET_MS = 150;
  const SW_CAP_MS = 3000;
  const SW_PER_MIN = 120;
  const SW_CAUSES = ['pill', 'menu', 'key', 'drawer', 'auto', 'other'];
  const SW_KINDS = ['claude', 'native', 'shell'];
  const SW_ID_RE = /^[A-Za-z0-9_:.-]{1,100}$/;
  const pnow = (): number => (typeof env.perf.now === 'function' ? env.perf.now() : env.now() - env.perf.timeOrigin);
  const visited = new Set<string>(); // sessions this window has shown (memory only; never written)
  let lastSwitchStart = -1;
  let swWinStart = 0;
  let swWinCount = 0;
  let swToken = 0;
  let frameObs: any = null;
  let evObs: any = null;
  const paneOf = (id: string): any => {
    try { return env.document.querySelector(`[data-chat-session-id="${id}"]`); } catch { return null; }
  };
  // Entries are siblings under one parent: the first one is near the top of the markup, so this is O(1) however long the chat is.
  const entriesIn = (pane: any): number | null => {
    try {
      if (!pane) return null;
      const first = pane.querySelector('.timeline-entry');
      return first && first.parentElement ? first.parentElement.childElementCount : 0;
    } catch { return null; }
  };
  const drain = (obs: any, handler: (l: any) => void) => {
    // Entries the browser has queued but not yet delivered belong to this switch: take them now rather than lose them.
    try { const recs = obs && obs.takeRecords ? obs.takeRecords() : []; if (recs.length) handler({ getEntries: () => recs }); } catch { /* ignore */ }
  };
  const swTeardown = (x: any) => {
    try { x.mo && x.mo.disconnect(); } catch { /* ignore */ }
    try { x.lso && x.lso.disconnect(); } catch { /* ignore */ }
    x.mo = null; x.lso = null; x.pane = null;
    const ct = env.clearTimeout, cr = env.cancelRaf;
    if (ct) { if (x.capT) ct(x.capT); if (x.quietT) ct(x.quietT); if (x.ffT) ct(x.ffT); }
    if (cr && x.rafH) cr(x.rafH);
    x.capT = x.quietT = x.ffT = x.rafH = null;
  };
  const swEnd = (end: string, settleAt?: number) => {
    const x = sw;
    if (!x) return;
    const endAt = settleAt ?? pnow();
    // Deliver what the browser has queued, so the last frames/events/mutations/shifts count (the handlers file them under `sw`,
    // so the switch is still open here).
    drain(frameObs, onFramesOrTasks);
    drain(evObs, onEvents);
    sw = null; // from here nothing re-enters while the record is built
    if (x.mo) { try { const recs = x.mo.takeRecords(); x.mutN += recs.length; } catch { /* ignore */ } }
    if (x.lso) drain(x.lso, (l: any) => noteShifts(x, l));
    let loaf = 0, loafMs = 0, ind: number | null = null;
    for (const [st, du] of x.frames) if (st + du >= x.t0 && st <= endAt + 50) { loaf++; loafMs += du; }
    for (const [st, dl] of x.evs) if (st >= x.t0 - 1 && st <= endAt + 50) ind = Math.max(ind ?? 0, dl);
    const e2 = x.vm === 'chat' ? entriesIn(paneOf(x.id)) : null;
    swTeardown(x);
    const settled = end === 'settled';
    const line = {
      t: r(env.perf.timeOrigin + x.t0), cause: x.cause, vm: x.vm, dk: x.dk, str: x.str, cold: x.cold, open: x.open,
      ff: x.ff === null ? null : r(x.ff - x.t0), st: settled ? r(Math.max(x.ff ?? 0, endAt) - x.t0) : null,
      end, e1: x.e1, e2, mut: Math.min(x.mutN, 1e7), ls: x.ls, lsv: Math.round(x.lsv * 1000) / 1000,
      loaf, loafMs: r(loafMs), ind: ind === null ? null : r(ind), gap: x.gap, drain: x.drain,
    };
    const t = env.now();
    if (t - swWinStart >= 60_000) { swWinStart = t; swWinCount = 0; }
    if (swWinCount >= SW_PER_MIN) { swOver++; arm(); return; } // window-side cap; main enforces its own
    swWinCount++;
    if (swBuf.length >= 200) { swBuf.shift(); dropped++; }
    swBuf.push(line);
    arm();
  };
  const noteShifts = (x: any, list: any) => {
    for (const e of list.getEntries()) {
      // Chat view: only a shift of something INSIDE the new pane counts. The document-wide observer also sees the session strip's
      // pills resizing for ~200 ms after every switch (measured on the rig: ~14 tiny shifts per switch, even into an empty chat), which
      // would otherwise read as "the new pane is still changing". A shift with no usable source node cannot be attributed and is skipped.
      // Shifts the browser calls "caused by input" (any shift within 500 ms of the click, i.e. every one of a real switch's) DO count:
      // the switch is the cause, which is exactly what is being measured. Terminal view: all shifts are counted but do not delay settling.
      if (x.vm === 'chat') {
        const pane = x.pane;
        const srcs = e.sources;
        if (!pane || !srcs || !Array.prototype.some.call(srcs, (s: any) => s && s.node && pane.contains(s.node))) continue;
      }
      x.ls++; x.lsv += Number(e.value) || 0;
      if (x.vm === 'chat' && typeof e.startTime === 'number') x.lastChange = Math.max(x.lastChange, e.startTime);
    }
  };
  /** Chat view: the pane is quiet once nothing has changed for SW_QUIET_MS; checked by ONE timer that re-arms itself. */
  const swQuietCheck = (token: number) => {
    const x = sw;
    if (!x || x.token !== token) return;
    x.quietT = null;
    // Pull in changes the browser has not yet delivered before judging "quiet".
    if (x.mo) { try { const recs = x.mo.takeRecords(); if (recs.length) { x.mutN += recs.length; x.lastChange = pnow(); } } catch { /* ignore */ } }
    if (x.lso) drain(x.lso, (l: any) => noteShifts(x, l));
    const wait = x.lastChange + SW_QUIET_MS - pnow();
    if (wait > 1) { x.quietT = env.setTimeout(() => swQuietCheck(token), Math.ceil(wait)); return; }
    swEnd('settled', Math.max(x.ff ?? 0, x.lastChange));
  };
  const swFirstFrame = (token: number) => {
    const x = sw;
    if (!x || x.token !== token) return;
    x.ff = pnow();
    x.ffT = null;
    if (x.vm === 'chat') {
      const pane = paneOf(x.id);
      x.e1 = entriesIn(pane);
      if (pane) x.pane = pane;
      if (!x.mo && pane && env.MutationObserver) armMutations(x, pane, token);
      x.quietT = env.setTimeout(() => swQuietCheck(token), SW_QUIET_MS);
    } else if (x.termAt !== null) {
      swEnd('settled', Math.max(x.ff, x.termAt));
    }
    // Terminal view otherwise waits for the page's "drained" event, or the cap.
  };
  const armMutations = (x: any, pane: any, token: number) => {
    try {
      x.mo = new env.MutationObserver((recs: any[]) => {
        if (!sw || sw.token !== token) return;
        sw.mutN += recs.length;
        sw.lastChange = pnow();
      });
      x.mo.observe(pane, { childList: true, subtree: true, characterData: true });
    } catch { x.mo = null; }
  };
  const swStart = (d: any) => {
    const now = pnow();
    if (sw) swEnd('interrupted');
    const id = typeof d.id === 'string' && SW_ID_RE.test(d.id) ? d.id : '';
    const cold = !visited.has(id);
    if (id) { if (visited.size >= 500) visited.clear(); visited.add(id); } // 500 is far past any real window; a clear only makes a few revisits read as first visits
    if (d.r !== 1) return; // the page marks a first selection / not-a-switch with r = 0: remembered as visited, not recorded
    if (env.document.visibilityState === 'hidden') return; // no frames are produced for a hidden page: nothing a person could feel
    const vm = d.vm === 'terminal' ? 'terminal' : 'chat';
    // The page's own event timestamp (same clock as performance.now()) when it is plausible, else "now".
    const t0 = typeof d.t === 'number' && isFinite(d.t) && d.t <= now + 5 && d.t >= now - 5000 ? d.t : now;
    const gap = lastSwitchStart >= 0 ? Math.min(3_600_000, Math.max(0, r(t0 - lastSwitchStart))) : null;
    lastSwitchStart = t0;
    const token = ++swToken;
    const x: any = {
      token, id, t0, vm, cold, gap, q: typeof d.q === 'number' ? d.q : 0, // q = the page's own switch number: a drained report for an older switch must not settle this one
      cause: SW_CAUSES.includes(d.c) ? d.c : 'other',
      dk: SW_KINDS.includes(d.k) ? d.k : 'claude',
      str: d.s === 1, open: Math.max(0, Math.min(10_000, r(d.n))),
      drain: vm === 'terminal' && typeof d.dr === 'number' && isFinite(d.dr) && d.dr >= 0 ? Math.min(1e9, r(d.dr)) : null,
      ff: null, e1: null, mutN: 0, ls: 0, lsv: 0, lastChange: now,
      // Terminal view with no terminal show reported (a native session's terminal that was never mounted): nothing to wait for.
      termAt: vm === 'terminal' && typeof d.dr !== 'number' ? now : null,
      frames: [], evs: [], pane: null, mo: null, lso: null, capT: null, quietT: null, ffT: null, rafH: null,
    };
    sw = x;
    try {
      if (vm === 'chat') x.pane = paneOf(id);
      if (env.MutationObserver && x.pane) armMutations(x, x.pane, token);
      if ((env.PerformanceObserver.supportedEntryTypes || []).includes('layout-shift')) {
        x.lso = new env.PerformanceObserver((l: any) => { if (sw && sw.token === token) noteShifts(sw, l); });
        x.lso.observe({ type: 'layout-shift' });
      }
    } catch { /* an observer that cannot be created just means fewer counts */ }
    // First frame = the first TASK after the frame whose rAF callback ran next (the rAF callback itself runs BEFORE that frame is drawn).
    const raf = env.raf;
    const afterFrame = () => { x.ffT = env.setTimeout(() => swFirstFrame(token), 0); };
    if (raf) x.rafH = raf(afterFrame); else afterFrame();
    x.capT = env.setTimeout(() => {
      if (!sw || sw.token !== token) return;
      swEnd(sw.str ? 'streaming' : 'cap');
    }, Math.max(1, Math.ceil(SW_CAP_MS - (now - t0))));
  };
  const parse = (e: any): any => {
    try {
      const raw = e && e.detail;
      if (typeof raw !== 'string' || raw.length > 600) return null;
      const d = JSON.parse(raw);
      return d && typeof d === 'object' && !Array.isArray(d) ? d : null;
    } catch { return null; }
  };
  const swHeard = (e: any) => { const d = parse(e); if (d) { try { swStart(d); } catch { sw = null; } } };
  const swNoSession = () => { if (sw) swEnd('closed'); }; // the last session went away mid-switch
  const swTermDrained = (e: any) => {
    const d = parse(e);
    const x = sw;
    if (!d || !x || d.q !== x.q || x.vm !== 'terminal' || x.termAt !== null) return;
    x.termAt = pnow();
    if (x.ff !== null) swEnd('settled', Math.max(x.ff, x.termAt));
  };
  const swVisibility = () => { if (sw && env.document.visibilityState === 'hidden') swEnd('hidden'); };
  const onFramesOrTasks = (l: any) => (mode === 'loaf' ? onFrames(l) : onTasks(l));
  const onFrames = (list: any) => {
    for (const e of list.getEntries()) {
      if (e.duration > MAX_PLAUSIBLE) continue; // spans a suspend/resume: not a hitch
      if (sw && sw.frames.length < 200) sw.frames.push([e.startTime, e.duration]); // switch marks: long frames seen while a switch is open
      if (e.duration < 100) { tally.f++; tally.fms += r(e.duration); arm(); continue; }
      const sl = e.styleAndLayoutStart > 0 ? e.startTime + e.duration - e.styleAndLayoutStart : 0;
      const rd = e.renderStart > 0 && e.styleAndLayoutStart > e.renderStart ? e.styleAndLayoutStart - e.renderStart : 0;
      const sc = (e.scripts ? Array.from(e.scripts as any[]) : []).sort((a: any, b: any) => b.duration - a.duration).slice(0, 3).map((s: any) => ({
        it: String(s.invokerType || '').slice(0, 40), iv: invoker(s.invokerType, s.invoker),
        fn: own(s.sourceURL) ? String(s.sourceFunctionName || '').slice(0, 60) : '', src: base(s.sourceURL), pos: r(s.sourceCharPosition),
        d: r(s.duration), fl: r(s.forcedStyleAndLayoutDuration),
      }));
      keep({ k: 'frame', t: t0(e), d: r(e.duration), b: r(e.blockingDuration), sl: r(sl), rd: r(rd), inp: e.firstUIEventTimestamp > 0, sc });
    }
  };
  const onTasks = (list: any) => {
    for (const e of list.getEntries()) {
      if (e.duration > MAX_PLAUSIBLE) continue;
      if (e.duration < 100) { tally.f++; tally.fms += r(e.duration); arm(); } else keep({ k: 'task', t: t0(e), d: r(e.duration) });
    }
  };
  const onEvents = (list: any) => {
    for (const e of list.getEntries()) {
      if (!HITCH_EVENTS.includes(e.name) || e.duration > MAX_PLAUSIBLE) continue; // interactions only: no mouseover/pointermove noise
      if (sw && sw.evs.length < 100) sw.evs.push([e.startTime, e.processingStart - e.startTime]); // switch marks: worst slow-input delay
      keep({
        k: 'event', t: t0(e), type: e.name, d: r(e.duration), delay: r(e.processingStart - e.startTime),
        proc: r(e.processingEnd - e.processingStart), pres: r(e.startTime + e.duration - e.processingEnd), tgt: kindOf(e.target),
      });
    }
  };
  try {
    if (mode === 'loaf') { frameObs = new PO(onFrames); frameObs.observe({ type: 'long-animation-frame', buffered: true }); }
    else { frameObs = new PO(onTasks); frameObs.observe({ type: 'longtask', buffered: true }); }
    if (supported.includes('event')) { evObs = new PO(onEvents); evObs.observe({ type: 'event', durationThreshold: 104 }); }
  } catch { return { mode: 'none' }; }
  env.window.addEventListener('pagehide', flush);
  try {
    env.document.addEventListener?.('yc:switch', swHeard);
    env.document.addEventListener?.('yc:switch-term', swTermDrained);
    env.document.addEventListener?.('yc:switch-none', swNoSession);
    env.document.addEventListener?.('visibilitychange', swVisibility);
  } catch { /* ignore */ }
  // One-shot, 10 s after load: the app's own yc:* marks and first paint, once per window.
  env.setTimeout(() => {
    if (startupSent) return;
    startupSent = true;
    try {
      const marks: Record<string, number> = {};
      for (const m of env.perf.getEntriesByType('mark')) if (typeof m.name === 'string' && m.name.startsWith('yc:')) marks[m.name] = r(m.startTime);
      const fcp = env.perf.getEntriesByName('first-contentful-paint')[0];
      env.send({ v: 1, mode, kind: env.mode, entries: [], tally: { f: 0, fms: 0, over: 0, oms: 0 }, dropped: 0, startup: { marks, fcp: fcp ? r(fcp.startTime) : null } });
    } catch { /* ignore */ }
  }, 10_000);
  return { mode };
}
// YOUCODED_HITCH_LOG=0 switches the whole recorder off (main drops the channel too).
if (process.env.YOUCODED_HITCH_LOG !== '0') {
  try {
    installHitchRecorder({
      PerformanceObserver, perf: performance, document, window, now: () => Date.now(),
      setTimeout: (f, ms) => setTimeout(f, ms),
      send: (batch) => ipcRenderer.send(IPC.PERF_HITCH_BATCH, batch),
      raf: (f) => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(f) : setTimeout(f, 16)),
      cancelRaf: (h) => { if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(h as number); else clearTimeout(h as any); },
      clearTimeout: (h) => clearTimeout(h as any),
      MutationObserver: typeof MutationObserver === 'function' ? MutationObserver : undefined,
      mode: new URLSearchParams(location.search).get('mode'),
      base: location.href.split(/[?#]/)[0].replace(/[^/]*$/, ''),
    });
  } catch { /* a missing browser API must never break the preload */ }
}

// Strip the transport prefix Electron puts on a rejected invoke (see the
// `chatgpt` namespace for why), keeping the handler's own sentence. Anything
// that is not that exact shape is rethrown untouched.
const INVOKE_ERROR_PREFIX = /^Error invoking remote method '[^']*': (?:Error: )?/;
/** Subscribe to one of main's office:* pushes; returns the unsubscribe. WHY a helper (final
 *  review, finding 7): the five office pushes were each a hand-written listener crammed onto one
 *  line; one shape keeps them readable and identical. */
function officePush<A extends unknown[]>(channel: string, cb: (...args: A) => void): () => void {
  const h = (_e: IpcRendererEvent, ...args: unknown[]) => cb(...(args as A));
  ipcRenderer.on(channel, h);
  return () => { ipcRenderer.off(channel, h); };
}

function unwrapInvokeError<T>(p: Promise<T>): Promise<T> {
  return p.catch((e: unknown) => {
    if (e instanceof Error && INVOKE_ERROR_PREFIX.test(e.message)) {
      throw new Error(e.message.replace(INVOKE_ERROR_PREFIX, ''));
    }
    throw e;
  });
}

// Turn a main-process {ok:false,error} answer into a rejection. Main never
// throws across IPC (house rule); the naming UI needs a rejection so its
// ErrorState + Retry can show what actually went wrong.
async function unwrap(p: Promise<any>): Promise<void> {
  const r = await p;
  if (!r || r.ok !== true) throw new Error(r?.error || 'That could not be saved.');
}

// WHY (2026-09-29 one-core R2): every call below sends ONE object ({ sessionId, text }, not (sessionId, text)) — the same object the phone sends, so one handler can serve both doors and two same-typed arguments can no longer be swapped unnoticed. tests/wire-shape-parity.test.ts checks these keys against preload's.
// The Browser namespace's two helpers: an invoke, and a push channel as subscribe → unsubscribe.
const browserInvoke = (ch: string, payload?: unknown) => ipcRenderer.invoke(ch, payload);
const browserListen = (ch: string) => (cb: (v: any) => void) => {
  const h = (_e: IpcRendererEvent, v: any) => cb(v);
  ipcRenderer.on(ch, h);
  return () => { ipcRenderer.removeListener(ch, h); };
};

contextBridge.exposeInMainWorld('claude', {
  // Dev-instance descriptor from `run-dev.sh --label` (YOUCODED_DEV_LABEL). The
  // StatusBar version pill shows it so concurrent dev instances are tellable
  // apart FROM INSIDE the window: the OS window title is set too, but KDE/Wayland
  // taskbars group by app id and render the app name, not the per-window caption,
  // so the title alone isn't reliably visible. null in the built app (env unset).
  // Same sandboxed process.env read the `native.supported` kill switch uses.

  devLabel: process.env.YOUCODED_DEV_LABEL?.trim() || null,

  // WHY (one-core R4-1, seam S7): what this screen can do, as ONE object. A phone is sent the same shape in `auth:ok`
  // (main/remote-server.ts); the screens read `window.claude.capabilities` and never guess from "am I Android". The
  // WHY runtime overrides of the generated shared values: native sessions and ChatGPT each have their own kill switch.
  protocolVersion: PROTOCOL_VERSION,
  capabilities: { ...DESKTOP_WINDOW_CAPABILITIES, nativeSessions: process.env.YOUCODED_NATIVE !== '0', chatgptAccount: process.env.YOUCODED_CHATGPT !== '0' },

  // Session naming. Its own top-level namespace because the renderer decides
  // whether the whole feature exists by asking whether this own-property is
  // present (components/assistant-settings/naming-api.ts) — a nested member
  // behind the bridge's callable catch-all would answer "yes" everywhere.
  //
  // The writes REJECT on refusal instead of resolving {ok:false}: the
  // settings card and the rename dialog show <ErrorState> from a caught error
  // and keep the previously saved value, which a resolved failure would paint
  // over as success.
  sessionNaming: {
    get: () => ipcRenderer.invoke(IPC.SESSION_NAMING_GET),
    set: (value: unknown) => unwrap(ipcRenderer.invoke(IPC.SESSION_NAMING_SET, { value })),
    title: (sessionId: string, fallback: string) =>
      ipcRenderer.invoke(IPC.SESSION_NAMING_TITLE, { sessionId, fallback }),
    rename: (sessionId: string, title: string) =>
      unwrap(ipcRenderer.invoke(IPC.SESSION_NAMING_RENAME, { sessionId, title })),
  },
  session: {
    // WHY: begin returns the pending token immediately; wait is a separate bounded observation.
    handoff: {
      begin: (conversationId: string, provider: 'claude' | 'native', create?: import('../shared/types').HandoffCreateParams) => ipcRenderer.invoke(IPC.HANDOFF_BEGIN, { conversationId, provider, create }) as Promise<import('../shared/types').HandoffAttemptResult>,
      status: (id: string) => ipcRenderer.invoke(IPC.HANDOFF_STATUS, { id }) as Promise<import('../shared/types').HandoffAttemptResult>,
      wait: (id: string) => ipcRenderer.invoke(IPC.HANDOFF_WAIT, { id }) as Promise<import('../shared/types').HandoffAttemptResult>,
      retry: (id: string) => ipcRenderer.invoke(IPC.HANDOFF_RETRY, { id }) as Promise<import('../shared/types').HandoffAttemptResult>,
      savedCopy: (id: string, consent: boolean) => ipcRenderer.invoke(IPC.HANDOFF_SAVED_COPY, { id, consent }) as Promise<import('../shared/types').HandoffAttemptResult>,
      // WHY: force is separate from saved-copy consent and names the exact holder shown to the user.
      force: (id: string, consent: boolean, expectedHolderId: string) => ipcRenderer.invoke(IPC.HANDOFF_FORCE, { id, consent, expectedHolderId }) as Promise<import('../shared/types').HandoffAttemptResult>,
      cancel: (id: string) => ipcRenderer.invoke(IPC.HANDOFF_CANCEL, { id }) as Promise<import('../shared/types').HandoffAttemptResult>,
      setCreateParams: (id: string, create: import('../shared/types').HandoffCreateParams) => ipcRenderer.invoke(IPC.HANDOFF_CREATE_PARAMS, { id, create }) as Promise<import('../shared/types').HandoffAttemptResult>,
    },
    create: (opts: { name: string; cwd: string; skipPermissions: boolean; cols?: number; rows?: number; resumeSessionId?: string; provider?: 'claude' | 'native'; model?: string }) =>
      ipcRenderer.invoke(IPC.SESSION_CREATE, opts),
    // The ONE way a conversation is filled (one-core R5-2; the host half is main/session-open.ts): the newest page, the record's recent
    // past and what only memory holds. The caller applies the answer, then calls `play` for the pushes in it. Until the answer is sent,
    // main holds this window's pushes for the session, so the answer and the live stream never overlap or leave a gap.
    open: (req: { sessionId: string; claudeSessionId?: string; projectSlug?: string; fresh?: boolean }) =>
      ipcRenderer.invoke(IPC.SESSION_OPEN, req),
    // End a PHONE's watch of one conversation (one-core R5-3). A window has no such thing (its audience is ownership), so the
    // computer's door answers ok and changes nothing; this exists so the bridge has one shape on every screen.
    unwatch: (sessionId: string) => ipcRenderer.invoke(IPC.SESSION_UNWATCH, { sessionId }),
    peerTitles: () => ipcRenderer.invoke(IPC.SESSION_PEER_TITLES) as Promise<Record<string, string>>,
    stopWorkflow: (sessionId: string, name?: string) => ipcRenderer.invoke(IPC.SESSION_WORKFLOW_STOP, { sessionId, name }),
    // Hand pushes (an open's `before` / `after`) to the SAME listeners a live push reaches. `ipcRenderer` is an event emitter, so
    // emitting the channel locally runs exactly the handlers `on.*` registered, with no second set of rules for a filled window.
    onRefill: (cb: (sessionId: string) => void) => {
      const handler = (_e: IpcRendererEvent, sessionId: string) => cb(sessionId);
      ipcRenderer.on(IPC.SESSION_REFILL, handler);
      return () => { ipcRenderer.removeListener(IPC.SESSION_REFILL, handler); };
    },
    onWatchState: (cb: (e: any) => void) => {
      const handler = (_e: IpcRendererEvent, e: any) => cb(e);
      ipcRenderer.on(IPC.SESSION_WATCH_STATE, handler);
      return () => { ipcRenderer.removeListener(IPC.SESSION_WATCH_STATE, handler); };
    },
    play: (pushes: Array<{ type: string; payload: unknown }>) => {
      for (const p of pushes ?? []) {
        if (!PLAYABLE_PUSHES.has(p.type)) continue;
        try { ipcRenderer.emit(p.type, {}, p.payload); } catch (e) { console.error('[preload] replayed push failed:', p.type, e); }
      }
    },
    // `userClose` = the person's own close (tab X, dropdown, phone): only that one tells the person's other devices. Every other caller is a plain local teardown.
    destroy: (sessionId: string, opts?: { userClose?: boolean }) =>
      ipcRenderer.invoke(IPC.SESSION_DESTROY, { sessionId, userClose: opts?.userClose === true }),   // (the key is always sent, so the handler's read of it matches what preload writes)
    list: () => ipcRenderer.invoke(IPC.SESSION_LIST),
    // The desktop talks over IPC, so there is no connection to be down. Present on both
    // bridges so the composer can ask without knowing which one it has.
    canSend: () => true,
    // One device at a time answers a menu by verified navigation — the lock
    // lives in main (menu-answer-lock.ts), shared with the remote host.
    menuLock: (sessionId: string, holder: string, action: 'acquire' | 'release'): Promise<boolean> => ipcRenderer.invoke(IPC.SESSION_MENU_LOCK, { sessionId, holder, action }),
    promptAnswer: (sessionId: string, request: unknown) => ipcRenderer.invoke(IPC.PROMPT_ANSWER, { sessionId, request }),
    sendInput: (sessionId: string, text: string, notice?: 'model-switch', sendId?: string) =>
      ipcRenderer.send(IPC.SESSION_INPUT, { sessionId, text, notice, sendId }),
    queue: { action: (sessionId: string, action: import('../shared/conversation-queue-channel-types').ConversationQueueAction) => ipcRenderer.invoke(IPC.SESSION_QUEUE_ACTION, { sessionId, action }) },
    control: (sessionId: string, request: import('../shared/claude-control-types').ClaudeControlRequest) => ipcRenderer.invoke(IPC.SESSION_CLAUDE_CONTROL, { sessionId, request }),
    // "Did the computer get my message?" (one-core R5-4b). A window's sends never cross a network, but the shape is the same on every screen.
    sendOutcomes: (sessionId: string, ids: string[]) =>
      ipcRenderer.invoke(IPC.SESSION_SEND_OUTCOMES, { sessionId, ids }),
    resize: (sessionId: string, cols: number, rows: number) =>
      ipcRenderer.send(IPC.SESSION_RESIZE, { sessionId, cols, rows }),
    signalReady: (sessionId: string) =>
      ipcRenderer.send(IPC.TERMINAL_READY, { sessionId }),
    // Flow control: "this terminal finished drawing `chars` characters" — lets main lift the brake on a
    // flooding program. Fire-and-forget; only a window the session routes to is believed (terminal-output-router.ts).
    noteSendRefused: (sessionId: string, reason: string) =>
      ipcRenderer.send(IPC.NOTE_SEND_REFUSED, { sessionId, reason }),
    ackOutput: (sessionId: string, chars: number) =>
      ipcRenderer.send(IPC.TERMINAL_ACK, { sessionId, chars }),
    // A hidden window's backlog was cut: ask the program to repaint once (main arbitrates the size nudge).
    requestRepaint: (sessionId: string) =>
      ipcRenderer.send(IPC.TERMINAL_REPAINT, { sessionId }),
    respondToPermission: (requestId: string, decision: object) =>
      ipcRenderer.invoke(IPC.PERMISSION_RESPOND, { requestId, decision }),
    // includeOpen: also list the chats open right now, marked `open` (a page's chat list; the Resume list leaves them out).
    browse: (opts?: { includeOpen?: boolean }): Promise<any[]> =>
      ipcRenderer.invoke(IPC.SESSION_BROWSE, opts?.includeOpen ? { includeOpen: true } : undefined),
    resumeMode: (req: { sessionId: string; projectPath: string }) => ipcRenderer.invoke(IPC.SESSION_RESUME_MODE, req),
    loadHistory: (sessionId: string, projectSlug: string, count?: number, all?: boolean): Promise<any[]> =>
      ipcRenderer.invoke(IPC.SESSION_HISTORY, { sessionId, projectSlug, count: count || 10, all: all || false }),
    switch: (sessionId: string) =>
      ipcRenderer.invoke(IPC.SESSION_SWITCH, { sessionId }),
    // Remote access batch 2 (§2): report this window's selection to main, which
    // caches it per window so a phone's first connect opens what the desktop shows.
    noteSelected: (sessionId: string | null) =>
      ipcRenderer.send(IPC.SESSION_SELECTED, { sessionId }),
    // Mark/unmark a session flag (complete, priority, helpful, …).
    // Persists in conversation-index.json and rides the existing sync pipeline.
    setFlag: (sessionId: string, flag: string, value: boolean) =>
      ipcRenderer.invoke(IPC.SESSION_SET_FLAG, { sessionId, flag, value }),
    // Toggle a custom user tag on a session (persists in conversation-index.json).
    setTag: (sessionId: string, tagId: string, value: boolean) =>
      ipcRenderer.invoke(IPC.SESSION_SET_TAG, { sessionId, tagId, value }),
    // Set the freeform note on a session.
    setNote: (sessionId: string, note: string) =>
      ipcRenderer.invoke(IPC.SESSION_SET_NOTE, { sessionId, note }),
    // Read a session's applied tag ids + note (used by the in-session Tag chip).
    getMeta: (sessionId: string): Promise<SessionMetaResult> =>
      ipcRenderer.invoke(IPC.SESSION_GET_META, { sessionId }),
    // Welcome back (design §3): conversation ids open at the last shutdown.
    reopenList: (): Promise<ReopenEntry[]> =>
      ipcRenderer.invoke(IPC.SESSION_REOPEN_LIST),
    forgetReopen: (ids: string[]): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.SESSION_FORGET_REOPEN, { ids }),
  },
  // Tag registry CRUD (custom user-defined tags shared across sessions).
  tags: {
    list: () => ipcRenderer.invoke('tags:list'),
    create: (label: string, color: string) => ipcRenderer.invoke('tags:create', { label, color }),
    update: (id: string, patch: object) => ipcRenderer.invoke('tags:update', { id, patch }),
    delete: (id: string) => ipcRenderer.invoke('tags:delete', { id }),
  },
  on: {
    sessionCreated: (cb: (info: any) => void) => {
      const handler = (_e: IpcRendererEvent, info: any) => cb(info);
      ipcRenderer.on(IPC.SESSION_CREATED, handler);
      return handler;
    },
    // The third argument names the tab that now shows the chat. It comes from the remote shim (the desktop's focus, batch 2 §3) AND from the main process when a chat is
    // taken to another device (the new watch tab) or a watch tab is replaced by this device's own session.
    // WHY passed through (two-computer run 13): this handler used to drop it ("a desktop window never receives it"), so a window that lost a chat to a move never carried the typed text and stayed on the moved chat's tab.
    sessionDestroyed: (cb: (id: string, exitCode: number, focusSessionId?: string | null, handingOver?: boolean, movedChat?: string) => void) => {
      // exitCode piped in so the chat reducer can classify this as a clean
      // exit vs. 'session-died'. Default to 0 when absent (older bridges).
      const handler = (_e: IpcRendererEvent, id: string, exitCode: number = 0, focusSessionId?: string | null, handingOver?: boolean, movedChat?: string) => cb(id, exitCode, focusSessionId, handingOver, movedChat);
      ipcRenderer.on(IPC.SESSION_DESTROYED, handler);
      return handler;
    },
    sessionHandedOver: (cb: (oldId: string, newId: string) => void) => {
      const handler = (_e: IpcRendererEvent, oldId: string, newId: string) => cb(oldId, newId);
      ipcRenderer.on(IPC.SESSION_HANDED_OVER, handler);
      return handler;
    },
    ptyOutput: (cb: (sessionId: string, data: string) => void) => {
      const handler = (_e: IpcRendererEvent, sid: string, data: string) => cb(sid, data);
      ipcRenderer.on(IPC.PTY_OUTPUT, handler);
      return handler;
    },
    ptyOutputForSession: (sessionId: string, cb: (data: string) => void) => {
      const channel = `pty:output:${sessionId}`;
      const handler = (_event: IpcRendererEvent, data: string) => cb(data);
      ipcRenderer.on(channel, handler);
      return () => ipcRenderer.removeListener(channel, handler);
    },
    // Shape parity with remote-shim — desktop never fires this push event
    // (Electron PTY emits pty:output strings instead). The stub keeps the
    // window.claude.on shape symmetric so an optional-chained call from a
    // future hook returns a benign no-op unsubscriber rather than crashing.
    ptyRawBytesForSession: (_sessionId: string, _cb: (data: string) => void) => {
      return () => {};
    },
    // Remote access batch 2 (§7): the host tells a reconnecting phone to clear its
    // terminal before a full redraw. A desktop terminal is never reset this way —
    // shape parity with remote-shim only, never fires here.
    ptyResetForSession: (_sessionId: string, _cb: () => void) => {
      return () => {};
    },
    // The list of permission asks still open in a session, sent at the end of every fill (`session.open`, one-core R5-2): a card
    // that is awaiting and not named was answered while this screen could not see it.
    hookReplayComplete: (cb: (payload: { sessionId: string; pendingRequestIds: string[] }) => void) => {
      const handler = (_e: IpcRendererEvent, payload: any) => cb(payload);
      ipcRenderer.on(IPC.HOOK_REPLAY_COMPLETE, handler);
      return () => { ipcRenderer.removeListener(IPC.HOOK_REPLAY_COMPLETE, handler); };
    },
    // Remote access batch 2 (§6): where a phone's copy of the conversation stands. Only
    // the remote shim ever pushes it — declared, never fires here.
    remoteConversationStatus: (_cb: unknown) => () => {},
    hookEvent: (cb: (event: any) => void) => {
      const handler = (_e: IpcRendererEvent, event: any) => cb(event);
      ipcRenderer.on(IPC.HOOK_EVENT, handler);
      return handler;
    },
    statusData: (cb: (data: any) => void) => {
      const handler = (_e: IpcRendererEvent, data: any) => cb(data);
      ipcRenderer.on(IPC.STATUS_DATA, handler);
      return handler;
    },
    // The small per-session facts (working, asks waiting, attention, history) the computer pushes about EVERY session (one-core R5-3).
    // A phone draws its dots from them; the computer's own windows derive theirs from the events they already receive, so nothing here
    // subscribes on the desktop. Present so the bridge has one shape on every screen.
    sessionSummary: (cb: (payload: any) => void) => {
      const handler = (_e: IpcRendererEvent, payload: any) => cb(payload);
      ipcRenderer.on(IPC.SESSION_SUMMARY, handler);
      return () => { ipcRenderer.removeListener(IPC.SESSION_SUMMARY, handler); };
    },
    sessionRenamed: (cb: (sessionId: string, name: string) => void) => {
      const handler = (_e: IpcRendererEvent, sid: string, name: string) => cb(sid, name);
      ipcRenderer.on(IPC.SESSION_RENAMED, handler);
      return handler;
    },
    // Plan 2b — another device took over this session's lease. Payload carries
    // the desktop sessionId + the new holder's device label, PLUS the resume
    // params (claudeSessionId / projectSlug / projectPath) so App.tsx's MovedGate
    // can offer "Resume on this device" directly. Returns the raw handler so
    // callers unsubscribe via off('session:moved', handler) — mirrors
    // sessionRenamed and stays parity with remote-shim.
    sessionMoved: (cb: (payload: { sessionId: string; device?: string; claudeSessionId?: string; projectSlug?: string; projectPath?: string }) => void) => {
      const handler = (_e: IpcRendererEvent, payload: any) => cb(payload);
      ipcRenderer.on(IPC.SESSION_MOVED, handler);
      return handler;
    },
    // Pushed when a session's metadata changes (flags, applied tags, or note).
    // Returns an UNSUBSCRIBE fn (not the raw handler) so callers can clean up via
    // `off()` — matches tagsChanged below; the leak fix for the tags hooks depends
    // on this being consistent across preload + remote-shim.
    sessionMetaChanged: (cb: (sessionId: string, meta: { flag: string; value: boolean }) => void) => {
      const handler = (_e: IpcRendererEvent, sid: string, meta: any) => cb(sid, meta);
      ipcRenderer.on(IPC.SESSION_META_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC.SESSION_META_CHANGED, handler);
    },
    // Pushed when the tag registry changes (create/update/delete) so open UIs refresh.
    tagsChanged: (cb: (payload: any) => void) => {
      const handler = (_e: any, payload: any) => cb(payload);
      ipcRenderer.on('tags:changed', handler);
      return () => ipcRenderer.removeListener('tags:changed', handler);
    },
    // Specialists 1c — one hire's ledger record changed (status,
    // model, a new note). Fired by nativeHost's 'specialists-event' listener
    // in ipc-handlers.ts, itself fed by DelegationLedger's own mutate()
    // chokepoint — never a direct emit per host method. Unsubscribe fn, same
    // as sessionMetaChanged/tagsChanged above (not the raw handler).
    specialistEvent: (cb: (e: any) => void) => {
      const handler = (_e: IpcRendererEvent, event: any) => cb(event);
      ipcRenderer.on('specialists:event', handler);
      return () => ipcRenderer.removeListener('specialists:event', handler);
    },
    // G-1: one background command's run record changed (status, tail, exit).
    // Fired by nativeHost's 'shell-event' listener in ipc-handlers.ts. Returns
    // the unsubscribe fn, same as specialistEvent.
    shellEvent: (cb: (e: any) => void) => {
      const handler = (_e: IpcRendererEvent, event: any) => cb(event);
      ipcRenderer.on('native:shell-event', handler);
      return () => ipcRenderer.removeListener('native:shell-event', handler);
    },
    // A Claude Code session's permission mode. WHY real now (one-core R5-4a): the computer's main process reads the mode footer off the
    // terminal once and pushes it here (it used to be a no-op on the desktop, where each window scanned its own copy of the bytes);
    // the Android app's own runtime pushes the same event for the same fact. Same callback shape as remote-shim.
    sessionPermissionMode: (cb: (sessionId: string, mode: string) => void) => {
      const handler = (_e: IpcRendererEvent, e: { sessionId: string; mode: string }) => { if (e) cb(e.sessionId, e.mode); };
      ipcRenderer.on(IPC.SESSION_PERMISSION_MODE, handler);
      return handler; // like every on.* that App removes with window.claude.off(channel, handler)
    },
    // The shared lines and live facts of a session (queue, model, dividers, compaction spinner, prompt cards): one-core R5-4a.
    sessionLive: (cb: (live: any) => void) => {
      const handler = (_e: IpcRendererEvent, live: any) => cb(live);
      ipcRenderer.on(IPC.SESSION_LIVE, handler);
      return () => { ipcRenderer.removeListener(IPC.SESSION_LIVE, handler); };
    },
    uiAction: (cb: (action: any) => void) => {
      const handler = (_e: IpcRendererEvent, action: any) => cb(action);
      ipcRenderer.on(IPC.UI_ACTION_RECEIVED, handler);
      return handler;
    },
    transcriptEvent: (cb: (event: TranscriptEvent) => void) => {
      const handler = (_e: IpcRendererEvent, event: TranscriptEvent) => cb(event);
      ipcRenderer.on(IPC.TRANSCRIPT_EVENT, handler);
      return handler;
    },
    // Fired on JSONL truncation — used to detect /compact completion and
    // (defensively) catch /clear even if the dispatcher intercept was bypassed.
    transcriptShrink: (cb: (payload: { sessionId: string; oldSize: number; newSize: number }) => void) => {
      const handler = (_e: IpcRendererEvent, payload: any) => cb(payload);
      ipcRenderer.on(IPC.TRANSCRIPT_SHRINK, handler);
      return handler;
    },
  },
  // Remote-access state sync — Electron-only surface (not in remote-shim.ts).
  // fireRemoteAttentionChanged: renderer→main fire when attentionState diffs.
  // (The chat-snapshot export that used to live here — a phone's copy of this window's chat state — is gone: a phone fills from the
  // computer's record, one-core R5-2.)
  fireRemoteAttentionChanged: (payload: { sessionId: string; state: string }) =>
    ipcRenderer.send(IPC.REMOTE_ATTENTION_CHANGED, payload),
  skills: {
    list: (): Promise<any[]> => ipcRenderer.invoke(IPC.SKILLS_LIST),
    listMarketplace: (filters?: any): Promise<any[]> => ipcRenderer.invoke(IPC.SKILLS_LIST_MARKETPLACE, filters),
    getDetail: (id: string): Promise<any> => ipcRenderer.invoke(IPC.SKILLS_GET_DETAIL, { id }),
    search: (query: string): Promise<any[]> => ipcRenderer.invoke(IPC.SKILLS_SEARCH, { query }),
    install: (id: string): Promise<void> => ipcRenderer.invoke(IPC.SKILLS_INSTALL, { id }),
    uninstall: (id: string): Promise<void> => ipcRenderer.invoke(IPC.SKILLS_UNINSTALL, { id }),
    getFavorites: (): Promise<string[]> => ipcRenderer.invoke(IPC.SKILLS_GET_FAVORITES),
    setFavorite: (id: string, favorited: boolean): Promise<void> => ipcRenderer.invoke(IPC.SKILLS_SET_FAVORITE, { id, favorited }),
    getChips: (): Promise<any[]> => ipcRenderer.invoke(IPC.SKILLS_GET_CHIPS),
    setChips: (chips: any[]): Promise<void> => ipcRenderer.invoke(IPC.SKILLS_SET_CHIPS, { chips }),
    getOverride: (id: string): Promise<any> => ipcRenderer.invoke(IPC.SKILLS_GET_OVERRIDE, { id }),
    setOverride: (id: string, override: any): Promise<void> => ipcRenderer.invoke(IPC.SKILLS_SET_OVERRIDE, { id, override }),
    createPrompt: (skill: any): Promise<any> => ipcRenderer.invoke(IPC.SKILLS_CREATE_PROMPT, skill),
    deletePrompt: (id: string): Promise<void> => ipcRenderer.invoke(IPC.SKILLS_DELETE_PROMPT, { id }),
    publish: (id: string): Promise<any> => ipcRenderer.invoke(IPC.SKILLS_PUBLISH, { id }),
    getShareLink: (id: string): Promise<string> => ipcRenderer.invoke(IPC.SKILLS_GET_SHARE_LINK, { id }),
    importFromLink: (encoded: string): Promise<any> => ipcRenderer.invoke(IPC.SKILLS_IMPORT_FROM_LINK, { encoded }),
    getCuratedDefaults: (): Promise<string[]> => ipcRenderer.invoke(IPC.SKILLS_GET_CURATED_DEFAULTS),
    getFeatured: (): Promise<any> => ipcRenderer.invoke(IPC.SKILLS_GET_FEATURED),
    // Decomposition v3 §9.9: integration badges for SkillDetail
    getIntegrationInfo: (id: string): Promise<any> => ipcRenderer.invoke(IPC.SKILLS_GET_INTEGRATION_INFO, { id }),
    // Decomposition v3 §9.10: onboarding helpers
    installMany: (ids: string[]): Promise<Array<{ id: string; status: string; error?: string }>> =>
      ipcRenderer.invoke(IPC.SKILLS_INSTALL_MANY, { ids }),
    // Phase 3b: update an already-installed plugin
    update: (id: string): Promise<any> => ipcRenderer.invoke(IPC.SKILLS_UPDATE, { id }),
  },
  commands: {
    list: (): Promise<any[]> => ipcRenderer.invoke(IPC.COMMANDS_LIST),
  },
  // Phase 3: unified marketplace APIs (packages map, per-entry config)
  marketplace: {
    getPackages: (): Promise<Record<string, any>> => ipcRenderer.invoke(IPC.MARKETPLACE_GET_PACKAGES),
    // Phase 4 — user-initiated cache bust.
    invalidateCache: (): Promise<void> => ipcRenderer.invoke(IPC.MARKETPLACE_INVALIDATE_CACHE),
    // In-app file viewer — returns { content, source, path } or { error }.
    readComponent: (args: { pluginId: string; kind: 'skill' | 'command' | 'agent'; name: string }): Promise<any> =>
      ipcRenderer.invoke(IPC.MARKETPLACE_READ_COMPONENT, args),
  },
  // Marketplace redesign Phase 3 — integrations as a first-class content kind.
  // Scaffold only: list/status return real data from integrations.json, but
  // install/uninstall/configure are stubbed pending Google OAuth work.
  integrations: {
    list: (): Promise<any> => ipcRenderer.invoke(IPC.INTEGRATIONS_LIST),
    install: (slug: string): Promise<any> => ipcRenderer.invoke(IPC.INTEGRATIONS_INSTALL, { slug }),
    uninstall: (slug: string): Promise<any> => ipcRenderer.invoke(IPC.INTEGRATIONS_UNINSTALL, { slug }),
    status: (slug: string): Promise<any> => ipcRenderer.invoke(IPC.INTEGRATIONS_STATUS, { slug }),
    configure: (slug: string, settings: Record<string, any>): Promise<any> =>
      ipcRenderer.invoke(IPC.INTEGRATIONS_CONFIGURE, { slug, settings }),
    connect: (slug: string): Promise<any> => ipcRenderer.invoke(IPC.INTEGRATIONS_CONNECT, { slug }),
  },
  // Returns the raw process.platform code so the renderer can gate UI (e.g.
  // hide Install buttons on macOS-only integrations when running on Windows).
  getPlatform: (): Promise<'darwin' | 'win32' | 'linux' | 'android'> =>
    ipcRenderer.invoke(IPC.PLATFORM_GET),
  // FACTS about the host windowing system, read once at preload time. Pure
  // data — the decision that consumes it lives in renderer/session-drag-model.ts,
  // so the rule ("which drag model") stays testable without a live Electron.
  //
  // Synchronous on purpose: the session strip has to choose a tear-off model in
  // the middle of a pointermove, where awaiting a round-trip would mean the
  // first drag after launch silently used the wrong one. Preload must not name
  // a model itself — the ast-grep rule preload-no-drag-model-decision pins that.
  platformFacts: {
    platform: process.platform as string,
    // Wayland vs X11 decides whether window positions and the cursor's screen
    // position are readable at all — on Wayland every such API returns zero.
    wayland: !!process.env.WAYLAND_DISPLAY || process.env.XDG_SESSION_TYPE === 'wayland',
  },
  // YouCoded account (device-code OAuth) — token stays in main process.
  // start/poll/updateProfile/setHandle/deleteAccount wrap API calls and return
  // ApiResult so the renderer can inspect HTTP status codes across the contextBridge
  // (structuredClone drops Error fields). signedIn is a pure local read; user may
  // lazily heal via /auth/me; signOut best-effort revokes the session server-side
  // before the local clear. None of those three wrap in ApiResult.
  account: {
    start: (): Promise<ApiResult<AuthStartResponse>> =>
      ipcRenderer.invoke(IPC.ACCOUNT_START),
    poll: (deviceCode: string): Promise<ApiResult<AuthPollResponse>> =>
      ipcRenderer.invoke(IPC.ACCOUNT_POLL, { deviceCode }),
    signedIn: (): Promise<boolean> =>
      ipcRenderer.invoke(IPC.ACCOUNT_SIGNED_IN),
    user: (): Promise<MarketplaceUser | null> =>
      ipcRenderer.invoke(IPC.ACCOUNT_USER),
    // Force a /auth/me round-trip and return the fresh profile (null if signed
    // out or 401-cleared). No ApiResult wrapper — same raw shape as user().
    refresh: (): Promise<MarketplaceUser | null> =>
      ipcRenderer.invoke(IPC.ACCOUNT_REFRESH),
    signOut: (): Promise<void> =>
      ipcRenderer.invoke(IPC.ACCOUNT_SIGN_OUT),
    signOutAll: (): Promise<ApiResult<void>> =>
      ipcRenderer.invoke(IPC.ACCOUNT_SIGN_OUT_ALL),
    updateProfile: (displayName: string): Promise<ApiResult<{ display_name: string }>> =>
      ipcRenderer.invoke(IPC.ACCOUNT_UPDATE_PROFILE, { displayName }),
    setHandle: (handle: string): Promise<ApiResult<{ handle: string }>> =>
      ipcRenderer.invoke(IPC.ACCOUNT_SET_HANDLE, { handle }),
    deleteAccount: (): Promise<ApiResult<void>> =>
      ipcRenderer.invoke(IPC.ACCOUNT_DELETE),
    // Export all account data. Resolves to { path } on save, { canceled: true }
    // on cancel, or { ok:false, status, error } on fetch failure — NOT ApiResult.
    exportData: (): Promise<{ path: string } | { canceled: true } | { ok: false; status: number; error: string }> =>
      ipcRenderer.invoke(IPC.ACCOUNT_EXPORT),
  },
  // Social graph (accounts Phase 2) — friends / requests / blocks. Every method
  // returns ApiResult so the renderer can read .status (404 unknown/blocked
  // handle, 429 caps, 400 self-request). Args are positional to match the
  // ipcMain.handle signatures in social-handlers.ts.
  social: {
    lookupHandle: (handle: string): Promise<ApiResult<unknown>> =>
      ipcRenderer.invoke(IPC.SOCIAL_LOOKUP_HANDLE, { handle }),
    sendRequest: (handle: string): Promise<ApiResult<unknown>> =>
      ipcRenderer.invoke(IPC.SOCIAL_SEND_REQUEST, { handle }),
    listRequests: (): Promise<ApiResult<unknown>> =>
      ipcRenderer.invoke(IPC.SOCIAL_LIST_REQUESTS),
    acceptRequest: (id: string): Promise<ApiResult<unknown>> =>
      ipcRenderer.invoke(IPC.SOCIAL_ACCEPT_REQUEST, { id }),
    declineRequest: (id: string): Promise<ApiResult<unknown>> =>
      ipcRenderer.invoke(IPC.SOCIAL_DECLINE_REQUEST, { id }),
    cancelRequest: (id: string): Promise<ApiResult<unknown>> =>
      ipcRenderer.invoke(IPC.SOCIAL_CANCEL_REQUEST, { id }),
    listFriends: (): Promise<ApiResult<unknown>> =>
      ipcRenderer.invoke(IPC.SOCIAL_LIST_FRIENDS),
    unfriend: (userId: string): Promise<ApiResult<unknown>> =>
      ipcRenderer.invoke(IPC.SOCIAL_UNFRIEND, { userId }),
    block: (userId: string): Promise<ApiResult<unknown>> =>
      ipcRenderer.invoke(IPC.SOCIAL_BLOCK, { userId }),
    unblock: (userId: string): Promise<ApiResult<unknown>> =>
      ipcRenderer.invoke(IPC.SOCIAL_UNBLOCK, { userId }),
    listBlocks: (): Promise<ApiResult<unknown>> =>
      ipcRenderer.invoke(IPC.SOCIAL_LIST_BLOCKS),
    // Presence socket. connect/disconnect/send return { ok: true };
    // all real data arrives asynchronously via onPresenceEvent. message is
    // passed positionally (matches the ipcMain.handle signature).
    presenceConnect: (opts?: { hidden?: boolean }): Promise<{ ok: true }> => // hidden = incognito (presence-socket.ts)
      ipcRenderer.invoke(IPC.SOCIAL_PRESENCE_CONNECT, opts ?? {}),
    presenceDisconnect: (): Promise<{ ok: true }> =>
      ipcRenderer.invoke(IPC.SOCIAL_PRESENCE_DISCONNECT),
    // presenceSend returns an honest receipt: { ok:false, status:0, message }
    // when no socket is connected (the frame would otherwise silently drop).
    presenceSend: (message: Record<string, unknown>): Promise<{ ok: true } | { ok: false; status: number; message: string }> =>
      ipcRenderer.invoke(IPC.SOCIAL_PRESENCE_SEND, { message }),
    // Subscribe to relayed presence events (server frames + synthetic
    // connection-state events). Returns an unsubscribe that removes the listener
    // — same pattern as onChatExportSnapshot above.
    onPresenceEvent: (cb: (ev: Record<string, unknown>) => void) => {
      const handler = (_e: IpcRendererEvent, ev: Record<string, unknown>) => cb(ev);
      ipcRenderer.on(IPC.SOCIAL_PRESENCE_EVENT, handler);
      return () => ipcRenderer.off(IPC.SOCIAL_PRESENCE_EVENT, handler);
    },
  },
  // Marketplace write endpoints — all return ApiResult so the renderer can
  // surface install-gate (403) vs. generic errors.
  marketplaceApi: {
    install: (pluginId: string): Promise<ApiResult<void>> =>
      ipcRenderer.invoke(IPC.MARKETPLACE_INSTALL, { pluginId }),
    rate: (input: PostRatingInput): Promise<ApiResult<{ hidden: boolean }>> =>
      ipcRenderer.invoke(IPC.MARKETPLACE_RATE, input),
    deleteRating: (pluginId: string): Promise<ApiResult<void>> =>
      ipcRenderer.invoke(IPC.MARKETPLACE_RATE_DELETE, { pluginId }),
    likeTheme: (themeId: string): Promise<ApiResult<{ liked: boolean }>> =>
      ipcRenderer.invoke(IPC.MARKETPLACE_THEME_LIKE, { themeId }),
    thumb: (input: { plugin_id: string; value: 'up' | 'down' | null }): Promise<ApiResult<{ vote: 'up' | 'down' | null; thumbs_up: number; thumbs_down: number }>> =>
      ipcRenderer.invoke(IPC.MARKETPLACE_THUMB, input),
    myThumb: (pluginId: string): Promise<ApiResult<{ vote: 'up' | 'down' | null; thumbs_up: number; thumbs_down: number }>> =>
      ipcRenderer.invoke(IPC.MARKETPLACE_THUMB_GET, { plugin_id: pluginId }),
    comment: (input: { plugin_id: string; text: string }): Promise<ApiResult<{ id: string; hidden: boolean }>> =>
      ipcRenderer.invoke(IPC.MARKETPLACE_COMMENT, input),
    report: (input: { rating_user_id: string; rating_plugin_id: string; reason?: string }): Promise<ApiResult<void>> =>
      ipcRenderer.invoke(IPC.MARKETPLACE_REPORT, input),
  },
  dialog: {
    openFile: (): Promise<string[]> =>
      ipcRenderer.invoke(IPC.DIALOG_OPEN_FILE),
    // WHY: Electron removed File.path (v32), so a dropped file's real location can only be read
    // here, in the preload, via webUtils. Synchronous, no IPC. Returns '' if the file has no path.
    pathForFile: (file: File): string => {
      try { return webUtils.getPathForFile(file) || ''; } catch { return ''; }
    },
    openFolder: (): Promise<string | null> =>
      ipcRenderer.invoke(IPC.DIALOG_OPEN_FOLDER),
    openSound: (): Promise<string | null> =>
      ipcRenderer.invoke(IPC.DIALOG_OPEN_SOUND),
    readTranscriptMeta: (transcriptPath: string): Promise<{ model: string; contextPercent: number } | null> =>
      ipcRenderer.invoke(IPC.READ_TRANSCRIPT_META, { path: transcriptPath }),
    saveClipboardImage: (): Promise<string | null | undefined> =>   // see backend-contract.ts for what each value means
      ipcRenderer.invoke(IPC.CLIPBOARD_SAVE_IMAGE),
  },
  shell: {
    openChangelog: (): Promise<void> =>
      ipcRenderer.invoke(IPC.OPEN_CHANGELOG),
    openExternal: (url: string): Promise<void> =>
      ipcRenderer.invoke(IPC.OPEN_EXTERNAL, { url }),
    // Reveal a file in the OS file manager (Finder / Explorer / Files).
    // originSessionId: the chat whose content named this path, when one did; main refuses only when THAT chat is a watched one.
    showItemInFolder: (filePath: string, originSessionId?: string): Promise<void> =>
      ipcRenderer.invoke(IPC.SHOW_ITEM_IN_FOLDER, { filePath, originSessionId }),
    // Copy a chat picture to the clipboard, or save it where the person picks (card #143 a). The computer fetches the bytes.
    pictureAction: (action: 'copy' | 'save', src: string): Promise<{ ok: boolean; canceled?: boolean; reason?: string }> =>
      ipcRenderer.invoke(IPC.PICTURE_ACTION, { action, src }),
    // Open a local file with the OS default app (HTML→browser, .docx→Word, …).
    // Returns the empty string on success, or an error message on failure.
    openPath: (filePath: string, originSessionId?: string): Promise<string> =>
      ipcRenderer.invoke(IPC.OPEN_PATH, { filePath, originSessionId }),
  },
  update: {
    changelog: (opts: { forceRefresh: boolean }): Promise<ChangelogIpcResult> =>
      ipcRenderer.invoke(IPC.UPDATE_CHANGELOG, opts),
    download: () => ipcRenderer.invoke(IPC.UPDATE_DOWNLOAD),
    cancel: (jobId: string) => ipcRenderer.invoke(IPC.UPDATE_CANCEL, { jobId }),
    launch: (jobId: string, filePath: string) => ipcRenderer.invoke(IPC.UPDATE_LAUNCH, { jobId, filePath }),
    getCachedDownload: (version: string) => ipcRenderer.invoke(IPC.UPDATE_GET_CACHED_DOWNLOAD, { version }),
    // Shared UpdateBetaChannelState documents saved versus effective channel.
    getBetaChannel: (): Promise<import('../shared/update-install-types').UpdateBetaChannelState> => ipcRenderer.invoke(IPC.UPDATE_GET_BETA_CHANNEL),
    setBetaChannel: (enabled: boolean): Promise<import('../shared/update-install-types').UpdateBetaChannelState> => ipcRenderer.invoke(IPC.UPDATE_SET_BETA_CHANNEL, { enabled }),
    // "Install updates automatically" (#183); {supported:false} where there is no in-app updater.
    getAutoInstall: (): Promise<import('../shared/update-install-types').UpdateAutoInstallState> => ipcRenderer.invoke(IPC.UPDATE_GET_AUTO_INSTALL),
    setAutoInstall: (enabled: boolean): Promise<import('../shared/update-install-types').UpdateAutoInstallState> => ipcRenderer.invoke(IPC.UPDATE_SET_AUTO_INSTALL, { enabled }),
    // Restart to update (#183 T3).
    restartToUpdate: (): Promise<import('../shared/update-install-types').UpdateRestartResult> => ipcRenderer.invoke(IPC.UPDATE_RESTART_TO_UPDATE),
    onInstallProgress: (handler: (ev: import('../shared/update-install-types').UpdateInstallProgressEvent) => void) => {
      const wrap = (_event: unknown, ev: import('../shared/update-install-types').UpdateInstallProgressEvent) => handler(ev);
      ipcRenderer.on(IPC.UPDATE_INSTALL_PROGRESS, wrap);
      return () => ipcRenderer.removeListener(IPC.UPDATE_INSTALL_PROGRESS, wrap);
    },
    onProgress: (handler: (ev: { jobId: string; bytesReceived: number; bytesTotal: number; percent: number }) => void) => {
      const wrap = (_event: unknown, ev: any) => handler(ev);
      ipcRenderer.on(IPC.UPDATE_PROGRESS, wrap);
      return () => ipcRenderer.removeListener(IPC.UPDATE_PROGRESS, wrap);
    },
  },
  remote: {
    getConfig: () => ipcRenderer.invoke(IPC.REMOTE_GET_CONFIG),
    setPassword: (password: string) => ipcRenderer.invoke(IPC.REMOTE_SET_PASSWORD, password),
    setConfig: (updates: { enabled?: boolean }) =>
      ipcRenderer.invoke(IPC.REMOTE_SET_CONFIG, updates),
    detectTailscale: () => ipcRenderer.invoke(IPC.REMOTE_DETECT_TAILSCALE),
    getClientCount: () => ipcRenderer.invoke(IPC.REMOTE_GET_CLIENT_COUNT),
    getClientList: () => ipcRenderer.invoke(IPC.REMOTE_GET_CLIENT_LIST),
    getStatus: () => ipcRenderer.invoke(IPC.REMOTE_STATUS),
    onStatus: (cb: (status: unknown) => void) => {
      const listener = (_e: unknown, status: unknown) => cb(status);
      ipcRenderer.on(IPC.REMOTE_STATUS, listener);
      return () => ipcRenderer.removeListener(IPC.REMOTE_STATUS, listener);
    },
    devices: {
      list: () => ipcRenderer.invoke(IPC.REMOTE_DEVICES_LIST),
      rename: (deviceId: string, name: string) => ipcRenderer.invoke(IPC.REMOTE_DEVICES_RENAME, { deviceId, name }),
      unpair: (deviceId: string) => ipcRenderer.invoke(IPC.REMOTE_DEVICES_UNPAIR, { deviceId }),
    },
    installTailscale: () => ipcRenderer.invoke(IPC.REMOTE_INSTALL_TAILSCALE),
    authTailscale: () => ipcRenderer.invoke(IPC.REMOTE_AUTH_TAILSCALE),
    broadcastAction: (action: any) => ipcRenderer.send(IPC.UI_ACTION_BROADCAST, action),
    // Batch 2 (§6): shape parity with the remote shim. The strip that calls these only
    // shows on a remote client; the desktop has no remote copy to refresh or report.
    rehydrate: () => ipcRenderer.invoke(IPC.REMOTE_REHYDRATE),
    reportFill: (_report: { round?: number; failed?: number }) => {},
  },
  model: {
    getPreference: (): Promise<string> => ipcRenderer.invoke(IPC.MODEL_GET_PREFERENCE),
    setPreference: (model: string): Promise<boolean> => ipcRenderer.invoke(IPC.MODEL_SET_PREFERENCE, { model }),
    readLastModel: (transcriptPath: string): Promise<string | null> => ipcRenderer.invoke(IPC.MODEL_READ_LAST, { transcriptPath }),
  },
  appearance: {
    get: (): Promise<{ theme?: string; themeCycle?: string[]; reducedEffects?: boolean; showTimestamps?: boolean; lookOverrides?: Record<string, unknown> } | null> =>
      ipcRenderer.invoke(IPC.APPEARANCE_GET),
    // Accepts arbitrary appearance prefs — lookOverrides holds the user's global
    // look choices laid over every theme (renderer themes/look-overrides.ts)
    set: (prefs: { theme?: string; themeCycle?: string[]; reducedEffects?: boolean; showTimestamps?: boolean; lookOverrides?: Record<string, unknown> }): Promise<boolean> =>
      ipcRenderer.invoke(IPC.APPEARANCE_SET, prefs),
    // Multi-window appearance sync: any window calling broadcast forwards its
    // change to every OTHER peer window so ThemeProvider can apply it without
    // reading from disk. onSync receives those forwards.
    broadcast: (prefs: Record<string, unknown>) => ipcRenderer.send(IPC.APPEARANCE_BROADCAST, prefs),
    onSync: (cb: (prefs: Record<string, unknown>) => void) => {
      const h = (_e: IpcRendererEvent, prefs: any) => cb(prefs);
      ipcRenderer.on(IPC.APPEARANCE_SYNC, h);
      return () => ipcRenderer.removeListener(IPC.APPEARANCE_SYNC, h);
    },
    favoriteTheme: (slug: string, favorited: boolean): Promise<string[]> =>
      ipcRenderer.invoke(IPC.APPEARANCE_FAVORITE_THEME, { slug, favorited }),
    getFavoriteThemes: (): Promise<string[]> =>
      ipcRenderer.invoke(IPC.APPEARANCE_GET_FAVORITE_THEMES),
  },
  defaults: {
    get: (): Promise<{ skipPermissions: boolean; model: string; projectFolder: string }> =>
      ipcRenderer.invoke(IPC.DEFAULTS_GET),
    set: (updates: Partial<{ skipPermissions: boolean; model: string; projectFolder: string }>): Promise<any> =>
      ipcRenderer.invoke(IPC.DEFAULTS_SET, updates),
  },
  // Anonymous analytics opt-out — read/write the gate that analytics-service
  // checks on launch. Default state is ON; users flip from About → Privacy.
  analytics: {
    getOptIn: (): Promise<boolean> => ipcRenderer.invoke(IPC.ANALYTICS_GET_OPT_IN),
    setOptIn: (enabled: boolean): Promise<void> =>
      ipcRenderer.invoke(IPC.ANALYTICS_SET_OPT_IN, { enabled }),
  },
  // Claude Code settings.json — used by Preferences panel (/config intercept).
  // Field names follow Claude Code's schema; dot-paths supported (e.g. 'permissions.defaultMode').
  settings: {
    get: (field: string): Promise<unknown> => ipcRenderer.invoke(IPC.SETTINGS_GET, { field }),
    set: (field: string, value: unknown): Promise<boolean> => ipcRenderer.invoke(IPC.SETTINGS_SET, { field, value }),
    // Card #11 a: asked once at start-up; answers the backup's path the first time after a repair, then null.
    takeRepairNotice: (): Promise<{ backupPath: string } | null> => ipcRenderer.invoke(IPC.SETTINGS_REPAIR_NOTICE),
  },
  // Fast mode + effort level — local-only state for /fast and /effort UI.
  modes: {
    get: (opts?: { sessionId?: string }): Promise<{ fast: boolean; effort: string } | null> => ipcRenderer.invoke(IPC.MODES_GET, opts),
    set: (modes: { fast?: boolean; effort?: string; sessionId?: string }): Promise<any> => ipcRenderer.invoke(IPC.MODES_SET, modes),
  },
  folders: {
    list: (): Promise<any[]> => ipcRenderer.invoke(IPC.FOLDERS_LIST),
    add: (folderPath: string, nickname?: string): Promise<any> => ipcRenderer.invoke(IPC.FOLDERS_ADD, { folderPath, nickname }),
    remove: (folderPath: string): Promise<boolean> => ipcRenderer.invoke(IPC.FOLDERS_REMOVE, { folderPath }),
    rename: (folderPath: string, nickname: string): Promise<boolean> => ipcRenderer.invoke(IPC.FOLDERS_RENAME, { folderPath, nickname }),
    setDescription: (folderPath: string, description: string): Promise<boolean> =>
      ipcRenderer.invoke(IPC.FOLDERS_SET_DESCRIPTION, { folderPath, description }),
  },
  // Settings → Development feature (bug report, contribute, known issues)
  dev: {
    logTail: (maxLines: number) =>
      ipcRenderer.invoke(IPC.DEV_LOG_TAIL, maxLines),
    diagnostics: (): Promise<string> =>
      ipcRenderer.invoke(IPC.DEV_DIAGNOSTICS),
    summarizeIssue: (args: { kind: 'bug' | 'feature'; description: string; log?: string }) =>
      ipcRenderer.invoke(IPC.DEV_SUMMARIZE_ISSUE, args),
    submitIssue: (args: { kind: 'bug' | 'feature'; title: string; summary: string; description: string; log?: string; label: 'bug' | 'enhancement' }) =>
      ipcRenderer.invoke(IPC.DEV_SUBMIT_ISSUE, args),
    installWorkspace: () =>
      ipcRenderer.invoke(IPC.DEV_INSTALL_WORKSPACE),
    setupWorkspace: () =>
      ipcRenderer.invoke(IPC.DEV_SETUP_WORKSPACE),
    setupStatus: () =>
      ipcRenderer.invoke(IPC.DEV_SETUP_STATUS),
    clearSetupStatus: () =>
      ipcRenderer.invoke(IPC.DEV_SETUP_CLEAR),
    onInstallProgress: (cb: (line: string) => void) => {
      const listener = (_e: unknown, line: string) => cb(line);
      ipcRenderer.on(IPC.DEV_INSTALL_PROGRESS, listener);
      return () => ipcRenderer.removeListener(IPC.DEV_INSTALL_PROGRESS, listener);
    },
    openSessionIn: (args: { cwd: string; initialInput?: string }) =>
      ipcRenderer.invoke(IPC.DEV_OPEN_SESSION_IN, args),
  },
  off: (channel: string, handler: (...args: any[]) => void) =>
    ipcRenderer.removeListener(channel, handler),
  removeAllListeners: (channel: string) =>
    ipcRenderer.removeAllListeners(channel),
  sync: {
    getStatus: () => ipcRenderer.invoke(IPC.SYNC_GET_STATUS),
    getConfig: () => ipcRenderer.invoke(IPC.SYNC_GET_CONFIG),
    setConfig: (updates: any) => ipcRenderer.invoke(IPC.SYNC_SET_CONFIG, { updates }),
    force: () => ipcRenderer.invoke(IPC.SYNC_FORCE),
    getLog: (lines?: number) => ipcRenderer.invoke(IPC.SYNC_GET_LOG, { lines }),
    dismissWarning: (warning: string) => ipcRenderer.invoke(IPC.SYNC_DISMISS_WARNING, { warning }),
    // V2: Per-instance backend management
    addBackend: (instance: any) => ipcRenderer.invoke('sync:add-backend', instance),
    removeBackend: (id: string) => ipcRenderer.invoke('sync:remove-backend', { id }),
    updateBackend: (id: string, updates: any) => ipcRenderer.invoke('sync:update-backend', { id, updates }),
    pushBackend: (id: string) => ipcRenderer.invoke('sync:push-backend', { id }),
    openFolder: (id: string) => ipcRenderer.invoke('sync:open-folder', { id }),
    // Guided setup wizard
    setup: {
      checkPrereqs: (backend: string) => ipcRenderer.invoke('sync:setup:check-prereqs', { backend }),
      installRclone: () => ipcRenderer.invoke('sync:setup:install-rclone'),
      checkGdrive: () => ipcRenderer.invoke('sync:setup:check-gdrive'),
      authGdrive: () => ipcRenderer.invoke('sync:setup:auth-gdrive'),
      authGithub: () => ipcRenderer.invoke('sync:setup:auth-github'),
      createRepo: (repoName: string) => ipcRenderer.invoke('sync:setup:create-repo', { repoName }),
    },
  },
  // Cross-device sync spaces (spec 2026-07-03) — the new folder-based sync
  // engine. Kept as its own namespace so it never entangles with the legacy
  // sync.* backup API above.
  syncSpaces: {
    status: () => ipcRenderer.invoke(IPC.SYNC_SPACES_STATUS),
    enable: (enabled: boolean) => ipcRenderer.invoke(IPC.SYNC_SPACES_ENABLE, { enabled }),
    // Optional spaceId narrows to one space (Project View "Sync now"); omit for all.
    syncNow: (spaceId?: string) => ipcRenderer.invoke(IPC.SYNC_SPACES_SYNC_NOW, { spaceId }),
    createProject: (name: string) => ipcRenderer.invoke(IPC.SYNC_SPACES_CREATE_PROJECT, { name }),
    // Spec §3 import: move an existing folder into ~/YouCoded/Projects/<name>.
    importProject: (sourcePath: string, name: string) =>
      ipcRenderer.invoke(IPC.SYNC_SPACES_IMPORT_PROJECT, { sourcePath, name }),
    // Cross-device rename (display-name only) + stop-syncing (2026-07-12).
    renameProject: (name: string, displayName: string) =>
      ipcRenderer.invoke(IPC.SYNC_SPACES_RENAME_PROJECT, { name, displayName }),
    stopProject: (name: string) =>
      ipcRenderer.invoke(IPC.SYNC_SPACES_STOP_PROJECT, { name }),
    // Remove = stop syncing + off every device's lists; files and GitHub untouched (backlog row 10).
    removeProject: (name: string) =>
      ipcRenderer.invoke(IPC.SYNC_SPACES_REMOVE_PROJECT, { name }),
    // Synced project description — payload-object shape, same convention
    // as renameProject above.
    setProjectDescription: (name: string, description: string) =>
      ipcRenderer.invoke(IPC.SYNC_SPACES_SET_PROJECT_DESCRIPTION, { name, description }),
    // Conversation-lease takeover. The Resume Browser calls
    // leaseQuery before resuming a store-backed row; if held elsewhere it offers
    // leaseTakeover (ask-hand-off), falling back to leaseForce on timeout.
    leaseQuery: (claudeSessionId: string) =>
      ipcRenderer.invoke(IPC.SYNC_SPACES_LEASE_QUERY, { claudeSessionId }),
    leaseTakeover: (claudeSessionId: string) =>
      ipcRenderer.invoke(IPC.SYNC_SPACES_LEASE_TAKEOVER, { claudeSessionId }),
    leaseForce: (claudeSessionId: string) =>
      ipcRenderer.invoke(IPC.SYNC_SPACES_LEASE_FORCE, { claudeSessionId }),
    // Device registry: the "Your devices" list marks the
    // current machine with self:true; renameDevice sets a friendly label.
    listDevices: () => ipcRenderer.invoke(IPC.SYNC_SPACES_LIST_DEVICES),
    renameDevice: (id: string, name: string) =>
      ipcRenderer.invoke(IPC.SYNC_SPACES_RENAME_DEVICE, { id, name }),
    // removeDevice forgets a row whose device is gone. A LIVE device re-registers
    // itself on its next launch — that's intended, not a bug.
    removeDevice: (id: string) =>
      ipcRenderer.invoke(IPC.SYNC_SPACES_REMOVE_DEVICE, { id }),
    // Returns an unsubscribe function — callers MUST invoke it on unmount to
    // avoid leaking listeners across mounts.
    onEvent: (cb: (e: unknown) => void) => {
      const listener = (_: unknown, e: unknown) => cb(e);
      ipcRenderer.on(IPC.SYNC_SPACES_EVENT, listener);
      return () => ipcRenderer.removeListener(IPC.SYNC_SPACES_EVENT, listener);
    },
  },
  // Connect-GitHub modal (device-flow auth). All the real work happens in the
  // main process (github-auth.ts + github-connect.ts); this namespace just relays
  // requests and the connect-done push event. The access token NEVER crosses this
  // boundary — only the public status/login/error fields do.
  github: {
    status: () => ipcRenderer.invoke(IPC.GITHUB_STATUS),
    // Returns {userCode, verificationUri, expiresAt} AND begins main-side polling;
    // completion arrives via onConnectDone below.
    connectStart: () => ipcRenderer.invoke(IPC.GITHUB_CONNECT_START),
    connectCancel: () => ipcRenderer.invoke(IPC.GITHUB_CONNECT_CANCEL),
    installGh: () => ipcRenderer.invoke(IPC.GITHUB_INSTALL_GH),
    // Deletes the app's stored token (Settings → GitHub → Disconnect). Does NOT
    // touch a gh CLI login — the app doesn't own that credential.
    disconnect: () => ipcRenderer.invoke(IPC.GITHUB_DISCONNECT),
    // Push subscription — returns an unsubscribe function (callers MUST invoke it
    // on unmount to avoid leaking listeners across modal open/close cycles).
    onConnectDone: (cb: (payload: { ok: boolean; login?: string; error?: string }) => void) => {
      const handler = (_e: IpcRendererEvent, payload: any) => cb(payload);
      ipcRenderer.on(IPC.GITHUB_CONNECT_DONE, handler);
      return () => ipcRenderer.removeListener(IPC.GITHUB_CONNECT_DONE, handler);
    },
  },
  getFavorites: () => ipcRenderer.invoke('favorites:get'),
  setFavorites: (favorites: string[]) => ipcRenderer.invoke('favorites:set', favorites),
  getIncognito: () => ipcRenderer.invoke('game:getIncognito'),
  setIncognito: (incognito: boolean) => ipcRenderer.invoke('game:setIncognito', incognito),
  // Async IPC — renderer must await this (was sendSync before v2.2.0)
  getHomePath: (): Promise<string> => ipcRenderer.invoke('get-home-path'),
  window: {
    minimize: () => ipcRenderer.invoke(IPC.WINDOW_MINIMIZE),
    maximize: () => ipcRenderer.invoke(IPC.WINDOW_MAXIMIZE),
    close: () => ipcRenderer.invoke(IPC.WINDOW_CLOSE),
    // Hot-swaps the window, taskbar, Dock and tray icons to the active theme's bundle (shared/theme-icons.ts),
    // or null for the app's own. Main confines every theme-asset:// URL to that theme's own folder.
    setIcon: (icons: { app: string; windows?: string; macGlass?: string; tray?: string; trayAlert?: string } | null) =>
      ipcRenderer.invoke(IPC.WINDOW_SET_ICON, { icons }),
    // macOS-only: reposition the traffic lights so they sit inside the floating
    // header chrome. Pass null to restore the OS default. No-ops on Win/Linux.
    setTrafficLightPosition: (pos: { x: number; y: number } | null) =>
      ipcRenderer.invoke(IPC.WINDOW_SET_TRAFFIC_LIGHT_POS, { pos }),
    // Fullscreen state relay — used by renderer to adjust macOS traffic light padding
    onFullscreenChanged: (handler: (isFullscreen: boolean) => void) => {
      const wrapped = (_event: IpcRendererEvent, isFullscreen: boolean) => handler(isFullscreen);
      ipcRenderer.on('window:fullscreen-changed', wrapped);
      return () => ipcRenderer.removeListener('window:fullscreen-changed', wrapped);
    },
    // Returns this renderer's BrowserWindow webContents id — used by the detach
    // subsystem so a window can identify itself when resolving cross-window drops.
    getId: (): Promise<number> => ipcRenderer.invoke(IPC.WINDOW_GET_ID),
    // Welcome back's in-app quit warning (design §4, plan T3). Main pushes
    // this instead of showing an OS dialog when the closing window still owns
    // active sessions; the renderer answers with `{requestId, close, reopen}`.
    // Electron-only — no shim/Android twin (design §3).
    onCloseRequest: (cb: (req: { requestId: string; sessions: number; reason?: 'update' }) => void) => {
      const wrapped = (_e: IpcRendererEvent, req: { requestId: string; sessions: number; reason?: 'update' }) => cb(req);
      ipcRenderer.on(IPC.WINDOW_CLOSE_REQUEST, wrapped);
      return () => ipcRenderer.removeListener(IPC.WINDOW_CLOSE_REQUEST, wrapped);
    },
    answerClose: (answer: { requestId: string; close: boolean; reopen?: boolean }) =>
      ipcRenderer.invoke(IPC.WINDOW_ANSWER_CLOSE, answer),
    // Whole-app quit wins over a pending prompt (design §4 step 5): pushed
    // when shutdownApp() settles a request the renderer was still waiting on,
    // so the dialog does not sit open describing a window that is already
    // closing.
    onCloseRequestCancelled: (cb: (payload: { requestId: string }) => void) => {
      const wrapped = (_e: IpcRendererEvent, payload: { requestId: string }) => cb(payload);
      ipcRenderer.on(IPC.WINDOW_CLOSE_REQUEST_CANCELLED, wrapped);
      return () => ipcRenderer.removeListener(IPC.WINDOW_CLOSE_REQUEST_CANCELLED, wrapped);
    },
  },
  // Multi-window detach: drag a session pill to a new OS window, re-dock, etc.
  // Main owns a WindowRegistry (sessionId → windowId); per-session events route
  // only to the owning window. Design record: the workspace's
  // docs/archive/plans/2026-04-12-drag-session-detach-window.md (youcoded-dev).
  detach: {
    // Subscriptions — main pushes these
    onDirectoryUpdated: (cb: (dir: any) => void) => {
      const h = (_e: IpcRendererEvent, dir: any) => cb(dir);
      ipcRenderer.on(IPC.WINDOW_DIRECTORY_UPDATED, h);
      return () => ipcRenderer.removeListener(IPC.WINDOW_DIRECTORY_UPDATED, h);
    },
    onLeaderChanged: (cb: (leaderId: number) => void) => {
      const h = (_e: IpcRendererEvent, id: number) => cb(id);
      ipcRenderer.on(IPC.WINDOW_LEADER_CHANGED, h);
      return () => ipcRenderer.removeListener(IPC.WINDOW_LEADER_CHANGED, h);
    },
    onOwnershipAcquired: (cb: (payload: any) => void) => {
      const h = (_e: IpcRendererEvent, p: any) => cb(p);
      ipcRenderer.on(IPC.SESSION_OWNERSHIP_ACQUIRED, h);
      return () => ipcRenderer.removeListener(IPC.SESSION_OWNERSHIP_ACQUIRED, h);
    },
    onOwnershipLost: (cb: (payload: any) => void) => {
      const h = (_e: IpcRendererEvent, p: any) => cb(p);
      ipcRenderer.on(IPC.SESSION_OWNERSHIP_LOST, h);
      return () => ipcRenderer.removeListener(IPC.SESSION_OWNERSHIP_LOST, h);
    },
    onCrossWindowCursor: (cb: (payload: { screenX: number; screenY: number }) => void) => {
      const h = (_e: IpcRendererEvent, p: any) => cb(p);
      ipcRenderer.on(IPC.CROSS_WINDOW_CURSOR, h);
      return () => ipcRenderer.removeListener(IPC.CROSS_WINDOW_CURSOR, h);
    },
    // Commands — renderer → main
    openDetached: (payload: { sessionId: string; draft?: { text: string; attachments: string[] } }) =>
      ipcRenderer.send(IPC.WINDOW_OPEN_DETACHED, payload),
    detachStart: (payload: { sessionId: string; screenX: number; screenY: number }) =>
      ipcRenderer.send(IPC.SESSION_DETACH_START, payload),
    // Chrome-style live tear-off. Spawns peer window mid-drag and returns its
    // webContents id so the caller can stream cursor positions to it.
    detachLive: (payload: { sessionId: string; screenX: number; screenY: number }): Promise<{ windowId: number }> =>
      ipcRenderer.invoke(IPC.SESSION_DETACH_LIVE, payload),
    dragWindowMove: (payload: { windowId: number; screenX: number; screenY: number }) =>
      ipcRenderer.send(IPC.SESSION_DRAG_WINDOW_MOVE, payload),
    dragStarted: (payload: { sessionId: string }) =>
      ipcRenderer.send(IPC.SESSION_DRAG_STARTED, payload),
    dragEnded: () => ipcRenderer.send(IPC.SESSION_DRAG_ENDED),
    dragDropped: (payload: { sessionId: string; targetWindowId: number; insertIndex: number }) =>
      ipcRenderer.send(IPC.SESSION_DRAG_DROPPED, payload),
    // Sent by the window that RECEIVED a browser-drag drop (Linux/Wayland —
    // session-drag-model.ts). It names only the session:
    // main resolves the source from the WindowRegistry, so a forged drop can
    // never move a session the sender was not entitled to move.
    dragAdopt: (payload: { sessionId: string }) =>
      ipcRenderer.send(IPC.SESSION_DRAG_ADOPT, payload),
    focusAndSwitch: (payload: { windowId: number; sessionId: string }) =>
      ipcRenderer.send(IPC.WINDOW_FOCUS_AND_SWITCH, payload),
    // Request/response — ask main which window's strip currently contains the cursor
    dropResolve: (): Promise<{ targetWindowId: number | null }> =>
      ipcRenderer.invoke(IPC.SESSION_DROP_RESOLVE),
    // Pull-style: new windows call this from their mount useEffect to avoid
    // racing the WINDOW_DIRECTORY_UPDATED push (which fires before React has
    // subscribed, so it's missed on first load).
    getDirectory: (): Promise<any> =>
      ipcRenderer.invoke(IPC.WINDOW_GET_DIRECTORY),
    // Pull the ownership handoffs main queued while this window was booting.
    // Called once from App's mount effect, right after onOwnershipAcquired is
    // subscribed — a push that lands before that subscription is DROPPED by
    // Electron, not queued, which is why the pull exists.
    claimPending: (): Promise<any[]> =>
      ipcRenderer.invoke(IPC.DETACH_CLAIM_PENDING),
    // Perf cycle 2: request/response. Returns ONE page of history (newest when beforeCursor is null, else the
    // page immediately older than the cursor) so opening a huge conversation
    // renders ~30 turns instead of thousands.
    requestTranscriptPage: (req: { sessionId: string; beforeCursor: unknown; claudeSessionId?: string; projectSlug?: string; toEnd?: boolean }) =>
      ipcRenderer.invoke(IPC.TRANSCRIPT_PAGE, req),
  },
  theme: {
    list: () => ipcRenderer.invoke(IPC.THEME_LIST),
    readFile: (slug: string) => ipcRenderer.invoke(IPC.THEME_READ_FILE, { slug }),
    writeFile: (slug: string, content: string) => ipcRenderer.invoke(IPC.THEME_WRITE_FILE, { slug, content }),
    onReload: (handler: (slug: string) => void) => {
      const wrapped = (_event: IpcRendererEvent, slug: string) => handler(slug);
      ipcRenderer.on(IPC.THEME_RELOAD, wrapped);
      return () => ipcRenderer.removeListener(IPC.THEME_RELOAD, wrapped);
    },
    marketplace: {
      list: (filters?: any): Promise<any[]> => ipcRenderer.invoke(IPC.THEME_MARKETPLACE_LIST, filters),
      detail: (slug: string): Promise<any> => ipcRenderer.invoke(IPC.THEME_MARKETPLACE_DETAIL, { slug }),
      install: (slug: string): Promise<any> => ipcRenderer.invoke(IPC.THEME_MARKETPLACE_INSTALL, { slug }),
      uninstall: (slug: string): Promise<any> => ipcRenderer.invoke(IPC.THEME_MARKETPLACE_UNINSTALL, { slug }),
      // Phase 3b: re-install a theme at the same slug, overwriting files
      update: (slug: string): Promise<any> => ipcRenderer.invoke(IPC.THEME_MARKETPLACE_UPDATE, { slug }),
      publish: (slug: string): Promise<any> => ipcRenderer.invoke(IPC.THEME_MARKETPLACE_PUBLISH, { slug }),
      generatePreview: (slug: string): Promise<string | null> => ipcRenderer.invoke(IPC.THEME_MARKETPLACE_GENERATE_PREVIEW, { slug }),
      // Publish-lifecycle: derive button state from registry + gh PRs + local content hash
      resolvePublishState: (slug: string): Promise<any> =>
        ipcRenderer.invoke(IPC.THEME_MARKETPLACE_RESOLVE_PUBLISH_STATE, { slug }),
      // Manual "pull from GitHub now" — drops the 15-min cache and returns a fresh list
      refreshRegistry: (): Promise<any[]> =>
        ipcRenderer.invoke(IPC.THEME_MARKETPLACE_REFRESH_REGISTRY),
    },
  },
  firstRun: {
    getState: (): Promise<any> => ipcRenderer.invoke(IPC.FIRST_RUN_STATE),
    retry: (): Promise<void> => ipcRenderer.invoke(IPC.FIRST_RUN_RETRY),
    // Widened from 'oauth' | 'apikey' (backend design 2026-09-05 §5): the
    // approved first-run card has a "Sign in with ChatGPT" button and an
    // OpenRouter one, and main.ts's two FIRST_RUN_START_AUTH handlers branch on
    // the mode. 'none' is in the union only because it IS FirstRunState's; main
    // ignores it.
    startAuth: (mode: FirstRunState['authMode']): Promise<void> =>
      ipcRenderer.invoke(IPC.FIRST_RUN_START_AUTH, { mode }),
    // `service` (first-run local models, F-1/F-2): which native provider the key
    // is for. Without it main keeps the old Claude Code path.
    submitApiKey: (key: string, service?: string): Promise<void> =>
      ipcRenderer.invoke(IPC.FIRST_RUN_SUBMIT_API_KEY, { key, service }),
    // The sign-in wait screen's Cancel (2026-10-03).
    cancelAuth: (): Promise<void> => ipcRenderer.invoke(IPC.FIRST_RUN_CANCEL_AUTH),
    skip: (): Promise<void> => ipcRenderer.invoke(IPC.FIRST_RUN_SKIP),
    // First-run local models (2026-09-14).
    localSetup: (): Promise<any> => ipcRenderer.invoke(IPC.FIRST_RUN_LOCAL_SETUP),
    connectLocalApp: (baseUrl: string, name: string): Promise<{ ok: boolean; message?: string }> =>
      ipcRenderer.invoke(IPC.FIRST_RUN_CONNECT_LOCAL_APP, { baseUrl, name }),
    // WHY no sessionId (2026-09-30 one-core R3-3): main's handler for both local-download channels
    // never read the one this used to send, and the band describes the computer's single setup
    // download, not a chat. Dropped end to end rather than left as an argument that means nothing.
    localDownload: (): Promise<any> => ipcRenderer.invoke(IPC.FIRST_RUN_LOCAL_DOWNLOAD),
    resumeLocalDownload: (): Promise<void> => ipcRenderer.invoke(IPC.FIRST_RUN_RESUME_LOCAL_DOWNLOAD),
    onStateChanged: (cb: (state: any) => void) => {
      const handler = (_e: IpcRendererEvent, state: any) => cb(state);
      ipcRenderer.on(IPC.FIRST_RUN_STATE, handler);
      return handler;
    },
  },
  zoom: {
    zoomIn: (): Promise<number> => ipcRenderer.invoke(IPC.ZOOM_IN),
    zoomOut: (): Promise<number> => ipcRenderer.invoke(IPC.ZOOM_OUT),
    reset: (): Promise<number> => ipcRenderer.invoke(IPC.ZOOM_RESET),
    get: (): Promise<number> => ipcRenderer.invoke(IPC.ZOOM_GET),
  },
  buddy: {
    show: (style?: 'floating' | 'tray') => ipcRenderer.invoke(IPC.BUDDY_SHOW, { style }),
    hide: () => ipcRenderer.invoke(IPC.BUDDY_HIDE),
    toggleChat: () => ipcRenderer.invoke(IPC.BUDDY_TOGGLE_CHAT),
    setSession: (sessionId: string) => ipcRenderer.invoke(IPC.BUDDY_SET_SESSION, { sessionId }),
    toggleChatSize: () => ipcRenderer.invoke(IPC.BUDDY_TOGGLE_CHAT_SIZE),
    getViewedSession: () => ipcRenderer.invoke(IPC.BUDDY_GET_VIEWED_SESSION),
    // Fire-and-forget: pointer drag fires ~60 events/sec; invoke() round-trips
    // would starve the renderer. Main clamps target to visible workArea.
    moveMascot: (target: { localDx: number; localDy: number }) => ipcRenderer.send(IPC.BUDDY_MOVE_MASCOT, target),
    onAttentionSummary: (cb: (summary: AttentionSummary) => void) => {
      const listener = (_: unknown, summary: AttentionSummary) => cb(summary);
      ipcRenderer.on(IPC.SESSION_ATTENTION_SUMMARY, listener);
      return () => ipcRenderer.removeListener(IPC.SESSION_ATTENTION_SUMMARY, listener);
    },
    // Capture-icon renderer invokes this. Main hides the three buddy windows,
    // captures the screen the mascot sits on, saves the PNG to temp, then
    // pushes the path to the chat renderer on BUDDY_ATTACH_FILE. Returns
    // the path for renderers that want to await success, but the chat side
    // picks it up via the listener below — don't thread the path through
    // window-to-window IPC by hand.
    captureDesktop: (): Promise<string | null> =>
      ipcRenderer.invoke(IPC.BUDDY_CAPTURE_DESKTOP),
    // Chat renderer subscribes to receive file paths that should be added
    // as attachments (e.g. desktop screenshots). InputBar listens on
    // window 'buddy:attach-file' CustomEvent so we re-emit from here.
    onAttachFile: (cb: (filePath: string) => void) => {
      const listener = (_: unknown, filePath: string) => cb(filePath);
      ipcRenderer.on(IPC.BUDDY_ATTACH_FILE, listener);
      return () => ipcRenderer.removeListener(IPC.BUDDY_ATTACH_FILE, listener);
    },
    // ── Buddy upgrades ──
    dragEnded: () => ipcRenderer.send(IPC.BUDDY_DRAG_ENDED),
    mascotHit: (over: boolean) => ipcRenderer.send(IPC.BUDDY_MASCOT_HIT, { over }),
    openMain: (request?: { resume: string }): Promise<void> => ipcRenderer.invoke(IPC.BUDDY_OPEN_MAIN, request),
    dismiss: (): Promise<void> => ipcRenderer.invoke(IPC.BUDDY_DISMISS),
    getStatus: (): Promise<{ dismissed: boolean; visible: boolean }> =>
      ipcRenderer.invoke(IPC.BUDDY_GET_STATUS),
    onStatusChanged: (cb: (s: { dismissed: boolean; visible: boolean }) => void) => {
      const listener = (_: unknown, s: { dismissed: boolean; visible: boolean }) => cb(s);
      ipcRenderer.on(IPC.BUDDY_STATUS_CHANGED, listener);
      return () => ipcRenderer.removeListener(IPC.BUDDY_STATUS_CHANGED, listener);
    },
    onBarState: (cb: (s: { visible: boolean; under?: boolean }) => void) => {
      const listener = (_: unknown, s: { visible: boolean; under?: boolean }) => cb(s);
      ipcRenderer.on(IPC.BUDDY_BAR_STATE, listener);
      return () => ipcRenderer.removeListener(IPC.BUDDY_BAR_STATE, listener);
    },
    onMascotState: (cb: (s: { mode: 'free' | 'docked' | 'peeking'; edge: string | null }) => void) => {
      const listener = (_: unknown, s: { mode: 'free' | 'docked' | 'peeking'; edge: string | null }) => cb(s);
      ipcRenderer.on(IPC.BUDDY_MASCOT_STATE, listener);
      return () => ipcRenderer.removeListener(IPC.BUDDY_MASCOT_STATE, listener);
    },
    onChatState: (cb: (s: { visible: boolean; mascot?: 'above' | 'below'; resize?: 'out' | 'in' }) => void) => {
      const listener = (_: unknown, s: { visible: boolean; mascot?: 'above' | 'below'; resize?: 'out' | 'in' }) => cb(s);
      ipcRenderer.on(IPC.BUDDY_CHAT_STATE, listener);
      return () => ipcRenderer.removeListener(IPC.BUDDY_CHAT_STATE, listener);
    },
    onChatSize: (cb: (size: 'small' | 'large') => void) => {
      const listener = (_: unknown, size: 'small' | 'large') => cb(size);
      ipcRenderer.on(IPC.BUDDY_CHAT_SIZE, listener);
      return () => ipcRenderer.removeListener(IPC.BUDDY_CHAT_SIZE, listener);
    },
    onFocusSession: (cb: (sessionId: string) => void) => {
      const listener = (_: unknown, sessionId: string) => cb(sessionId);
      ipcRenderer.on(IPC.SESSION_FOCUS_REQUEST, listener);
      return () => ipcRenderer.removeListener(IPC.SESSION_FOCUS_REQUEST, listener);
    },
    onSeenInBuddy: (cb: (sessionId: string) => void) => {
      const listener = (_: unknown, sessionId: string) => cb(sessionId);
      ipcRenderer.on(IPC.SESSION_SEEN_IN_BUDDY, listener);
      return () => ipcRenderer.removeListener(IPC.SESSION_SEEN_IN_BUDDY, listener);
    },
    // ── The Linux/KDE buddy helper (design §4) ──
    //
    // `needed` is the fact that decides whether ANY of this UI appears: it is
    // true only where the app genuinely cannot move its own windows. It is NOT
    // "is this Linux" — the same binary on the same KDE desktop reports
    // Wayland from every environment variable while its windows are actually
    // X11-backed and move perfectly well (probe Round 7), and a user in that
    // state must keep the buddy they already have.
    //
    // `installed` is asked freshly every time rather than cached in the
    // renderer: the user can switch the script off in KDE's own System
    // Settings mid-session, and a stale "installed" would leave the buddy
    // switched on and unable to move.
    helperStatus: (): Promise<{ needed: boolean; supported: boolean; installed: boolean; reason?: string }> =>
      ipcRenderer.invoke(IPC.BUDDY_HELPER_STATUS),
    installHelper: (): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC.BUDDY_INSTALL_HELPER),
    // The undo half (decide-uninstall#D-1). The consent card can no longer
    // promise the helper leaves when YouCoded is uninstalled — the AppImage
    // build has no uninstall step — so removal is a control the user owns.
    removeHelper: (): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC.BUDDY_REMOVE_HELPER),
  },
  // Renderer pushes per-session attention state to main whenever the chat
  // reducer's ATTENTION_STATE_CHANGED fires. Main aggregates across all windows
  // and broadcasts a global AttentionSummary to buddy subscribers.
  attention: {
    report: (payload: AttentionReport) => ipcRenderer.send(IPC.ATTENTION_REPORT, payload),
    // Pull-style snapshot of that same aggregate. The push channel
    // (buddy.onAttentionSummary, which every window may subscribe to) only
    // fires on change, so a window that opens while a peer session is already
    // mid-turn would otherwise show it gray until the turn ended. Called once
    // from the subscriber's mount effect. Lives under `attention` rather than
    // `buddy` because the main window's session switcher reads it too.
    getSummary: (): Promise<AttentionSummary> => ipcRenderer.invoke(IPC.ATTENTION_GET_SUMMARY),
  },
  // Exposes the live xterm buffer for a session. Used by useAttentionClassifier
  // (~1s cadence) so it can read terminal state on both Electron and Android
  // via the same window.claude.terminal.getScreenText API.
  // The call chain on desktop is intentionally circuitous:
  //   renderer → preload contextBridge → ipcMain.handle →
  //   event.sender.executeJavaScript → window.__terminalRegistry.getScreenText
  // This round-trip is necessary because contextBridge freezes the exposed
  // object, so the renderer cannot write back to it. The registry is wired
  // up in bootstrap/terminal-bridge.ts. Round-trip cost is not perf-sensitive
  // at ~1s cadence.
  terminal: {
    // tailRows: how many buffer rows to serialize (the classifier passes 40 —
    // audit W24); omitted = the handler's own default.
    getScreenText: (sessionId: string, tailRows?: number): Promise<string> =>
      ipcRenderer.invoke('terminal:get-screen-text', { sessionId, tailRows }),
  },
  // The Browser (2026-10-13): computer's own window only (capabilities.assistantBrowser); pictures arrive only for a
  // conversation this window asked to watch. Helpers browserInvoke/browserListen sit above exposeInMainWorld.
  browser: {
    state: (sessionId: string) => browserInvoke(IPC.BROWSER_STATE, { sessionId }),
    info: () => browserInvoke(IPC.BROWSER_INFO),
    watch: (sessionId: string) => browserInvoke(IPC.BROWSER_WATCH, { sessionId }),
    unwatch: (sessionId: string) => browserInvoke(IPC.BROWSER_UNWATCH, { sessionId }),
    ackFrame: (sessionId: string) => ipcRenderer.send(IPC.BROWSER_FRAME_ACK, { sessionId }),
    answer: (sessionId: string, promptId: string, answer: string) => browserInvoke(IPC.BROWSER_ANSWER, { sessionId, promptId, answer }),
    openWindowForHandoff: (sessionId: string) => browserInvoke(IPC.BROWSER_OPEN_WINDOW_FOR_HANDOFF, { sessionId }),
    setShowWindow: (show: boolean) => browserInvoke(IPC.BROWSER_SET_SHOW_WINDOW, { show }),
    updateSettings: (patch: Record<string, unknown>) => browserInvoke(IPC.BROWSER_UPDATE_SETTINGS, patch),
    removeSite: (host: string, form?: boolean) => browserInvoke(IPC.BROWSER_REMOVE_SITE, { host, form }),
    clearSignins: () => browserInvoke(IPC.BROWSER_CLEAR_SIGNINS),
    stop: () => browserInvoke(IPC.BROWSER_STOP),
    closeSession: (sessionId: string) => browserInvoke(IPC.BROWSER_CLOSE_SESSION, { sessionId }),
    download: () => browserInvoke(IPC.BROWSER_DOWNLOAD),
    cancelDownload: () => browserInvoke(IPC.BROWSER_CANCEL_DOWNLOAD),
    checkMyChrome: () => browserInvoke(IPC.BROWSER_CHECK_MY_CHROME),
    open: (req: Record<string, unknown>) => browserInvoke(IPC.BROWSER_OPEN, req),
    input: (sessionId: string, event: unknown) => ipcRenderer.send(IPC.BROWSER_INPUT, { sessionId, event }),
    viewSize: (sessionId: string, width: number, height: number) => ipcRenderer.send(IPC.BROWSER_VIEW_SIZE, { sessionId, width, height }),
    selection: (sessionId: string) => browserInvoke(IPC.BROWSER_SELECTION, { sessionId }),
    onState: browserListen(IPC.BROWSER_STATE_CHANGED),
    onFrame: browserListen(IPC.BROWSER_FRAME),
    onInfoChanged: browserListen(IPC.BROWSER_INFO_CHANGED),
  },
  // GPU / performance preference — read and write the preferPowerSaving flag.
  // multiGpuDetected: false in the response means the UI section stays hidden.
  performance: {
    get: (): Promise<PerformanceConfigSnapshot> =>
      ipcRenderer.invoke(IPC.PERFORMANCE_GET_CONFIG),
    set: (preferPowerSaving: boolean): Promise<{ ok: true }> =>
      ipcRenderer.invoke(IPC.PERFORMANCE_SET_CONFIG, { preferPowerSaving }),
  },
  // WHY: named 'app:restart' (not 'performance:restart') so any future
  // restart-required setting can reuse this single generic channel.
  app: {
    restart: (): Promise<void> => ipcRenderer.invoke(IPC.APP_RESTART),
  },
  // Native first-party harness: enabled by default; YOUCODED_NATIVE=0 is the kill switch.
  native: {
    supported: process.env.YOUCODED_NATIVE !== '0',
    startupAction: (sessionId: string, attemptId: string, action: 'retry' | 'continue') => ipcRenderer.invoke(IPC.NATIVE_STARTUP_ACTION, { sessionId, attemptId, action }),
    // M1: invoke — matches the handle signature, returns {status,reason}
    send: (sessionId: string, text: string, attachments?: string[], sendId?: string) => ipcRenderer.invoke(IPC.NATIVE_SEND, { sessionId, text, attachments, sendId }),
    // Task 11: cancel/edit a queued message before it sends. Request-response
    // (unlike interrupt below) — the renderer needs the true/false result to
    // decide between "removed, proceed" and a "too late" toast.
    queueRemove: (sessionId: string, queueId: string) => ipcRenderer.invoke(IPC.NATIVE_QUEUE_REMOVE, { sessionId, queueId }),
    queueSendNow: (sessionId: string, queueId: string) => ipcRenderer.invoke(IPC.NATIVE_QUEUE_SEND_NOW, { sessionId, queueId }),
    // Fire-and-forget: match ipcMain.on handler that destructures { sessionId }.
    interrupt: (sessionId: string) => ipcRenderer.send(IPC.NATIVE_INTERRUPT, { sessionId }),
    // Fire-and-forget like interrupt: the stalled card needs no answer — either
    // the step re-runs (the card clears itself) or nothing was parked (the card
    // is already gone).
    retry: (sessionId: string) => ipcRenderer.send(IPC.NATIVE_RETRY, { sessionId }),
    continueTurn: (sessionId: string) => ipcRenderer.send(IPC.NATIVE_CONTINUE_TURN, { sessionId }),
    // User-initiated /compact. Request-response, NOT fire-and-forget: the caller
    // needs the {ok, reason} result to tell the user why nothing happened when a
    // compaction is refused (turn in flight, nothing to compact, summary failed).
    compact: (sessionId: string, focus?: string) => ipcRenderer.invoke(IPC.NATIVE_COMPACT, { sessionId, focus }),
    // /clear as a context barrier — appends a marker, never erases the log.
    clear: (sessionId: string) => ipcRenderer.invoke(IPC.NATIVE_CLEAR, { sessionId }),
    invokeSkill: (sessionId: string, skill: string, args?: string) => ipcRenderer.invoke(IPC.NATIVE_INVOKE_SKILL, { sessionId, skill, args }),
    // Request-response: match the positional ipcMain.handle signatures.
    setBinding: (sessionId: string, binding: unknown) => ipcRenderer.invoke(IPC.NATIVE_SET_BINDING, { sessionId, binding }),
    // U11: the picker's fit-checked switch; `summarize` answers the popup.
    switchModel: (sessionId: string, binding: unknown, summarize?: boolean) => ipcRenderer.invoke(IPC.NATIVE_SWITCH_MODEL, { sessionId, binding, summarize }),
    setContextSize: (sessionId: string, mode: unknown, summarize?: boolean) => ipcRenderer.invoke(IPC.NATIVE_SET_CONTEXT_SIZE, { sessionId, mode, summarize }),
    setPermissionMode: (sessionId: string, mode: string) => ipcRenderer.invoke(IPC.NATIVE_SET_PERMISSION_MODE, { sessionId, mode }),
    // Read the session's current permission mode — seeds the chip on create/resume.
    getPermissionMode: (sessionId: string) => ipcRenderer.invoke(IPC.NATIVE_GET_PERMISSION_MODE, { sessionId }),
    getContextPreferences: () => ipcRenderer.invoke(IPC.NATIVE_GET_CONTEXT_PREFERENCES),
    setContextPreferences: (patch: unknown) => ipcRenderer.invoke(IPC.NATIVE_SET_CONTEXT_PREFERENCES, { patch }),
    getStepGuard: () => ipcRenderer.invoke(IPC.NATIVE_GET_STEP_GUARD),
    setStepGuard: (value: number | null) => ipcRenderer.invoke(IPC.NATIVE_SET_STEP_GUARD, { value }),
    sessionsList: () => ipcRenderer.invoke(IPC.NATIVE_SESSIONS_LIST),
    // G-1: the Bash card's Stop button. Request-response — the card needs
    // {ok, reason} to stop showing "Stopping…" when nothing was stopped.
    killShell: (sessionId: string, shellId: string) => ipcRenderer.invoke(IPC.NATIVE_KILL_SHELL, { sessionId, shellId }),
    // admin-password design §2.5: the card's Confirm button. Request-response —
    // the card needs the boolean to show itself as ended on a false (expired ask).
    // Never logged/echoed on this side either; main converts to a Buffer at once.
    submitAdminPassword: (requestId: string, password: string) =>
      ipcRenderer.invoke(IPC.NATIVE_SUBMIT_ADMIN_PASSWORD, { requestId, password }),
    // One file's text for the "What the assistant was given" panel, read when the
    // user opens that row. Runs the session's OWN fitter and budget in main, so
    // what the panel shows is what the model would receive.
    sessionContextText: (sessionId: string, kind: 'project' | 'user' | 'skill', id?: string) =>
      ipcRenderer.invoke(IPC.NATIVE_SESSION_CONTEXT_TEXT, { sessionId, kind, id }),
    // Pushed once per session from nativeHost's 'session-context' listener in
    // ipc-handlers.ts. Returns the unsubscribe fn, same as shellEvent above.
    onSessionContext: (cb: (e: { sessionId: string; context: unknown }) => void) => {
      const handler = (_e: IpcRendererEvent, event: { sessionId: string; context: unknown }) => cb(event);
      ipcRenderer.on(IPC.NATIVE_SESSION_CONTEXT, handler);
      return () => ipcRenderer.removeListener(IPC.NATIVE_SESSION_CONTEXT, handler);
    },
    // Per-session bound-model residency push (unloaded/loading/loaded/sleeping)
    // → ChatView's model-unloaded banner + loading indicator (2026-07-14).
    onModelState: (cb: (s: unknown) => void) => {
      const listener = (_e: unknown, s: unknown) => cb(s);
      ipcRenderer.on(IPC.NATIVE_MODEL_STATE, listener);
      return () => ipcRenderer.removeListener(IPC.NATIVE_MODEL_STATE, listener);
    },
    // Push: a session's permission mode was seeded or changed (any window,
    // any phone). The chip always takes this value — see the App.tsx listener.
    onPermissionMode: (cb: (e: { sessionId: string; mode: string }) => void) => {
      const listener = (_e: unknown, e: { sessionId: string; mode: string }) => cb(e);
      ipcRenderer.on(IPC.NATIVE_PERMISSION_MODE, listener);
      return () => ipcRenderer.removeListener(IPC.NATIVE_PERMISSION_MODE, listener);
    },
  },
  // Provider registry — CRUD + connection test + model catalog for native
  // runtime model providers. All request-response; positional args match the
  // ipcMain.handle signatures in ipc-handlers.ts.
  providers: {
    list: () => ipcRenderer.invoke(IPC.PROVIDER_LIST),
    upsert: (config: unknown) => ipcRenderer.invoke(IPC.PROVIDER_UPSERT, config),
    remove: (id: string) => ipcRenderer.invoke(IPC.PROVIDER_REMOVE, { id }),
    // `key`: an optional CANDIDATE key checked instead of the saved one, so the
    // Connect dialog can refuse a bad key before it replaces a working one.
    test: (id: string, key?: string) => ipcRenderer.invoke(IPC.PROVIDER_TEST, { id, key }),
    setKey: (id: string, key: string) => ipcRenderer.invoke(IPC.PROVIDER_SET_KEY, { id, key }),
    catalog: () => ipcRenderer.invoke(IPC.PROVIDER_CATALOG),
    services: () => ipcRenderer.invoke(IPC.PROVIDER_SERVICES),
    refreshCatalog: () => ipcRenderer.invoke(IPC.PROVIDER_REFRESH_CATALOG),
  },
  // Sign in with ChatGPT (backend design 2026-09-05 §5, §6). The account state
  // machine the Settings card and the first-run wizard read, and its three verbs.
  // `supported` mirrors native.supported above: YOUCODED_CHATGPT=0 is the kill
  // switch, and the renderer gates the card on `=== true` (workbench and
  // remote-shim set it explicitly for that reason — review R1-9).
  //
  // WHY the invokes go through unwrapInvokeError: signIn() THROWS the two
  // sentences the card must show verbatim ("Port 1455 is already in use…", the
  // keychain one). Electron's ipcRenderer.invoke rewraps a handler's throw as
  // "Error invoking remote method 'chatgpt:sign-in': Error: <sentence>", and
  // the card prints e.message as-is — so without this the user would read the
  // transport's prefix in front of the sentence. No other namespace in this
  // file needed it: the provider handlers' throws reach a section that shows
  // them the same prefixed way (ProvidersSection.tsx, a pre-existing wart).
  chatgpt: {
    supported: process.env.YOUCODED_CHATGPT !== '0',
    status: (): Promise<ChatGptAccountStatus> => unwrapInvokeError(ipcRenderer.invoke(IPC.CHATGPT_STATUS)),
    signIn: (): Promise<boolean> => unwrapInvokeError(ipcRenderer.invoke(IPC.CHATGPT_SIGN_IN)),
    cancelSignIn: (): Promise<boolean> => unwrapInvokeError(ipcRenderer.invoke(IPC.CHATGPT_CANCEL_SIGN_IN)),
    signOut: (): Promise<boolean> => unwrapInvokeError(ipcRenderer.invoke(IPC.CHATGPT_SIGN_OUT)),
  },
  // Sign in with OpenRouter (connection-trust §3.5). Same shape and the same
  // unwrapInvokeError reason as `chatgpt` above: signIn() can THROW a sentence
  // the card shows as-is. `supported` follows the native runtime, which owns
  // the OpenRouter provider; the key never crosses to the renderer.
  openrouter: {
    supported: process.env.YOUCODED_NATIVE !== '0',
    status: () => unwrapInvokeError(ipcRenderer.invoke(IPC.OPENROUTER_SIGN_IN_STATUS)),
    signIn: (): Promise<boolean> => unwrapInvokeError(ipcRenderer.invoke(IPC.OPENROUTER_SIGN_IN)),
    cancelSignIn: (): Promise<boolean> => unwrapInvokeError(ipcRenderer.invoke(IPC.OPENROUTER_CANCEL_SIGN_IN)),
  },
  // Claude Code's own sign-in, read live from `claude auth status` (2026-09-09).
  // No sign-out verb on purpose: Claude Code owns its login and the app cannot clear it. Sign-in
  // exists since card #236: signIn/cancelSignIn rerun the first-launch `claude auth login`.
  // `refresh: true` drops main's 60s cache first; the Cloud providers page
  // passes it so opening Settings always shows today's answer.
  claudeCode: {
    status: (opts?: { refresh?: boolean }): Promise<ClaudeAccountStatus> =>
      ipcRenderer.invoke(IPC.CLAUDE_CODE_STATUS, opts),
    // First-run local models (F-5): the Settings card's Install Claude Code.
    install: (): Promise<{ success: boolean; error?: string }> => ipcRenderer.invoke(IPC.CLAUDE_CODE_INSTALL),
    // Card #236: sign in again. signIn() can THROW a sentence written for the screen, so it
    // goes through unwrapInvokeError like the other providers' sign-ins.
    signIn: (): Promise<boolean> => unwrapInvokeError(ipcRenderer.invoke(IPC.CLAUDE_CODE_SIGN_IN)),
    cancelSignIn: (): Promise<boolean> => unwrapInvokeError(ipcRenderer.invoke(IPC.CLAUDE_CODE_CANCEL_SIGN_IN)),
  },
  // Card #236: the app's own connection check (never rejects; offline = both probes failed).
  network: {
    check: (): Promise<{ online: boolean }> => ipcRenderer.invoke(IPC.NETWORK_CHECK),
  },
  // The Mesh's Devices screens (main/ipc/mesh.ts). Every call answers "off" while the Mesh switch is off.
  mesh: {
    state: () => ipcRenderer.invoke(IPC.MESH_STATE),
    addOpen: () => ipcRenderer.invoke(IPC.MESH_ADD_OPEN),
    addClose: () => ipcRenderer.invoke(IPC.MESH_ADD_CLOSE),
    addDecide: (approve: boolean, question?: { id: string; number: string }) => ipcRenderer.invoke(IPC.MESH_ADD_DECIDE, { approve, id: question?.id, number: question?.number }),
    join: (code: string) => ipcRenderer.invoke(IPC.MESH_JOIN, { code }),
    joinDecide: (approve: boolean, number?: string) => ipcRenderer.invoke(IPC.MESH_JOIN_DECIDE, { approve, number }),
    joinCancel: () => ipcRenderer.invoke(IPC.MESH_JOIN_CANCEL),
    removePreview: (device: string) => ipcRenderer.invoke(IPC.MESH_REMOVE_PREVIEW, { device }),
    remove: (devices: string[]) => ipcRenderer.invoke(IPC.MESH_REMOVE, { devices }),
    staleAnswer: (device: string, remove: boolean) => ipcRenderer.invoke(IPC.MESH_STALE_ANSWER, { device, remove }),
    notices: () => ipcRenderer.invoke(IPC.MESH_NOTICES),
    ackNotices: (keys: string[]) => ipcRenderer.invoke(IPC.MESH_NOTICES_ACK, { keys }),
    // The Resume list's chats from every paired device (see MeshChatFact). A window the Mesh is off for gets [] / a named "off".
    chats: () => ipcRenderer.invoke(IPC.MESH_CHATS),
    openChat: (chatId: string) => ipcRenderer.invoke(IPC.MESH_OPEN_CHAT, { chatId }),
    continueHere: (req: { chatId?: string; version?: string; talkOnly?: boolean; restricted?: boolean; startedSession?: string }) => ipcRenderer.invoke(IPC.MESH_CONTINUE_HERE, req),
    moveFacts: (req: { chatId?: string; version?: string; sessionId?: string; to: string }) => ipcRenderer.invoke(IPC.MESH_MOVE_FACTS, req),
    moveChat: (req: { chatId?: string; version?: string; sessionId?: string; to: string }) => ipcRenderer.invoke(IPC.MESH_MOVE_CHAT, req),
    uploadAttachment: (request: unknown) => ipcRenderer.invoke(IPC.MESH_UPLOAD_ATTACHMENT, request),
    watchCall: (sessionId: string, name: string, payload?: unknown) => ipcRenderer.invoke(IPC.MESH_WATCH_CALL, { sessionId, name, payload }),
    fetchProjectFacts: (req: { chatId?: string; version?: string }) => ipcRenderer.invoke(IPC.MESH_FETCH_PROJECT_FACTS, req),
    fetchProjectActive: () => ipcRenderer.invoke(IPC.MESH_FETCH_PROJECT_ACTIVE, {}),
    fetchProject: (req: { chatId: string }) => ipcRenderer.invoke(IPC.MESH_FETCH_PROJECT, req),
    cancelFetchProject: (req: { job: string }) => ipcRenderer.invoke(IPC.MESH_FETCH_PROJECT_CANCEL, req),
    noteSwitched: () => ipcRenderer.invoke(IPC.MESH_NOTE_SWITCHED, {}),
    syncProblems: () => ipcRenderer.invoke(IPC.MESH_SYNC_PROBLEMS, {}),
    resetupProject: (req: { project: string }) => ipcRenderer.invoke(IPC.MESH_RESETUP_PROJECT, req),
    restoreFromGithub: () => ipcRenderer.invoke(IPC.MESH_RESTORE_FROM_GITHUB, {}),
    restoreFromBackup: (req: { provider: 'github' | 'drive' | 'icloud' }) => ipcRenderer.invoke(IPC.MESH_RESTORE_FROM_BACKUP, req),
    backupNow: () => ipcRenderer.invoke(IPC.MESH_BACKUP_NOW, {}),
    trashList: () => ipcRenderer.invoke(IPC.MESH_TRASH_LIST, {}),
    trashRestore: (ids: string[]) => ipcRenderer.invoke(IPC.MESH_TRASH_RESTORE, { ids }),
    trashRestoreAll: () => ipcRenderer.invoke(IPC.MESH_TRASH_RESTORE_ALL, {}),
    batteryExemptionStatus: () => ipcRenderer.invoke(IPC.MESH_BATTERY_EXEMPTION_STATUS, {}),
    batteryExemptionRequest: () => ipcRenderer.invoke(IPC.MESH_BATTERY_EXEMPTION_REQUEST, {}),
    batteryAskShown: () => ipcRenderer.invoke(IPC.MESH_BATTERY_ASK_SHOWN, {}),
    setBatteryAskShown: (shown: boolean) => ipcRenderer.invoke(IPC.MESH_BATTERY_ASK_SHOWN_SET, { shown }),
    directGet: () => ipcRenderer.invoke(IPC.MESH_DIRECT_GET, {}),
    directSet: (enabled: boolean) => ipcRenderer.invoke(IPC.MESH_DIRECT_SET, { enabled }),
    renameDevice: (name: string) => ipcRenderer.invoke(IPC.MESH_RENAME_DEVICE, { name }),
    makeSuperHost: () => ipcRenderer.invoke(IPC.MESH_MAKE_SUPER_HOST),
    removeSuperHost: () => ipcRenderer.invoke(IPC.MESH_REMOVE_SUPER_HOST),
    directAskShown: () => ipcRenderer.invoke(IPC.MESH_DIRECT_ASK_SHOWN, {}),
    setDirectAskShown: (shown: boolean) => ipcRenderer.invoke(IPC.MESH_DIRECT_ASK_SHOWN_SET, { shown }),
    // WHY a push that only says "ask": the list itself is read with syncProblems()
    onSyncProblemsChanged: (cb: () => void) => {
      const listener = () => cb();
      ipcRenderer.on(IPC.MESH_SYNC_PROBLEMS_CHANGED, listener);
      return () => ipcRenderer.removeListener(IPC.MESH_SYNC_PROBLEMS_CHANGED, listener);
    },
    onFetchProjectEvent: (cb: (e: unknown) => void) => {
      const listener = (_e: unknown, payload: unknown) => cb(payload);
      ipcRenderer.on(IPC.MESH_FETCH_PROJECT_EVENT, listener);
      return () => ipcRenderer.removeListener(IPC.MESH_FETCH_PROJECT_EVENT, listener);
    },
    // WHY a push that only says "ask": the notice itself is read with notices() (and acknowledged only once shown), so a push that arrives with no window listening loses nothing.
    onNoticesChanged: (cb: () => void) => {
      const listener = () => cb();
      ipcRenderer.on(IPC.MESH_NOTICES_CHANGED, listener);
      return () => ipcRenderer.removeListener(IPC.MESH_NOTICES_CHANGED, listener);
    },
  },
  // WebSearch providers: keyed Tavily/Exa upgrades. list = the
  // fixed backend rows (hasKey flags); set/remove-key manage the encrypted key;
  // test = never-throws connectivity check. Positional args match ipc-handlers.
  search: {
    list: () => ipcRenderer.invoke('search:list'),
    setKey: (backend: string, key: string) => ipcRenderer.invoke('search:set-key', { backend, key }),
    removeKey: (backend: string) => ipcRenderer.invoke('search:remove-key', { backend }),
    test: (backend: string, key: string) => ipcRenderer.invoke('search:test', { backend, key }),
  },
  // Remembered "Always allow" rules (Settings → Permissions, M5 2a). Keyed by
  // PROJECT SLUG, not cwd — the cwd is not recoverable from the lossy slug, so
  // the renderer sends back the slug it was handed. remove/removeProject resolve
  // false when nothing matched, i.e. the on-screen list had gone stale.
  // Positional args match ipc-handlers, same as search:* above.
  // First bytes of a file the user attached, for the composer's preview cards.
  // Positional args like every other namespace here; main clamps maxBytes to
  // READ_HEAD_MAX_BYTES (shared/read-head.ts) and refuses sensitive paths.
  fs: {
    readHead: (filePath: string, maxBytes?: number) => ipcRenderer.invoke('fs:read-head', { filePath, maxBytes }),
  },
  // Games arcade scores. Positional args like every other namespace
  // here. Scores cross as raw NUMBERS — how a game WORDS its score ("31 pipes")
  // comes from game-registry.ts in the renderer, so adding a game never touches
  // this file, main, or the Worker.
  arcade: {
    status: () => ipcRenderer.invoke('arcade:status'),
    leaderboard: (game: string) => ipcRenderer.invoke('arcade:leaderboard', { game }),
    submitScore: (game: string, score: number) => ipcRenderer.invoke('arcade:submit-score', { game, score }),
    // Head-to-head records. `game` is optional — omitted means every game.
    records: (game?: string) => ipcRenderer.invoke('arcade:records', { game }),
    // A one-time pass to join a two-player room (2026-11-09 final review F-3).
    roomTicket: (game: string, room: string) => ipcRenderer.invoke('arcade:room-ticket', { game, room }),
  },
  permissions: {
    list: () => ipcRenderer.invoke('permissions:list'),
    remove: (slug: string, rule: unknown) => ipcRenderer.invoke('permissions:remove', { slug, rule }),
    removeProject: (slug: string) => ipcRenderer.invoke('permissions:remove-project', { slug }),
  },
  // Specialists 1c — roster + tier reads/writes + card actions.
  // Positional args, matching every other request-response namespace above
  // (permissions, search, providers) — the remote-shim equivalent below takes
  // an object payload instead, same split as those.
  specialists: {
    list: (opts?: { cwd?: string; ensurePersonalFolder?: boolean }) => ipcRenderer.invoke('specialists:list', opts),
    getDelegatedModels: () => ipcRenderer.invoke('specialists:delegated-get'),
    setDelegatedModel: (tier: 'budget' | 'frontier', binding: { providerId: string; modelId: string } | null) =>
      ipcRenderer.invoke('specialists:delegated-set', { tier, binding }),
    steer: (sessionId: string, childId: string, text: string) => ipcRenderer.invoke('specialists:steer', { sessionId, childId, text }),
    interrupt: (sessionId: string, childId: string) => ipcRenderer.invoke('specialists:interrupt', { sessionId, childId }),
  },
  // Local llama.cpp engine (Plan B). Progress/status pushes return an
  // unsubscribe, matching every other on* subscription in this file.
  engine: {
    status: (): Promise<unknown> => ipcRenderer.invoke(IPC.ENGINE_STATUS),
    install: (): Promise<unknown> => ipcRenderer.invoke(IPC.ENGINE_INSTALL),
    restart: (): Promise<unknown> => ipcRenderer.invoke(IPC.ENGINE_RESTART),
    // Plan C context-length knob. Now a thin alias for setConfig({contextSize}).
    setContext: (contextSize: number): Promise<unknown> => ipcRenderer.invoke(IPC.ENGINE_SET_CONTEXT, { contextSize }),
    // Every engine-wide setting in one write. The value saves at once; it
    // reaches the engine after the reply that is streaming right now.
    setConfig: (patch: { contextSize?: number; speed?: { speculative?: boolean; compressCache?: boolean } }): Promise<unknown> =>
      ipcRenderer.invoke(IPC.ENGINE_SET_CONFIG, patch),
    // Opens a plain-shell session in the folder this window is working in and
    // types `command` onto its prompt. It is NOT run — the user presses Enter.
    // The returned id is the session the caller then selects.
    runInTerminal: (command: string): Promise<{ sessionId: string }> =>
      ipcRenderer.invoke(IPC.ENGINE_RUN_IN_TERMINAL, { command }),
    // What a faster engine build needs on this machine before it can be
    // installed (Linux ROCm). The card's "Check again" re-invokes this.
    prereqs: (backend: string): Promise<unknown> => ipcRenderer.invoke(IPC.ENGINE_PREREQS, { backend }),
    onInstallProgress: (cb: (p: unknown) => void) => {
      const listener = (_e: unknown, p: unknown) => cb(p);
      ipcRenderer.on(IPC.ENGINE_INSTALL_PROGRESS, listener);
      return () => ipcRenderer.removeListener(IPC.ENGINE_INSTALL_PROGRESS, listener);
    },
    onStatusChanged: (cb: (s: unknown) => void) => {
      const listener = (_e: unknown, s: unknown) => cb(s);
      ipcRenderer.on(IPC.ENGINE_STATUS_CHANGED, listener);
      return () => ipcRenderer.removeListener(IPC.ENGINE_STATUS_CHANGED, listener);
    },
    // Live per-model residency (state: unloaded|loading|loaded|sleeping).
    models: (): Promise<unknown> => ipcRenderer.invoke(IPC.ENGINE_MODELS),
    onModelsChanged: (cb: (models: unknown) => void) => {
      const listener = (_e: unknown, models: unknown) => cb(models);
      ipcRenderer.on(IPC.ENGINE_MODELS_CHANGED, listener);
      return () => ipcRenderer.removeListener(IPC.ENGINE_MODELS_CHANGED, listener);
    },
  },
  // Model manager (Plan C) — curated catalog, HF search, downloads, endpoint
  // detectors, engine backend switch. Download progress pushes return an
  // unsubscribe, matching engine.onInstallProgress above.
  models: {
    curated: () => ipcRenderer.invoke(IPC.MODELS_CURATED),
    search: (query: string) => ipcRenderer.invoke(IPC.MODELS_SEARCH, { query }),
    quants: (repo: string) => ipcRenderer.invoke(IPC.MODELS_QUANTS, { repo }),
    download: (repo: string, quant: unknown) => ipcRenderer.invoke(IPC.MODELS_DOWNLOAD, { repo, quant }),
    downloadCancel: (downloadId: string) => ipcRenderer.invoke(IPC.MODELS_DOWNLOAD_CANCEL, { downloadId }),
    delete: (id: string, shownFiles?: string[]) => ipcRenderer.invoke(IPC.MODELS_DELETE, { id, shownFiles }),
    installed: () => ipcRenderer.invoke(IPC.MODELS_INSTALLED),
    // Resume an interrupted download from the manifest beside its .partial
    // (2026-08-26) — no Hugging Face round trip, so it works when the network
    // is the reason the download stopped.
    resume: (modelId: string) => ipcRenderer.invoke(IPC.MODELS_RESUME, { modelId }),
    // One model's stored settings (2026-09-05). The answer is the STORED shape,
    // which carries two things the user never sets: whether the last save is
    // still waiting on the reply that is streaming, and why the model last
    // failed to load.
    settings: (modelId: string) => ipcRenderer.invoke(IPC.MODELS_SETTINGS, { modelId }),
    // Save one model's settings. The patch holds the four fields the dialog
    // owns, plus `dismissMemoryWarning: true|false` — a signal, not a value:
    // main works out the context length to remember it against, because only
    // main knows how this model's setting and the engine-wide default combine.
    setSettings: (modelId: string, patch: unknown) => ipcRenderer.invoke(IPC.MODELS_SET_SETTINGS, { modelId, patch }),
    // Give a downloaded model its eye: fetch the vision file and move the model
    // into a folder of its own. Progress rides the ordinary download stream.
    addVision: (modelId: string) => ipcRenderer.invoke(IPC.MODELS_ADD_VISION, { modelId }),
    // Card #333: model folders outside the app's own.
    folders: (probe?: boolean) => ipcRenderer.invoke(IPC.MODELS_FOLDERS, { probe }),
    addFolder: (path: string) => ipcRenderer.invoke(IPC.MODELS_ADD_FOLDER, { path }),
    removeFolder: (path: string) => ipcRenderer.invoke(IPC.MODELS_REMOVE_FOLDER, { path }),
    setDownloadFolder: (path: string | null) => ipcRenderer.invoke(IPC.MODELS_SET_DOWNLOAD_FOLDER, { path }),
    detectEndpoints: () => ipcRenderer.invoke(IPC.ENDPOINTS_DETECT),
    setBackend: (backend: string) => ipcRenderer.invoke(IPC.ENGINE_SET_BACKEND, { backend }),
    // Create-time / swap memory guard + [Reload Model] (2026-07-14).
    memoryCheck: (modelId: string) => ipcRenderer.invoke(IPC.MODELS_MEMORY_CHECK, { modelId }),
    load: (modelId: string, sessionId?: string) => ipcRenderer.invoke(IPC.MODELS_LOAD, { modelId, sessionId }),
    onDownloadProgress: (cb: (p: unknown) => void) => {
      const listener = (_e: unknown, p: unknown) => cb(p);
      ipcRenderer.on(IPC.MODELS_DOWNLOAD_PROGRESS, listener);
      return () => ipcRenderer.removeListener(IPC.MODELS_DOWNLOAD_PROGRESS, listener);
    },
  },
  // System namespace — platform integrations like hardware back button.
  // Desktop no-op stub: notifyStackState / onBack are only meaningful on
  // Android, where MainActivity uses them to enable/disable
  // OnBackPressedCallback and broadcast back-press events. Exposed here for
  // shape parity with remote-shim.ts (PITFALLS.md → Cross-Platform parity).
  // Voice typing. `sendAudio` and `micAccess` are DESKTOP ONLY on purpose: on a
  // phone the operating system's own recogniser owns the microphone, and the
  // Activity's permission launcher owns the permission question — so the shared
  // renderer tests `typeof bridge.sendAudio === 'function'` instead of assuming.
  // WHY: vocabulary editing has no microphone side effects and stays local.
  voiceVocabulary: {
    get: (): Promise<string[]> => ipcRenderer.invoke(IPC.VOICE_VOCABULARY_GET),
    save: (phrases: string[]): Promise<void> => ipcRenderer.invoke(IPC.VOICE_VOCABULARY_SAVE, { phrases }),
  },
  voice: {
    status: (): Promise<unknown> => ipcRenderer.invoke(IPC.VOICE_STATUS),
    download: (): Promise<void> => ipcRenderer.invoke(IPC.VOICE_DOWNLOAD),
    start: (): Promise<void> => ipcRenderer.invoke(IPC.VOICE_START),
    stop: (): Promise<void> => ipcRenderer.invoke(IPC.VOICE_STOP),
    cancel: (): Promise<void> => ipcRenderer.invoke(IPC.VOICE_CANCEL),
    micAccess: (): Promise<unknown> => ipcRenderer.invoke(IPC.VOICE_MIC_ACCESS),
    // One 100 ms slice of microphone audio plus the loudness the audio worklet
    // already measured for it. The loudness travels with the audio because the
    // main process owns the two-second silence stop and must not re-measure
    // what the worklet already knows.
    sendAudio: (chunk: ArrayBuffer, rms: number) => ipcRenderer.send(IPC.VOICE_AUDIO, { chunk, rms }),
    onEvent: (cb: (e: unknown) => void) => {
      const listener = (_e: unknown, payload: unknown) => cb(payload);
      ipcRenderer.on(IPC.VOICE_EVENT, listener);
      return () => ipcRenderer.removeListener(IPC.VOICE_EVENT, listener);
    },
  },
  system: {
    notifyStackState: (_empty: boolean) => {
      // No-op on desktop. Electron has no hardware back button.
    },
    onBack: (_cb: () => void) => {
      // No-op on desktop. Returns an empty unsubscribe function so callers
      // can call it unconditionally without platform branching.
      return () => {};
    },
  },
  artifacts: {
    listSession: (sessionId: string, projectRoot: string) =>
      ipcRenderer.invoke('artifacts:list-session', { sessionId, projectRoot }),
    listProject: (projectId: string, opts?: { withCount?: boolean }) =>
      ipcRenderer.invoke('artifacts:list-project', { projectId, opts }),
    listAllFiles: (projectId: string, opts?: { force?: boolean }) =>
      ipcRenderer.invoke('artifacts:list-all-files', { projectId, opts }),
    // One folder of Project Files, a page at a time, from disk (folder-listing.ts).
    // relDir is project-relative ('' = the project folder). Answers
    // { ok:true, files, folders, total, offset, hasMore } or { ok:false, error }.
    listFolder: (projectId: string, relDir: string, opts?: { sort?: 'name' | 'recent'; offset?: number; limit?: number; snapshot?: string; namesOnly?: boolean }) =>
      ipcRenderer.invoke('artifacts:list-folder', { projectId, relDir, opts }),
    // Resolve ONE file path tapped in chat to the record the drawer opens — a
    // tracked record, or the on-disk file inside the folder. Replaces
    // downloading the whole project list to find one file (read-service.ts
    // resolveArtifactPath). Answers { ok:true, artifact } or { ok:false, error }; `sessionId` also searches beside that chat's files (card #40).
    resolvePath: (projectRoot: string, filePath: string, sessionId?: string) =>
      ipcRenderer.invoke('artifacts:resolve-path', { projectRoot, path: filePath, sessionId }),
    listProjectsIndex: (opts?: { withCounts?: boolean }) =>
      ipcRenderer.invoke('artifacts:list-projects-index', opts),
    // opts: { full? } — full opts into reading up to FULL_READ_MAX_BYTES for a
    // file the pane is currently showing as a prefix.
    get: (projectRoot: string, artifactId: string, opts?: { full?: boolean }) =>
      ipcRenderer.invoke('artifacts:get', { projectRoot, artifactId, full: opts?.full }),
    // Read a file as base64 — binary viewers (xlsx/docx/pdf/image) decode this
    // to bytes (renderer can't fetch a file:// URL from the http/app origin).
    readBinary: (absolutePath: string) =>
      ipcRenderer.invoke('artifacts:read-binary', { absolutePath }),
    // Save a copy to THIS device — a remote-access channel (batch 3). The
    // desktop answers { ok:false, code:'not-remote' }: a file on this computer
    // is opened or revealed, never downloaded to itself. Declared so the shared
    // renderer has one shape on both transports.
    download: (absolutePath: string, opts?: { projectRoot?: string; artifactId?: string }) =>
      ipcRenderer.invoke('artifacts:download', { absolutePath, ...opts }),
    // opts: { baseMtimeMs?, confirmed? } — concurrency token + confirm-tier ack
    save: (projectRoot: string, projectId: string, projectName: string,
           artifactId: string, content: string, sessionId: string,
           opts?: { baseMtimeMs?: number; confirmed?: boolean }) =>
      ipcRenderer.invoke('artifacts:save', { projectRoot, projectId, projectName, artifactId, content, sessionId, ...opts }),
    // Fix: data-flow gap — renderer Tracker calls this on Write/Edit/MultiEdit
    // transcript events so the central index is populated automatically.
    appendVersion: (projectRoot: string, sessionId: string, args: any) =>
      ipcRenderer.invoke('artifacts:append-version', { projectRoot, sessionId, args }),
    // Copy or move a picked file INTO the project folder — see
    // artifacts/import-file.ts for the traversal/collision/protected-path policy.
    importFile: (projectRoot: string, sourcePath: string, destDir: string,
                 opts: {
                   mode: 'move' | 'copy';
                   onCollision: 'replace' | 'keep-both' | 'skip';
                   // The colliding basenames the dialog NAMED to the user —
                   // 'replace' is limited to these, so an undisclosed collision
                   // can never be overwritten. See artifacts/import-file.ts.
                   disclosedCollisions?: string[];
                 }) =>
      ipcRenderer.invoke('artifacts:import-file', { projectRoot, sourcePath, destDir, opts }),
    includeExternal: (projectRoot: string, absolutePath: string) =>
      ipcRenderer.invoke('artifacts:include-external', { projectRoot, absolutePath }),
    exclude: (projectRoot: string, canonicalPath: string) =>
      ipcRenderer.invoke('artifacts:exclude', { projectRoot, canonicalPath }),
    // Task 7.3: remove a project from the central index (files untouched)
    deleteProject: (projectId: string, deleteSidecar: boolean) =>
      ipcRenderer.invoke('artifacts:delete-project', { projectId, deleteSidecar }),
    // Returns the subset of artifactIds whose underlying file is missing from
    // disk. Used to fold "file not on disk" into the deleted UI state.
    checkExistence: (projectRoot: string, artifactIds: string[]) =>
      ipcRenderer.invoke('artifacts:check-existence', { projectRoot, artifactIds }),
    // Rename an artifact's file on disk; newName is the basename without extension.
    rename: (projectRoot: string, artifactId: string, newName: string) =>
      ipcRenderer.invoke('artifacts:rename', { projectRoot, artifactId, newName }),
    // Remove a tracking RECORD from the sidecar (never the file on disk).
    removeRecord: (projectRoot: string, artifactId: string) =>
      ipcRenderer.invoke('artifacts:remove-record', { projectRoot, artifactId }),
    // Subscribe/unsubscribe this renderer to external file-change events for a
    // project root — events arrive via onChanged with by:'external'.
    watchProject: (projectRoot: string) =>
      ipcRenderer.invoke('artifacts:watch-project', { projectRoot }),
    unwatchProject: (projectRoot: string) =>
      ipcRenderer.invoke('artifacts:unwatch-project', { projectRoot }),
    // Project-wide content search (ripgrep in main; desktop-only).
    searchContent: (projectRoot: string, query: string) =>
      ipcRenderer.invoke('artifacts:search-content', { projectRoot, query }),
    onChanged: (cb: (event: any) => void) => {
      const handler = (_e: any, payload: any) => cb(payload);
      ipcRenderer.on('artifacts:changed', handler);
      return () => ipcRenderer.removeListener('artifacts:changed', handler);
    },
  },
  // YouCoded Pages: library, pins, document + data, change push. Shape: shared/pages-types.ts PagesBridge.
  pages: {
    list: () => ipcRenderer.invoke(IPC.PAGES_LIST),
    get: (id: string) => ipcRenderer.invoke(IPC.PAGES_GET, { id }),
    setPinned: (id: string, pinned: boolean) => ipcRenderer.invoke(IPC.PAGES_SET_PINNED, { id, pinned }),
    setData: (id: string, data: unknown) => ipcRenderer.invoke(IPC.PAGES_SET_DATA, { id, data }),
    onChanged: (cb: (pages: any[]) => void) => {
      const handler = (_e: any, pages: any[]) => cb(pages);
      ipcRenderer.on(IPC.PAGES_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC.PAGES_CHANGED, handler);
    },
    // Phase 2. `keys` carries a pasted key per key-connection id, or 'saved' to
    // reuse the one already kept; main is the side that decides, so a pasted
    // key from a phone is refused there rather than here.
    approve: (id: string, keys: Record<string, string>, addresses?: Record<string, string>) => ipcRenderer.invoke(IPC.PAGES_APPROVE, { id, keys, addresses }),
    removeConnection: (id: string, connectionId: string) => ipcRenderer.invoke(IPC.PAGES_REMOVE_CONNECTION, { id, connectionId }),
    refresh: (id: string) => ipcRenderer.invoke(IPC.PAGES_REFRESH, { id }),
    savedKeys: () => ipcRenderer.invoke(IPC.PAGES_SAVED_KEYS),
    // Both parts: a key is identified by service AND address.
    deleteSavedKey: (service: string, address: string) => ipcRenderer.invoke(IPC.PAGES_DELETE_SAVED_KEY, { service, address }),
    fetch: (id: string, req: unknown) => ipcRenderer.invoke(IPC.PAGES_FETCH, { id, request: req }), plaid: (id: string, req: unknown) => ipcRenderer.invoke(IPC.PAGES_PLAID, { id, request: req }),
    // Programs a page runs from its own folder (spec 2026-10-16). Main checks the page's approved `program` line AND the file's hash.
    runProgram: (id: string, file: string, input: string) => ipcRenderer.invoke(IPC.PAGES_RUN_PROGRAM, { id, file, input }),
    stopPrograms: (id: string) => ipcRenderer.invoke(IPC.PAGES_STOP_PROGRAMS, { id }),
    // Live sockets + camera video a page holds through main: ONE object each, main knows the calling window itself.
    socketOpen: (req: unknown) => ipcRenderer.invoke(IPC.PAGES_SOCKET_OPEN, req), socketSend: (req: unknown) => ipcRenderer.invoke(IPC.PAGES_SOCKET_SEND, req),
    socketClose: (req: unknown) => ipcRenderer.invoke(IPC.PAGES_SOCKET_CLOSE, req), socketPing: (req: unknown) => ipcRenderer.invoke(IPC.PAGES_SOCKET_PING, req),
    videoStart: (req: unknown) => ipcRenderer.invoke(IPC.PAGES_VIDEO_START, req), videoStop: (req: unknown) => ipcRenderer.invoke(IPC.PAGES_VIDEO_STOP, req), videoPing: (req: unknown) => ipcRenderer.invoke(IPC.PAGES_VIDEO_PING, req),
    onSocketEvent: (cb: (e: unknown) => void) => { const h = (_e: unknown, ev: unknown) => cb(ev); ipcRenderer.on(IPC.PAGES_SOCKET_EVENT, h); return () => ipcRenderer.removeListener(IPC.PAGES_SOCKET_EVENT, h); },
  },
  // Document comments (T3, design docs/active/specs/2026-09-26-doc-comments-
  // build-design.md §1.6). Channel strings are inlined (preload cannot import
  // ./doc-comments/ipc-channels.ts — Electron's sandboxed preload forbids a
  // relative import), same convention as the git/artifacts namespaces above.
  // Every call sends ONE object argument (never positional args) so main's
  // handler can destructure `{path, ...}` uniformly — reply/resolve/reopen/
  // move all carry `path`, containment-checked identically to add's own
  // (review 3, F1): the sidecar holding a comment id can only be found by
  // knowing the file.
  docComments: {
    list: (filePath: string, projectRoot?: string) =>
      ipcRenderer.invoke('docComments:list', { path: filePath, projectRoot }),
    // `id` (F4, T5 review): the renderer mints the comment id and sends it
    // here — main uses it instead of minting its own, closing the
    // local-id/server-id swap window doc-comments-store.ts's (renderer)
    // `addComment` used to need.
    add: (filePath: string, selector: unknown, text: string, author: string, projectRoot?: string, id?: string) =>
      ipcRenderer.invoke('docComments:add', { path: filePath, selector, text, author, projectRoot, id }),
    reply: (filePath: string, id: string, text: string, author: string, projectRoot?: string) =>
      ipcRenderer.invoke('docComments:reply', { path: filePath, id, text, author, projectRoot }),
    resolve: (filePath: string, id: string, by: string, projectRoot?: string) =>
      ipcRenderer.invoke('docComments:resolve', { path: filePath, id, by, projectRoot }),
    reopen: (filePath: string, id: string, by: string, projectRoot?: string) =>
      ipcRenderer.invoke('docComments:reopen', { path: filePath, id, by, projectRoot }),
    move: (filePath: string, id: string, newSelector: unknown, projectRoot?: string) =>
      ipcRenderer.invoke('docComments:move', { path: filePath, id, newSelector, projectRoot }),
    // Edit/delete build (2026-09-28, design doc §"Edit and delete"): anyone's
    // comment/reply can be edited or deleted; deleting a thread's first
    // comment deletes the whole thread (docComments:delete); a single reply
    // is removed with docComments:delete-reply instead.
    edit: (filePath: string, id: string, text: string, projectRoot?: string) =>
      ipcRenderer.invoke('docComments:edit', { path: filePath, id, text, projectRoot }),
    editReply: (filePath: string, id: string, replyId: string, text: string, projectRoot?: string) =>
      ipcRenderer.invoke('docComments:edit-reply', { path: filePath, id, replyId, text, projectRoot }),
    delete: (filePath: string, id: string, projectRoot?: string) =>
      ipcRenderer.invoke('docComments:delete', { path: filePath, id, projectRoot }),
    deleteReply: (filePath: string, id: string, replyId: string, projectRoot?: string) =>
      ipcRenderer.invoke('docComments:delete-reply', { path: filePath, id, replyId, projectRoot }),
    // Subscribe/unsubscribe this renderer to comment changes for a file's
    // project (chokidar in main, refcounted — doc-comments/doc-comments-watcher.ts).
    // Events arrive on onChanged with the SOURCE file's path; a window not
    // showing that path ignores the push cheaply (design §1.5 "Broadcast scope").
    watch: (filePath: string, projectRoot?: string) =>
      ipcRenderer.invoke('docComments:watch', { path: filePath, projectRoot }),
    unwatch: (filePath: string, projectRoot?: string) =>
      ipcRenderer.invoke('docComments:unwatch', { path: filePath, projectRoot }),
    // `projectRoot` (F3, T5 review): identifies WHICH project's copy of a
    // possibly-shared relative path changed — see doc-comments-store.ts's
    // (renderer) `keyFor`.
    onChanged: (cb: (evt: { path: string; projectRoot?: string }) => void) => {
      const handler = (_e: any, evt: { path: string; projectRoot?: string }) => cb(evt);
      ipcRenderer.on('docComments:changed', handler);
      return () => ipcRenderer.removeListener('docComments:changed', handler);
    },
  },
  git: {
    fileStatus: (projectRoot: string, relPath: string) =>
      ipcRenderer.invoke('git:file-status', { projectRoot, relPath }),
    fileReview: (projectRoot: string, relPath: string, opts?: { logSkip?: number }) =>
      ipcRenderer.invoke('git:file-review', { projectRoot, relPath, ...opts }),
    // prevPath (project-root-relative old name) is passed for the rename
    // commit itself so the main-process handler can pair the rename with -M
    // instead of rendering the add-side full-file wall.
    commitFileDiff: (projectRoot: string, sha: string, relPath: string, prevPath?: string) =>
      ipcRenderer.invoke('git:commit-file-diff', { projectRoot, sha, relPath, prevPath }),
    stage: (projectRoot: string, relPath: string) =>
      ipcRenderer.invoke('git:stage', { projectRoot, relPath }),
    unstage: (projectRoot: string, relPath: string) =>
      ipcRenderer.invoke('git:unstage', { projectRoot, relPath }),
    commit: (projectRoot: string, message: string, relPath?: string) =>
      ipcRenderer.invoke('git:commit', { projectRoot, message, relPath }),
    discard: (projectRoot: string, relPath: string) =>
      ipcRenderer.invoke('git:discard', { projectRoot, relPath }),
    watch: (projectRoot: string) => ipcRenderer.invoke('git:watch', { projectRoot }),
    unwatch: (projectRoot: string) => ipcRenderer.invoke('git:unwatch', { projectRoot }),
    onChanged: (cb: (event: any) => void) => {
      const handler = (_e: any, payload: any) => cb(payload);
      ipcRenderer.on('git:changed', handler);
      return () => ipcRenderer.removeListener('git:changed', handler);
    },
  },
  // Office (§3a): editor requests reach main only via invoke (main re-checks). Shape: shared/office-types.ts; handlers: main/office/office-ipc.ts, main/unsaved-quit.ts.
  office: {
    // One object per request, like every other table channel (main/ipc/office.ts).
    status: (projectRoot: string | null) => ipcRenderer.invoke(IPC.OFFICE_STATUS, { projectRoot }),
    create: (kind: string, projectRoot: string | null) => ipcRenderer.invoke(IPC.OFFICE_CREATE, { kind, projectRoot }),
    pick: () => ipcRenderer.invoke(IPC.OFFICE_PICK),
    open: (p: string) => ipcRenderer.invoke(IPC.OFFICE_OPEN, { path: p }),
    invoke: (token: string, cmd: string, args: unknown) => ipcRenderer.invoke(IPC.OFFICE_INVOKE, { token, cmd, args }),
    close: (token: string) => ipcRenderer.invoke(IPC.OFFICE_CLOSE, { token }),
    versions: (p: string) => ipcRenderer.invoke(IPC.OFFICE_VERSIONS, { path: p }),
    restore: (p: string, versionId: string) => ipcRenderer.invoke(IPC.OFFICE_RESTORE, { path: p, versionId }),
    // After a restore, the editor holding the token reopens its file (EditorFrame).
    onChanged: (cb: (p: { path: string; token: string }) => void) => officePush(IPC.OFFICE_CHANGED, cb),
    saveCopy: (token: string, mode: string, data?: string) => ipcRenderer.invoke(IPC.OFFICE_SAVE_COPY, { token, mode, data }),
    // Office Home's row actions (card #143).
    rename: (p: string, newName: string) => ipcRenderer.invoke(IPC.OFFICE_RENAME, { path: p, newName }),
    duplicate: (p: string) => ipcRenderer.invoke(IPC.OFFICE_DUPLICATE, { path: p }),
    forgetRecent: (p: string) => ipcRenderer.invoke(IPC.OFFICE_FORGET_RECENT, { path: p }),
    // Before its window closes, its editors journal their newest edits (main/office/office-journal-sync.ts) — desktop only.
    onJournalRequest: (cb: (id: string) => void) => officePush(IPC.OFFICE_JOURNAL_REQUEST, cb),
    journalDone: (id: string) => ipcRenderer.send(IPC.OFFICE_JOURNAL_DONE, { id }),
    // A quit refused for unsaved files (main/unsaved-quit.ts) — desktop only.
    onUnsavedPrompt: (cb: (p: unknown) => void) => officePush(IPC.OFFICE_UNSAVED_PROMPT, cb),
    proceedClose: () => ipcRenderer.send(IPC.OFFICE_PROCEED),
    dismissPrompt: () => ipcRenderer.send(IPC.OFFICE_DISMISS),
    setOtherUnsaved: (names: string[]) => ipcRenderer.send(IPC.OFFICE_OTHER_UNSAVED, { names }),
    // Comments on an open document go through its editor (main/office/office-comments.ts) — desktop only.
    onCommentsRequest: (cb: (req: { token: string; id: string; op: unknown }) => void) => officePush(IPC.OFFICE_COMMENTS_REQUEST, cb),
    commentsAnswer: (id: string, result: unknown, token: string) => ipcRenderer.send(IPC.OFFICE_COMMENTS_ANSWER, { id, result, token }),
    commentsChanged: (token: string) => ipcRenderer.send(IPC.OFFICE_COMMENTS_CHANGED, { token }),
  },
  // Project View IPC — sibling to artifacts. Backs the project overlay's
  // conversations / repo / context tabs.
  project: {
    listConversations: (projectPath: string) =>
      ipcRenderer.invoke('project:list-conversations', { projectPath }),
    repoInfo: (projectPath: string) =>
      ipcRenderer.invoke('project:repo-info', { projectPath }),
    listContext: (projectPath: string) =>
      ipcRenderer.invoke('project:list-context', { projectPath }),
    readContextFile: (projectPath: string, absolutePath: string) =>
      ipcRenderer.invoke('project:read-context-file', { projectPath, absolutePath }),
    writeContextFile: (projectPath: string, absolutePath: string, content: string) =>
      ipcRenderer.invoke('project:write-context-file', { projectPath, absolutePath, content }),
  },
  // Session references: turn the short ids a chatsearch result printed back
  // into conversations, and read one page of one for the preview pane.
  chatsearch: {
    resolve: (shortIds: string[]) => ipcRenderer.invoke('chatsearch:resolve', { shortIds }),
    read: (req: { provider: string; id: string; before?: number; projectSlug?: string }) =>
      ipcRenderer.invoke('chatsearch:read', req),
  },
  // WHY `satisfies`: compile-time only (erased from the built preload, so the sandbox sees no
  // import); keeps `session`, `on` and favorites in step with remote-shim.ts (shared/backend-contract.ts).
} satisfies PreloadBridge);
