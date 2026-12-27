// What a screen can do, written once and read by every screen and both hosts. The HOST says it in the handshake (`auth:ok`)
// and the desktop window reads the same object from its preload; a screen asks `capabilities.openInOs`, never "am I Android".
//
// Keep this file DATA ONLY (no imports): it is bundled into the sandboxed preload.

/** Version of the handshake and message shapes. Bump it when a change would be misread by an older side. A screen never
 *  refuses a host over it. */
export const PROTOCOL_VERSION = 1;

export interface Capabilities {
  /** More than one window of its own: tear a session out, drag it between windows, window caption buttons. */
  nativeWindows: boolean;
  /** Open a file or folder in the computer's own apps, or show it in the file manager (shell.openPath / showItemInFolder). */
  openInOs: boolean;
  /** Open a web address in the computer's own browser (shell.openExternal), for sign-in flows that tell the person to
   *  "go to this address". A screen without it shows the address to copy instead. */
  openExternal: boolean;
  /** Git status and review for a file. */
  git: boolean;
  /** Theme pictures that live on this device load (theme-asset:// URLs: wallpapers, mascot pictures). */
  themePictures: boolean;
  /** Animated theme mascots (rigs) draw inline. They fetch theme-asset:// files at draw time. */
  themeRigs: boolean;
  /** The app's own assistant engine can be used from this screen; native models are offered only when true. A phone watching
   *  a computer gets true if its engine is on: the session runs on the computer. */
  nativeSessions: boolean;
  /** ChatGPT account status is available. Separate from openExternal: only the host's own screen can finish browser sign-in. */
  chatgptAccount: boolean;
  /** The floating buddy window exists. */
  buddy: boolean;
  /** Alerts from the operating system when a chat finishes or needs the person (Settings → Notifications). The
   *  computer's own window only: the Android app has its own notifications and a browser gets none. */
  systemAlerts: boolean;
  /** This screen may change a project's files and records: copy a file into the folder, record a file the assistant
   *  made outside it. A screen watching a computer only reads. */
  projectWrites: boolean;
  /** Choose files and folders on the host's own disk: the system dialog in its window, the app's picker on a paired screen.
   *  False on a phone's own backend, which uses the phone's picker. */
  pickHostFiles: boolean;
  /** Search inside the CONTENTS of a project's files (the Files tab search box). */
  contentSearch: boolean;
  /** A running conversation on another device can be taken over from here ("live handoff"). */
  liveHandoff: boolean;
  /** The host keeps a numbered record of each session and publishes the shared lines (dividers, compaction spinner, prompt
   *  cards, queued messages), so this screen draws them and does not infer them. False only for an older computer. */
  sessionRecord: boolean;
  /** The assistant's Browser (panel, ask cards). A paired phone uses the computer's; its settings stay on the computer. */
  assistantBrowser: boolean;
  /** This screen belongs to the backend it talks to, so it may open made media's files and change the Read-aloud voice; a
   *  paired phone or browser may not. Separate from openInOs: Android can open a file but cannot show its folder. */
  mediaOwner: boolean;
  /** This screen's files are on a phone with no other way out, so it offers Share (Android's share sheet). The Android app
   *  on its own backend only. */
  shareFiles: boolean;
  /** This device can start other programs (Claude Code, terminal, git, shell, local models). False ONLY on the iPhone's own
   *  backend: iOS forbids it. Default TRUE, unlike the others: a silent host is older than the iPhone app, so it can.
   *  (Backend twin: headless/host-bridge.ts canRunPrograms.) */
  programs: boolean;
  /** Claude Code can run here: wherever programs can, and on an iPhone that can run "the box" (main/claude-box.ts, which has
   *  the backend twin canRunClaudeCode). Default TRUE like `programs`. */
  claudeCode: boolean;
  /** Backup & sync can work here. False ONLY on the iPhone backend: both need a separate program. Its own key, not `programs`,
   *  so bringing sync to iPhone later flips one value. Default TRUE like `programs`. */
  cloudSync: boolean;
  /** Pages are offered here (buttons, tabs, menu rows, /page-builder). False ONLY on the iPhone backend: App Store rule 2.5.2
   *  forbids apps generated inside an app. Office is not governed by this key. Default TRUE. */
  pages: boolean;
  /** A page may use the COMPUTER's files (`youcoded.files`, pages-finish step 2): a computer window, and a phone's browser
   *  watching it through YouCoded's own file chooser. FALSE on the Android app's own backend: its files are the phone's,
   *  which need Android's document permissions (card #203), so its pages say "Not available on the Android app yet". */
  pageFiles: boolean;
  /** Untrusted documents (pages, HTML previews) are served from their own walled-off address (`wall:open`, task 18). TRUE only in the
   *  computer's own window. FALSE for a phone's browser and the Android app until their transports exist (task 20): there a
   *  document keeps its in-page frame exactly as before. */
  wall: boolean;
  /** This device itself can back up to a cloud (GitHub, Google Drive, iCloud) and restore from it, so Settings shows that device's own restore controls. FALSE for a screen that only watches a computer, and on the iPhone app.
   *  WHY a key of its own beside `cloudSync`: `cloudSync` says the Backup & sync settings work here (a paired browser drives the computer's); "Restore from backup" must not show where pressing it can do nothing. */
  ownBackup: boolean;
}

/** What the computer's own window can do. The preload overrides `nativeSessions` from the YOUCODED_NATIVE kill switch. */
export const DESKTOP_WINDOW_CAPABILITIES: Capabilities = {
  nativeWindows: true,
  openInOs: true,
  openExternal: true,
  git: true,
  themePictures: true,
  themeRigs: true,
  nativeSessions: true,
  chatgptAccount: true,
  buddy: true,
  systemAlerts: true,
  projectWrites: true,
  pickHostFiles: true,
  contentSearch: true,
  liveHandoff: true,
  sessionRecord: true,
  assistantBrowser: true,
  mediaOwner: true,
  shareFiles: false,
  programs: true,
  claudeCode: true,
  cloudSync: true,
  ownBackup: true,
  pages: true,
  pageFiles: true,
  wall: true,
};

/** What a screen watching a computer can do. Also the CONSERVATIVE DEFAULT for a host that sends no capabilities: read and
 *  chat, nothing needing the computer's own machine. */
export const REMOTE_SCREEN_CAPABILITIES: Capabilities = {
  nativeWindows: false,
  openInOs: false,
  openExternal: false,
  git: false,
  themePictures: false,
  themeRigs: false,
  // FALSE on purpose: an older computer cannot run a native session for a phone; a current one says true in authOkMessage.
  nativeSessions: false,
  // Older hosts do not advertise account support. A current host overrides this in auth:ok.
  chatgptAccount: false,
  buddy: false,
  systemAlerts: false,
  projectWrites: false,
  pickHostFiles: false,
  contentSearch: false,
  liveHandoff: true,
  // FALSE on purpose: a host that sends none has no record, so the screen keeps inferring the lines itself.
  sessionRecord: false,
  assistantBrowser: false,
  mediaOwner: false,
  shareFiles: false,
  // TRUE on purpose (see the key): an older host is never an iPhone.
  programs: true,
  claudeCode: true,
  cloudSync: true,
  pages: true,
  // FALSE by default: an older computer has no pages:files. A current one says true in its handshake.
  pageFiles: false,
  wall: false,
  // FALSE on purpose: a screen watching a computer has no backup of its own, and a host that says nothing (an older one) has none to offer
  ownBackup: false,
};

/** The Android app's own page on the phone's backend. It owns that backend (remote-local.ts), so it gets a window's abilities
 *  except the desktop-only ones. Sent in the local handshake. */
export const ANDROID_LOCAL_CAPABILITIES: Capabilities = {
  nativeWindows: false,
  openInOs: false,
  openExternal: true,
  git: true,
  themePictures: true,
  themeRigs: false,
  nativeSessions: true,
  chatgptAccount: true,
  buddy: false,
  systemAlerts: false,
  projectWrites: true,
  pickHostFiles: false,
  contentSearch: true,
  liveHandoff: true,
  sessionRecord: true,
  assistantBrowser: false,
  mediaOwner: true,
  shareFiles: true,
  programs: true,
  claudeCode: true,
  cloudSync: true,
  ownBackup: true,
  pages: true,
  pageFiles: false,
  wall: false,
};

/** The iPhone app's own page: as Android, minus everything that is a separate program (`programs`). */
export const IOS_LOCAL_CAPABILITIES: Capabilities = {
  nativeWindows: false,
  openInOs: false,
  openExternal: true,
  git: false,
  themePictures: true,
  themeRigs: false,
  nativeSessions: true,
  chatgptAccount: true,
  buddy: false,
  systemAlerts: false,
  projectWrites: true,
  pickHostFiles: false,
  contentSearch: false,
  liveHandoff: true,
  sessionRecord: true,
  assistantBrowser: false,
  programs: false,
  // Raised to true in the handshake when this iPhone can run the box (remote-server.ts).
  claudeCode: false,
  // See the key's comment: git and rclone cannot start on an iPhone.
  cloudSync: false,
  ownBackup: false,
  pages: false,
  // Media making and Read-aloud voices are not offered on the iPhone backend.
  mediaOwner: false,
  shareFiles: false,
  pageFiles: false,
  wall: false,
};

const KEYS = Object.keys(REMOTE_SCREEN_CAPABILITIES) as Array<keyof Capabilities>;

/** Read a capabilities object that arrived over the wire (untrusted, possibly from an older or newer host).
 *  A key that is missing or the wrong type takes the conservative default; unknown keys are dropped. */
export function normalizeCapabilities(raw: unknown): Capabilities {
  const out: Record<string, unknown> = { ...REMOTE_SCREEN_CAPABILITIES };
  if (raw && typeof raw === 'object') {
    for (const k of KEYS) {
      const v = (raw as Record<string, unknown>)[k];
      if (typeof v === 'boolean') out[k] = v;
    }
  }
  return out as unknown as Capabilities;
}

/** The protocol version a handshake reported: a positive whole number, or 0 when the host sent none (an older host). */
export function normalizeProtocolVersion(raw: unknown): number {
  return typeof raw === 'number' && Number.isInteger(raw) && raw > 0 ? raw : 0;
}
