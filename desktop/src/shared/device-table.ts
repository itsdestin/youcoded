// What works, what is hidden and what is not built yet on each of the three places YouCoded runs, on one page as data.
// Only the check (tests/device-table.test.ts) and the voice-words editor (renderer/feature-gate.ts) read it so far.
//
// Keep this file DATA ONLY (no imports, literal values): a script renders it as a readable page.

/** The three places. computer = the desktop app's own window. phoneApp = the Android app running its OWN backend on the
 *  phone. remote = any browser, or the Android app paired to a computer, talking to that computer (it holds no backend
 *  of its own and is refused every channel marked `desktopOnly` or `remoteAllowed: false` in main/ipc/channel-table.ts). */
export type Door = 'computer' | 'phoneApp' | 'remote';

/** works = shown and usable. hidden = deliberately not offered there because it makes no sense there. not-yet = we want it
 *  there, it is not built, so it is not offered (the "not yet" column is the to-do list). */
type DoorState = 'works' | 'hidden' | 'not-yet';

export interface DeviceRow {
  /** Stable key; screens ask featureWorks('<id>'). */
  id: string;
  /** Plain words, as the owner would say it. */
  name: string;
  /** Which part of the app, for the readable page only. */
  group: string;
  /** The channels (main/ipc families) this row speaks for. Each entry matches every channel that STARTS WITH it; when two
   *  rows match one channel the longer entry wins. A row must name at least one channel or a capability. */
  channels: string[];
  /** window.claude namespaces (the names screens call) that belong to this row ALONE, for the "shown where it does not
   *  work" scan. Left empty when a namespace is shared by rows that behave differently. */
  apis: string[];
  /** The matching yes/no in shared/capabilities.ts, when there is one; the test keeps the two from contradicting. */
  capability?: 'nativeWindows' | 'openInOs' | 'openExternal' | 'git' | 'themePictures' | 'themeRigs'
    | 'nativeSessions' | 'chatgptAccount' | 'buddy' | 'projectWrites' | 'pickHostFiles' | 'contentSearch' | 'liveHandoff' | 'assistantBrowser' | 'systemAlerts';
  doors: Record<Door, DoorState>;
  /** What a device that cannot do it shows: 'gone' = nothing; 'greyed' = a setup item with "Set this up on your computer".
   *  Read only where a door is not 'works'. */
  whenNotWorking: 'gone' | 'greyed';
  /** true = every cell was settled from facts in the code (the channel flags and the capability sets). false = at least
   *  one cell is a judgement nobody has tried on a device; those are the cells to check first. */
  verified: boolean;
  /** One plain sentence. Required wherever a door says 'not-yet' or the row is not verified. */
  note: string;
}

/** Channels the table does not list as a feature, with the reason. They are plumbing between a window and the computer
 *  that no person ever sees as a feature, so there is nothing to show or hide. */
export const INTERNAL_CHANNELS: Array<{ channel: string; why: string }> = [
  { channel: 'artifacts:include-external', why: 'No screen calls it: old records still carry pins.' },
  { channel: 'artifacts:exclude', why: 'No screen calls it: old records still carry exclusions.' },
  { channel: 'session:selected', why: 'A window tells the computer which chat it is showing.' },
  { channel: 'session:terminal-ready', why: 'A window tells the computer its terminal has drawn.' },
  { channel: 'session:terminal-ack', why: 'A window confirms it received terminal output.' },
  { channel: 'session:terminal-repaint', why: 'A window asks the computer to redraw its terminal.' },
  { channel: 'session:terminal-looked', why: 'A window says which terminal somebody is looking at.' },
  { channel: 'session:note-send-refused', why: 'A window notes in this computer\'s log why a send was refused.' },
  { channel: 'ui:action:broadcast', why: 'The computer tells its own windows an action happened.' },
  { channel: 'system:notify-stack-state', why: 'The computer tells its own windows about stacked notices.' },
  { channel: 'attention:', why: 'Reports about a chat needing attention, and which chat each window or phone has in front.' },
  { channel: 'provider:agy-skills-status', why: 'The computer\'s own window reads which skills the last Antigravity import brought across; nothing draws it yet, and a phone is answered "nothing".' },
  { channel: 'provider:agy-refresh-usage', why: 'A window asks for newer Antigravity plan limits when the usage card opens. A phone is answered too: inside the minute with the last numbers at once, and the newer ones follow in the status push.' },
  // WHY these are plumbing: only one of the person's OTHER paired computers or phones watching a chat asks them (a closed call the device running the chat answers for itself); a phone app's own screens and a browser never do, so there is no feature to show or hide.
  { channel: 'mode:cycle', why: 'A device watching a chat asks the device running it to step Claude Code\'s permission mode.' },
  { channel: 'mode:set', why: 'A device watching a chat asks the device running it to change Fast mode or the effort level.' },
  { channel: 'session:terminal-key', why: 'A device watching a chat asks the device running it to press one key in that chat\'s terminal.' },
  { channel: 'models:available', why: 'A device watching a chat asks the device running it which models that device offers.' },
  { channel: 'prompt:menu', why: 'A device watching a chat asks the device running it to read the plan menu on its screen.' },
  { channel: 'prompt:answer', why: 'A device watching a chat sends its pick for a waiting question to the device running it.' },
  { channel: 'remote:attention-changed', why: 'The computer tells its windows that a chat\'s attention state changed.' },
  { channel: 'fs:find-files', why: 'The search behind "@" in the message box. A phone or browser builds the same list from the folder listing it already reads.' },
  { channel: 'fs:save-pasted-text', why: 'Saves a very long paste as a file; a phone or browser uploads it instead. The card appears either way.' },
];

export const DEVICE_TABLE: DeviceRow[] = [
  // ── Accounts and sign-in ──────────────────────────────────────────────────────────────────────────────────────────
  { id: 'account', name: 'Change your YouCoded account (profile, handle, sign out, delete)', group: 'Accounts and sign-in',
    channels: ['account:'], apis: [], doors: { computer: 'works', phoneApp: 'works', remote: 'hidden' }, whenNotWorking: 'greyed', verified: false,
    note: 'A browser or paired phone may only SEE who is signed in; every change is refused. The phone-app cell has not been tried on a phone.' },
  { id: 'account-export', name: 'Download a copy of your account data', group: 'Accounts and sign-in',
    channels: ['account:export'], apis: [], doors: { computer: 'works', phoneApp: 'hidden', remote: 'hidden' }, whenNotWorking: 'greyed', verified: false,
    note: 'Saves a file through the computer\'s own save box; the phone has no such box. Not tried on a phone.' },
  { id: 'chatgpt-sign-in', name: 'Sign in to a ChatGPT account', group: 'Accounts and sign-in',
    channels: ['chatgpt:sign-in'], apis: [], capability: 'openExternal', doors: { computer: 'works', phoneApp: 'works', remote: 'hidden' }, whenNotWorking: 'greyed', verified: true,
    note: 'Finishing the sign-in needs the device\'s own browser, which only the computer and the phone app have.' },
  { id: 'chatgpt-status', name: 'See whether ChatGPT is connected', group: 'Accounts and sign-in',
    channels: [], apis: [], capability: 'chatgptAccount', doors: { computer: 'works', phoneApp: 'works', remote: 'works' }, whenNotWorking: 'gone', verified: true,
    note: 'A browser sees the computer\'s ChatGPT status; only the sign-in itself is computer-side.' },
  { id: 'openrouter-sign-in', name: 'Sign in with OpenRouter', group: 'Accounts and sign-in',
    channels: ['openrouter:'], apis: [], capability: 'openExternal', doors: { computer: 'works', phoneApp: 'works', remote: 'hidden' }, whenNotWorking: 'greyed', verified: true,
    note: 'Same reason as ChatGPT: the sign-in opens the device\'s own browser.' },
  { id: 'connection-sign-in', name: 'Sign in to a tool connection', group: 'Accounts and sign-in',
    channels: ['mcp:sign-in'], apis: [], capability: 'openExternal', doors: { computer: 'works', phoneApp: 'hidden', remote: 'hidden' }, whenNotWorking: 'greyed', verified: false,
    note: 'The sign-in page opens on the computer running YouCoded. The phone app shows only that connections are added on a computer.' },
  { id: 'antigravity-sign-in', name: 'Sign in to Antigravity, or sign it out', group: 'Accounts and sign-in',
    channels: ['antigravity:'], apis: ['antigravity'], capability: 'openExternal', doors: { computer: 'works', phoneApp: 'hidden', remote: 'hidden' }, whenNotWorking: 'greyed', verified: false,
    note: 'The Google page opens on the computer running YouCoded. Antigravity does not run on the phone app yet, so that cell is a judgement.' },
  { id: 'claude-code-setup', name: 'Install and sign in to Claude Code', group: 'Accounts and sign-in',
    channels: ['claude-code:'], apis: ['claudeCode'], doors: { computer: 'works', phoneApp: 'works', remote: 'hidden' }, whenNotWorking: 'greyed', verified: false,
    note: 'The phone app\'s cell has not been tried on a phone.' },
  { id: 'first-run-setup', name: 'First-time setup wizard', group: 'Accounts and sign-in',
    channels: ['first-run:'], apis: ['firstRun'], doors: { computer: 'works', phoneApp: 'works', remote: 'hidden' }, whenNotWorking: 'gone', verified: true,
    note: 'Sets up the device it runs on, so a browser looking at a computer never shows it.' },
  { id: 'social', name: 'Friends, requests and presence', group: 'Accounts and sign-in',
    channels: ['social:'], apis: ['social'], doors: { computer: 'works', phoneApp: 'works', remote: 'works' }, whenNotWorking: 'greyed', verified: false,
    note: 'The phone-app cell has not been tried on a phone.' },
  { id: 'model-folders', name: 'Add, remove or choose the folders local models are kept in', group: 'Setup and settings',
    channels: ['models:add-folder', 'models:remove-folder', 'models:set-download-folder'], apis: [], doors: { computer: 'works', phoneApp: 'hidden', remote: 'hidden' }, whenNotWorking: 'gone', verified: false,
    note: 'Card 333: the folder chooser and any drive belong to the computer. A phone or browser still SEES the folder list (models:folders), without Add, Remove or the drop-down. The phone-app cell has not been tried on a phone.' },
  { id: 'share-usage', name: 'Share anonymous usage numbers', group: 'Accounts and sign-in',
    channels: ['analytics:'], apis: [], doors: { computer: 'works', phoneApp: 'works', remote: 'hidden' }, whenNotWorking: 'greyed', verified: false,
    note: 'A browser cannot read or change it. The phone-app cell has not been tried on a phone.' },
  { id: 'usage-view', name: 'See what you used, by day, account and model', group: 'Accounts and sign-in',
    channels: ['usage:'], apis: [], doors: { computer: 'works', phoneApp: 'hidden', remote: 'hidden' }, whenNotWorking: 'gone', verified: true,
    note: 'Computer only by the owner\'s decision (card 231). A phone or browser keeps the website links on its usage chips.' },

  // ── Chat, files and projects ──────────────────────────────────────────────────────────────────────────────────────
  { id: 'built-in-assistant', name: 'The built-in assistant (its own models and keys)', group: 'Chat, files and projects',
    channels: [], apis: [], capability: 'nativeSessions', doors: { computer: 'works', phoneApp: 'works', remote: 'works' }, whenNotWorking: 'gone', verified: true,
    note: 'A browser drives a session that runs on the computer, when that computer has the assistant switched on.' },
  { id: 'live-handoff', name: 'Take over a chat running on another device', group: 'Chat, files and projects',
    channels: [], apis: [], capability: 'liveHandoff', doors: { computer: 'works', phoneApp: 'works', remote: 'works' }, whenNotWorking: 'gone', verified: true,
    note: '' },
  { id: 'browse-files', name: 'Look through a project\'s files', group: 'Chat, files and projects',
    channels: ['artifacts:list', 'artifacts:get', 'artifacts:read-binary', 'artifacts:download', 'artifacts:check-existence', 'artifacts:resolve-path', 'artifacts:watch-project', 'artifacts:unwatch-project'],
    apis: [], doors: { computer: 'works', phoneApp: 'works', remote: 'works' }, whenNotWorking: 'gone', verified: true, note: '' },
  { id: 'search-file-contents', name: 'Search inside the words of a project\'s files', group: 'Chat, files and projects',
    channels: ['artifacts:search-content'], apis: [], capability: 'contentSearch', doors: { computer: 'works', phoneApp: 'works', remote: 'works' }, whenNotWorking: 'gone', verified: true,
    note: '' },
  { id: 'change-files', name: 'Open any file from a chat, and edit, save or rename files', group: 'Chat, files and projects',
    channels: ['artifacts:append-version', 'artifacts:rename', 'artifacts:remove-record', 'artifacts:save', 'project:write-context-file'],
    apis: [], capability: 'projectWrites', doors: { computer: 'works', phoneApp: 'works', remote: 'works' }, whenNotWorking: 'greyed', verified: true,
    note: 'Over remote access, passwords, key files and .git stay on the computer (Destin, 2026-12-22).' },
  // Its own row: Save and rename reach a paired screen, the earlier-versions list and Restore do not.
  { id: 'file-versions', name: 'See and put back earlier versions of a file', group: 'Chat, files and projects',
    channels: ['artifacts:versions', 'artifacts:restore-version'], apis: [], doors: { computer: 'works', phoneApp: 'works', remote: 'hidden' }, whenNotWorking: 'gone', verified: true,
    note: 'Not opened to a paired screen: the list of what it may call is Destin\'s to widen.' },
  { id: 'add-project-files', name: 'Add files to a project', group: 'Chat, files and projects',
    channels: ['artifacts:import-file'], apis: [], doors: { computer: 'works', phoneApp: 'works', remote: 'works' }, whenNotWorking: 'gone', verified: true,
    note: 'Over remote access the file comes from this device or the computer (HostFilePicker).' },
  { id: 'forget-project-files', name: 'Also delete the app\'s own record of a removed project\'s files', group: 'Chat, files and projects',
    channels: ['artifacts:delete-project'], apis: [], doors: { computer: 'works', phoneApp: 'works', remote: 'not-yet' }, whenNotWorking: 'gone', verified: false,
    note: 'Over remote access the project is removed but its record stays on the computer.' },
  { id: 'browse-computer', name: 'Choose the computer\'s files and folders', group: 'Chat, files and projects',
    channels: ['fs:places', 'fs:list', 'fs:search'], apis: [], capability: 'pickHostFiles', doors: { computer: 'works', phoneApp: 'hidden', remote: 'works' }, whenNotWorking: 'gone', verified: true,
    note: 'The phone app on its own backend uses the phone\'s picker.' },
  { id: 'git-review', name: 'See and commit a file\'s Git changes', group: 'Chat, files and projects',
    channels: ['git:'], apis: ['git'], capability: 'git', doors: { computer: 'works', phoneApp: 'works', remote: 'works' }, whenNotWorking: 'gone', verified: true,
    note: '' },
  { id: 'chat-import', name: 'Bring your ChatGPT or Claude chats in', group: 'Chat, files and projects',
    channels: ['chat-import:'], apis: ['chatImport'], capability: 'openInOs', doors: { computer: 'works', phoneApp: 'hidden', remote: 'hidden' }, whenNotWorking: 'greyed', verified: true,
    note: 'The export is picked and read on the computer. A phone sees the choice with "This is done in YouCoded on your computer."' },
  { id: 'plain-terminal', name: 'Start a plain terminal from the new-chat form', group: 'Chat, files and projects',
    channels: ['session:terminal-programs'], apis: [], capability: 'nativeWindows', doors: { computer: 'works', phoneApp: 'hidden', remote: 'hidden' }, whenNotWorking: 'gone', verified: true,
    note: '' },
  { id: 'reopen-closed-chats', name: 'Reopen a chat you closed', group: 'Chat, files and projects',
    channels: ['session:reopen-list', 'session:forget-reopen'], apis: [], doors: { computer: 'works', phoneApp: 'hidden', remote: 'works' }, whenNotWorking: 'gone', verified: false,
    note: 'The phone-app cell is a guess; the phone may be able to do this and nobody has tried.' },
  { id: 'office', name: 'Open and edit Word, Excel and PowerPoint files', group: 'Chat, files and projects',
    channels: ['office:'], apis: ['office'], doors: { computer: 'works', phoneApp: 'not-yet', remote: 'not-yet' }, whenNotWorking: 'gone', verified: false,
    note: 'The editor itself says "isn\'t available here yet" in its own pane, so this row shows nothing extra.' },
  { id: 'pages-programs', name: 'Pages that run programs or connect a bank', group: 'Chat, files and projects',
    channels: ['pages:plaid', 'pages:run-program', 'pages:stop-programs'], apis: [], doors: { computer: 'works', phoneApp: 'hidden', remote: 'hidden' }, whenNotWorking: 'gone', verified: false,
    note: 'The phone-app cell is a guess: nobody has tried a program-running page on a phone.' },
  { id: 'automations', name: 'Automations (the assistant doing a job on a schedule or from a page button)', group: 'Chat, files and projects',
    channels: ['automations:'], apis: [], doors: { computer: 'works', phoneApp: 'works', remote: 'works' }, whenNotWorking: 'gone', verified: false,
    note: 'Open to a browser and a paired phone (Destin, step 4 after-build deck, Q-phones, 2026-12-02: full parity); the run itself happens on the computer. Not tried in the phone app or on a phone-sized screen.' },
  { id: 'pages-delete', name: 'Delete a page', group: 'Chat, files and projects',
    channels: ['pages:delete'], apis: [], doors: { computer: 'works', phoneApp: 'works', remote: 'works' }, whenNotWorking: 'gone', verified: false,
    note: 'Open to a browser and a paired phone (same decision). Not tried in the phone app.' },
  { id: 'pages-folder', name: 'Choose the folder a page may use', group: 'Chat, files and projects',
    channels: ['pages:choose-folder', 'pages:set-folder'], apis: [], doors: { computer: 'works', phoneApp: 'hidden', remote: 'hidden' }, whenNotWorking: 'greyed', verified: false,
    note: 'Uses the computer\'s own folder chooser, and the folder is on the computer. The phone-app cell is a guess: not tried on a phone.' },

  // ── Your own assistants ────────────────────────────────────────────────────────────────────────────────────────────
  { id: 'own-assistants', name: 'Make, change and delete your own assistants', group: 'Setup and settings',
    channels: ['assistants:save', 'assistants:remove'], apis: [],
    doors: { computer: 'works', phoneApp: 'works', remote: 'hidden' }, whenNotWorking: 'gone', verified: false,
    note: 'The files live on the computer or phone that made them; a paired phone or browser lists and picks them only. Not tried on a phone.' },

  { id: 'edit-specialists', name: 'Create, change or delete your own specialists', group: 'Setup and settings',
    channels: ['specialists:read', 'specialists:save', 'specialists:delete'], apis: [], capability: 'openInOs',
    doors: { computer: 'works', phoneApp: 'hidden', remote: 'hidden' }, whenNotWorking: 'gone', verified: true,
    note: 'These files decide what a specialist may do, so only the computer’s own window writes them.' },
  // ── Voice ─────────────────────────────────────────────────────────────────────────────────────────────────────────
  { id: 'voice-typing', name: 'Speak your message (voice typing)', group: 'Voice',
    channels: ['voice:status', 'voice:download', 'voice:start', 'voice:stop', 'voice:cancel', 'voice:mic-access', 'voice:audio'], apis: ['voice'],
    doors: { computer: 'works', phoneApp: 'works', remote: 'hidden' }, whenNotWorking: 'gone', verified: true,
    note: 'The phone app uses its own speech engine, connected to a computer or not. A browser reaching a computer has no voice (decided on the voice questions deck, Q-7).' },
  { id: 'voice-words', name: 'Custom words for voice typing (right-click the microphone)', group: 'Voice',
    channels: ['voice:vocabulary'], apis: ['voiceVocabulary'], doors: { computer: 'works', phoneApp: 'not-yet', remote: 'hidden' }, whenNotWorking: 'gone', verified: true,
    note: 'Destin, 2026-11-18 (V-2): hidden on the phone app until the phone\'s own speech engine can use it; kept here as not-yet so it stays on the to-do list.' },

  // ── Making pictures, sound and video, and Read aloud ───────────────────────────────────────────────────────
  // Every channel a phone or browser is refused must belong to a row. The cells follow the `mediaOwner` capability.
  { id: 'media-files', name: 'Open, show in folder or save a made picture, sound or video, and the making preferences', group: 'Making pictures, sound and video',
    channels: ['media:open-file', 'media:reveal-file', 'media:save-as', 'media:prefs-get', 'media:prefs-set'], apis: [],
    doors: { computer: 'works', phoneApp: 'works', remote: 'hidden' }, whenNotWorking: 'gone', verified: false,
    note: 'The files live on the computer or the phone that made them. On the phone app, Show in folder is not offered (the Files app cannot see the app\'s private folder). Not tried on a phone.' },
  { id: 'recordings', name: 'Keep or delete the recordings saved with a chat', group: 'Making pictures, sound and video',
    channels: ['recording:save', 'recording:delete'], apis: [],
    doors: { computer: 'works', phoneApp: 'works', remote: 'hidden' }, whenNotWorking: 'gone', verified: false,
    note: 'Recordings are stored on the device that holds the chat; a paired phone or browser is a visitor and is not offered them.' },
  { id: 'read-aloud-voice', name: 'Get the YouCoded voice for Read aloud', group: 'Voice',
    channels: ['tts:download', 'tts:ack'], apis: [],
    doors: { computer: 'works', phoneApp: 'hidden', remote: 'hidden' }, whenNotWorking: 'gone', verified: false,
    note: 'Downloads the voice file onto the computer. The phone app reads aloud with the phone\'s own voice, and a browser or paired phone only uses cloud voices, so neither is offered the download.' },

  // ── Windows and desktop extras ────────────────────────────────────────────────────────────────────────────────────
  { id: 'detach-windows', name: 'Pop a chat into its own window or drag it between windows', group: 'Windows and desktop extras',
    channels: ['detach:', 'window:open-detached', 'session:detach-', 'session:drag-', 'window:focus-and-switch', 'session:drop-resolve'], apis: ['detach'],
    capability: 'nativeWindows', doors: { computer: 'works', phoneApp: 'hidden', remote: 'hidden' }, whenNotWorking: 'gone', verified: true,
    note: 'Needs more than one window of its own.' },
  { id: 'window-buttons', name: 'Window buttons, icon and size', group: 'Windows and desktop extras',
    channels: ['window:'], apis: [], capability: 'nativeWindows', doors: { computer: 'works', phoneApp: 'hidden', remote: 'hidden' }, whenNotWorking: 'gone', verified: true,
    note: '' },
  { id: 'computer-alerts', name: 'Alerts from the computer when a chat finishes or needs you', group: 'Windows and desktop extras',
    channels: ['alerts:'], apis: ['alerts'], capability: 'systemAlerts', doors: { computer: 'works', phoneApp: 'hidden', remote: 'hidden' }, whenNotWorking: 'gone', verified: true,
    note: 'The Android app has its own notifications, and a browser gets none.' },
  { id: 'buddy', name: 'The floating buddy', group: 'Windows and desktop extras',
    channels: ['buddy:'], apis: ['buddy'], capability: 'buddy', doors: { computer: 'works', phoneApp: 'hidden', remote: 'hidden' }, whenNotWorking: 'gone', verified: true,
    note: '' },
  { id: 'assistant-browser', name: 'The assistant\'s own web browser', group: 'Windows and desktop extras',
    channels: ['browser:state', 'browser:info', 'browser:watch', 'browser:unwatch', 'browser:frame-ack', 'browser:answer', 'browser:update-settings', 'browser:download', 'browser:cancel-download', 'browser:open', 'browser:input', 'browser:view-size', 'browser:selection', 'browser:capture'],
    apis: ['browser'], capability: 'assistantBrowser', doors: { computer: 'works', phoneApp: 'hidden', remote: 'works' }, whenNotWorking: 'gone', verified: true,
    note: 'A paired phone or browser watches and uses the computer\'s pages. The phone app\'s own backend has no browser to run.' },
  { id: 'assistant-browser-settings', name: 'The assistant\'s browser: its window, sign-ins and settings', group: 'Windows and desktop extras',
    channels: ['browser:open-window-for-handoff', 'browser:set-show-window', 'browser:remove-site', 'browser:clear-signins', 'browser:stop', 'browser:close-session', 'browser:check-my-chrome'],
    apis: [], doors: { computer: 'works', phoneApp: 'hidden', remote: 'hidden' }, whenNotWorking: 'gone', verified: true,
    note: 'They change the computer, so they are done there.' },
  { id: 'open-in-computer', name: 'Open a file or folder in the computer\'s own apps', group: 'Windows and desktop extras',
    channels: ['shell:open-path', 'shell:show-item-in-folder', 'shell:picture-action'], apis: [], capability: 'openInOs', doors: { computer: 'works', phoneApp: 'hidden', remote: 'hidden' }, whenNotWorking: 'gone', verified: true,
    note: '' },
  { id: 'open-link', name: 'Open a web link in the device\'s own browser', group: 'Windows and desktop extras',
    channels: ['shell:open-external', 'shell:open-changelog'], apis: [], capability: 'openExternal', doors: { computer: 'works', phoneApp: 'works', remote: 'hidden' }, whenNotWorking: 'gone', verified: true,
    note: 'A browser shows the address to copy instead.' },
  { id: 'file-pickers', name: 'Pick a file, folder or sound with the computer\'s own dialog', group: 'Windows and desktop extras',
    channels: ['dialog:', 'clipboard:save-image'], apis: [], doors: { computer: 'works', phoneApp: 'hidden', remote: 'hidden' }, whenNotWorking: 'gone', verified: false,
    note: 'The phone app picks files its own way (file:upload). The phone-app cell is a guess.' },
  { id: 'theme-pictures', name: 'Wallpapers and pictures that belong to a theme', group: 'Windows and desktop extras',
    channels: [], apis: [], capability: 'themePictures', doors: { computer: 'works', phoneApp: 'works', remote: 'works' }, whenNotWorking: 'gone', verified: true,
    note: 'A paired screen loads them from the computer over its own link (remote-theme-files.ts).' },
  { id: 'animated-mascots', name: 'Animated theme mascots', group: 'Windows and desktop extras',
    channels: [], apis: [], capability: 'themeRigs', doors: { computer: 'works', phoneApp: 'not-yet', remote: 'works' }, whenNotWorking: 'gone', verified: true,
    note: 'A browser draws them; the phone app, on its own or paired, shows the flat picture.' },

  // ── Setup and settings ────────────────────────────────────────────────────────────────────────────────────────────
  { id: 'remote-access-setup', name: 'Set up remote access (password, devices, Tailscale)', group: 'Setup and settings',
    channels: ['remote:set-password', 'remote:set-config', 'remote:devices:rename', 'remote:devices:unpair', 'remote:install-tailscale', 'remote:auth-tailscale'], apis: [],
    doors: { computer: 'works', phoneApp: 'hidden', remote: 'hidden' }, whenNotWorking: 'greyed', verified: false,
    note: 'A paired browser can look but not change. The phone-app cell is a guess: remote access serves OTHER devices from a computer.' },
  { id: 'integrations', name: 'Connect outside services (integrations)', group: 'Setup and settings',
    channels: ['integrations:'], apis: ['integrations'], doors: { computer: 'works', phoneApp: 'works', remote: 'works' }, whenNotWorking: 'greyed', verified: false,
    note: 'The phone-app cell has not been tried on a phone.' },
  { id: 'outside-agents', name: 'Let the assistant hand work to outside agents (switch them on)', group: 'Setup and settings',
    channels: ['linked-agents:'], apis: ['linkedAgents'], capability: 'openInOs', doors: { computer: 'works', phoneApp: 'hidden', remote: 'hidden' }, whenNotWorking: 'gone', verified: true,
    note: 'Adding one runs a program on the computer. A phone still sees the hand-off cards and can answer them.' },
  { id: 'report-a-bug', name: 'Look at the log and report a bug', group: 'Setup and settings',
    channels: ['dev:log-tail', 'dev:diagnostics', 'dev:summarize-issue', 'dev:submit-issue'], apis: [], doors: { computer: 'works', phoneApp: 'works', remote: 'works' }, whenNotWorking: 'greyed', verified: false,
    note: 'The phone-app cell has not been tried on a phone.' },
  { id: 'dev-workspace', name: 'Developer workspace setup', group: 'Setup and settings',
    channels: ['dev:setup-', 'dev:open-session-in'], apis: [], doors: { computer: 'works', phoneApp: 'hidden', remote: 'hidden' }, whenNotWorking: 'gone', verified: false,
    note: 'The phone-app cell is a guess.' },
  { id: 'restart-and-speed', name: 'Restart the app and speed settings', group: 'Setup and settings',
    channels: ['app:restart', 'performance:'], apis: [], doors: { computer: 'works', phoneApp: 'hidden', remote: 'hidden' }, whenNotWorking: 'gone', verified: false,
    note: 'The phone-app cell is a guess.' },
  { id: 'app-update', name: 'Download and install an app update', group: 'Setup and settings',
    channels: ['update:download', 'update:cancel', 'update:launch', 'update:get-cached-download', 'update:restart-to-update'], apis: [], doors: { computer: 'works', phoneApp: 'hidden', remote: 'hidden' }, whenNotWorking: 'gone', verified: false,
    note: 'The phone-app cell is a guess: the phone app is updated some other way.' },
  { id: 'whats-new', name: 'Read what is new in an update', group: 'Setup and settings',
    channels: ['update:changelog'], apis: [], doors: { computer: 'works', phoneApp: 'works', remote: 'hidden' }, whenNotWorking: 'gone', verified: false,
    note: 'The phone-app cell has not been tried on a phone.' },
  { id: 'connection-check', name: 'Check the internet connection', group: 'Setup and settings',
    channels: ['network:check'], apis: [], doors: { computer: 'works', phoneApp: 'works', remote: 'hidden' }, whenNotWorking: 'gone', verified: false,
    note: 'The phone-app cell has not been tried on a phone.' },
  { id: 'mesh-devices', name: 'Your devices (add, join, remove)', group: 'Setup and settings',
    channels: ['mesh:'], apis: [], doors: { computer: 'works', phoneApp: 'works', remote: 'hidden' }, whenNotWorking: 'gone', verified: false,
    note: 'Only shown while the Mesh switch is on. A browser visiting a computer is refused: devices are added and removed at the device itself. The phone-app cell has not been tried on a phone.' },
  { id: 'skills-install', name: 'Install or remove skills', group: 'Setup and settings',
    channels: ['skills:install', 'skills:uninstall', 'skills:update', 'skills:updates', 'skills:get-lists', 'skills:set-list', 'skills:create-own'], apis: [], doors: { computer: 'works', phoneApp: 'works', remote: 'works' }, whenNotWorking: 'greyed', verified: false,
    note: 'Today a paired browser CAN do this. Whether it should is open (review item R-5, question D-3); this row records what is true now.' },
  { id: 'marketplace-refresh', name: 'Refresh the skill store and read a skill\'s files', group: 'Setup and settings',
    channels: ['marketplace:read-component'], apis: [], doors: { computer: 'works', phoneApp: 'works', remote: 'hidden' }, whenNotWorking: 'gone', verified: false,
    note: 'The phone-app cell has not been tried on a phone.' },
  { id: 'theme-edit', name: 'Edit and save a theme, mark favourite themes', group: 'Setup and settings',
    channels: ['theme:write-file', 'appearance:favorite-theme'], apis: [], doors: { computer: 'works', phoneApp: 'works', remote: 'hidden' }, whenNotWorking: 'greyed', verified: false,
    note: 'A browser can use a theme but not change one. The phone-app cell has not been tried on a phone.' },
  { id: 'theme-publish-tools', name: 'Refresh the theme registry and make theme previews', group: 'Setup and settings',
    channels: ['theme-marketplace:refresh-registry', 'theme-marketplace:generate-preview'], apis: [], doors: { computer: 'works', phoneApp: 'works', remote: 'hidden' }, whenNotWorking: 'gone', verified: false,
    note: 'The phone-app cell has not been tried on a phone.' },
];

/** Every channel claim in the table, for the test and the check: the longest claim that a channel starts with wins. */
export function rowForChannel(channel: string): DeviceRow | undefined {
  let best: { row: DeviceRow; len: number } | undefined;
  for (const row of DEVICE_TABLE) {
    for (const claim of row.channels) {
      if (channel.startsWith(claim) && (!best || claim.length > best.len)) best = { row, len: claim.length };
    }
  }
  return best?.row;
}

/** True when this channel is listed above as plumbing rather than a feature. */
export function isInternalChannel(channel: string): boolean {
  return INTERNAL_CHANNELS.some((c) => channel.startsWith(c.channel));
}
