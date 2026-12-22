// capabilities.ts — what a screen can do, written ONCE, read by every screen and by both hosts.
//
// WHY (2026-10-01 one-core R4-1, seam S7): the screens used to ask "am I on Android? am I in remote mode?" and guess
// from the answer what the screen could do (open a file in the computer's own apps, tear a session into a window,
// read the terminal text...). Each guess was written separately at every call site, and a new kind of screen (a phone
// browser, an Android app paired to a computer) meant revisiting every one. Now the HOST says what the screen it serves
// can do, once, in the handshake (`auth:ok`), and the desktop window reads the same object locally from its preload.
// A screen asks `capabilities.openInOs`, never "am I Android".
//
// Keep this file DATA ONLY (no imports, literal values): scripts/generate-preload-channels.mjs copies
// PROTOCOL_VERSION and DESKTOP_WINDOW_CAPABILITIES into preload.ts, because Electron's sandboxed preload cannot import
// another module.

/** The version of the handshake and message shapes between a screen and its host. Bump it when a message changes in a
 *  way an older screen or host would misread; a screen never refuses a host over it (it falls back to
 *  REMOTE_SCREEN_CAPABILITIES), but it lets a future screen say "update the other side". */
export const PROTOCOL_VERSION = 1;

export interface Capabilities {
  /** More than one window of its own: tear a session out, drag it between windows, window caption buttons. */
  nativeWindows: boolean;
  /** Open a file or folder in the computer's own apps, or show it in the file manager (shell.openPath / showItemInFolder). */
  openInOs: boolean;
  /** Open a web address in the computer's own browser (shell.openExternal), for sign-in flows that tell the person to
   *  "go to this address". A screen without it shows the address to copy instead. */
  openExternal: boolean;
  /** Git status and review for a file (the git channels answer only on the computer's own windows). */
  git: boolean;
  /** Theme pictures that live on this device load (theme-asset:// URLs: wallpapers, mascot pictures). */
  themePictures: boolean;
  /** Animated theme mascots (rigs) draw inline. They fetch theme-asset:// files at draw time. */
  themeRigs: boolean;
  /** How the terminal receives its bytes: 'text' = pty:output strings (what a computer sends to a window or a phone),
   *  'raw-bytes' = pty:raw-bytes (the old Kotlin Android runtime; no host sends it since the 2026-10-14 rebuild, when the
   *  Android app began running this backend and receiving 'text'). Waiting for the wrong one draws a blank terminal. */
  terminalTransport: 'text' | 'raw-bytes';
  /** The terminal's screen text can be read on this device (the "is Claude stuck?" check). A screen watching a
   *  computer has no buffer of its own; the computer reports attention instead. */
  terminalScreenRead: boolean;
  /** The app's own assistant engine (native sessions, local models, provider keys) can be started and used from this screen.
   *  A model picker offers native models only when this is true. A phone watching a computer gets true from a computer with the
   *  engine on (one-core R6-1): the session runs on the computer, the phone only drives it. */
  nativeSessions: boolean;
  /** ChatGPT account status is available on the backend. WHY separate from openExternal:
   *  remote clients can see the host's account, but only its own screen can finish browser sign-in. */
  chatgptAccount: boolean;
  /** The floating buddy window exists. */
  buddy: boolean;
  /** This screen may change a project's files and records: copy a file into the folder, record a file the assistant
   *  made outside it. A screen watching a computer only reads. */
  projectWrites: boolean;
  /** Search inside the CONTENTS of a project's files (the Files tab search box). */
  contentSearch: boolean;
  /** A running conversation on another device can be taken over from here ("live handoff"). */
  liveHandoff: boolean;
  /** The host keeps a numbered record of each session and publishes the shared lines (a model-switch or "Conversation
   *  cleared" divider, the compaction spinner, a prompt card, the messages queued on the computer) as events, so this screen
   *  draws them from the record and does NOT infer them itself (one-core R5-4a). False only for a screen whose host sends no
   *  record (an older computer): there the screen keeps drawing what it infers. */
  sessionRecord: boolean;
  /** The Browser (the assistant's own web browser, 2026-10-13): its panel, ask cards and Settings section. Only the
   *  computer's own window — the browser runs there, and its live picture and controls are not sent to phones in this
   *  release (spec docs/archive/specs/2026-10-13-assistant-browser-design.md §3). */
  assistantBrowser: boolean;
  /** This screen belongs to the backend it talks to (the computer's own window, or the Android app on its own phone backend), so it may open the files
   *  made media lives in and change the Read-aloud voice setting. A paired phone or remote browser is a visitor: it sees the media but its
   *  Open button, voice card and recordings are not offered (card 267 task 11, design §11). Separate from openInOs: the Android app can open a
   *  made file in the phone's viewer but cannot show a folder, because the Files app cannot see the app's private storage. */
  mediaOwner: boolean;
  /** This device can start other programs: Claude Code sessions, the terminal, git, shell commands, local models.
   *  False ONLY on the iPhone app's own backend (2026-11-25, card #89): iOS forbids an app from starting any program,
   *  so the assistant there is the app's own engine with its file tools, and anything that is "run a program" is not
   *  offered. WHY the default is TRUE, unlike every other key here: a host that says nothing is older than the iPhone
   *  app, so it is a computer or an Android phone, and both can. (Backend twin: headless/host-bridge.ts canRunPrograms.) */
  programs: boolean;
  /** Claude Code can run on this device. True wherever programs can be started, and ALSO on an iPhone whose iOS can
   *  run "the box" (card #89: the real Claude Code inside a small Linux computer in a hidden page; main/claude-box.ts).
   *  Everything else that needs a program (git, the terminal, local models) still asks `programs`. Default TRUE for
   *  the same reason as `programs`. (Backend twin: claude-box.ts canRunClaudeCode.) */
  claudeCode: boolean;
  /** Backup & sync can work here: cross-device sync (git to GitHub) and extra backups (rclone to Google Drive).
   *  False ONLY on the iPhone app's own backend (2026-12-12, card #352): both need a separate program, which iOS
   *  forbids (`programs`), so every option in Backup & sync was a dead end there — GitHub's asked the person to
   *  install a computer tool. Destin: "we can hide github for now". Its own key, not `programs`, so bringing sync
   *  to iPhone later (card #352: inside the box, or via Mesh) flips one value. Default TRUE like `programs`: an
   *  older host is never an iPhone, and a phone watching a computer sees the COMPUTER's sync. */
  cloudSync: boolean;
  /** Pages (small apps the assistant builds) are offered here: the Pages buttons, tabs, menu rows and the
   *  /page-builder skill. False ONLY on the iPhone app's own backend (Destin, 2026-12-13: "hide pages for now but
   *  clearly record intention to bring it back"): Apple blocked app updates in 2026 under rule 2.5.2 for showing
   *  apps they generate inside themselves, which is what Pages do, so the first App Store version leaves them out.
   *  Bringing them back is card #90 and flips this one value. Office is a page too but is NOT governed by this key
   *  (it has its own checks), so the page screen itself stays. Default TRUE: an older host is never an iPhone. */
  pages: boolean;
}

/** What the computer's own window can do. The preload copies this and overrides `nativeSessions` from the
 *  YOUCODED_NATIVE kill switch (the only part that varies per run). */
export const DESKTOP_WINDOW_CAPABILITIES: Capabilities = {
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
  mediaOwner: true,
  programs: true,
  claudeCode: true,
  cloudSync: true,
  pages: true,
};

/** What a screen watching a computer over the network can do (a phone's browser, or the Android app paired to a
 *  computer). Also the CONSERVATIVE DEFAULT: a screen that hears nothing from its host (an older computer that sends no
 *  capabilities) assumes only what is true of every screen — it can read and chat, and nothing that needs the
 *  computer's own machine. */
export const REMOTE_SCREEN_CAPABILITIES: Capabilities = {
  nativeWindows: false,
  openInOs: false,
  openExternal: false,
  git: false,
  themePictures: false,
  themeRigs: false,
  terminalTransport: 'text',
  terminalScreenRead: false,
  // FALSE on purpose, like sessionRecord: a computer older than R6-1 says nothing and cannot run a native session for a phone. A
  // current host says true in its handshake (remote-server.ts authOkMessage), never by this default.
  nativeSessions: false,
  // Older hosts do not advertise account support. A current host overrides this in auth:ok.
  chatgptAccount: false,
  buddy: false,
  projectWrites: false,
  contentSearch: false,
  liveHandoff: true,
  // FALSE on purpose: a host that sends no `sessionRecord` (a computer older than the record) has none, so the screen keeps inferring the
  // lines itself. A host WITH a record says true explicitly in its handshake (remote-server.ts), never by this default (review fix, R5-4a F3).
  sessionRecord: false,
  assistantBrowser: false,
  mediaOwner: false,
  // TRUE on purpose (see the key's comment): an older host is never an iPhone.
  programs: true,
  claudeCode: true,
  cloudSync: true,
  pages: true,
};

/** What the Android app's own page can do on the phone's own backend (not paired to a computer).
 *  WHY these values (2026-10-14, Android clean rebuild): the phone runs the desktop backend itself, and the app's page is
 *  that backend's owner (remote-local.ts), so it gets a window's abilities except what needs a desktop: no extra windows,
 *  no OS file manager, no buddy, no built-in Browser. Links open through the app (host-bridge.ts); git and ripgrep are
 *  bundled. Sent in the local handshake (remote-server.ts authOkMessage). */
export const ANDROID_LOCAL_CAPABILITIES: Capabilities = {
  nativeWindows: false,
  openInOs: false,
  openExternal: true,
  git: true,
  themePictures: true,
  themeRigs: false,
  terminalTransport: 'text',
  terminalScreenRead: true,
  nativeSessions: true,
  chatgptAccount: true,
  buddy: false,
  projectWrites: true,
  contentSearch: true,
  liveHandoff: true,
  sessionRecord: true,
  assistantBrowser: false,
  mediaOwner: true,
  programs: true,
  claudeCode: true,
  cloudSync: true,
  pages: true,
};

/** What the iPhone app's own page can do on the phone's own backend (not paired to a computer).
 *  WHY these values (2026-11-25, card #89): the same backend as Android, minus everything that is a separate program
 *  (`programs`): no git, no terminal to read, no ripgrep for searching inside files. Sent in the local handshake
 *  (remote-server.ts authOkMessage) when the host app says it is an iPhone. */
export const IOS_LOCAL_CAPABILITIES: Capabilities = {
  nativeWindows: false,
  openInOs: false,
  openExternal: true,
  git: false,
  themePictures: true,
  themeRigs: false,
  terminalTransport: 'text',
  terminalScreenRead: false,
  nativeSessions: true,
  chatgptAccount: true,
  buddy: false,
  projectWrites: true,
  contentSearch: false,
  liveHandoff: true,
  sessionRecord: true,
  assistantBrowser: false,
  programs: false,
  // Raised to true in the handshake when this iPhone can run the box (remote-server.ts).
  claudeCode: false,
  // See the key's comment: git and rclone cannot start on an iPhone.
  cloudSync: false,
  pages: false,
  // WHY false: media making and Read-aloud voice files are not offered on the iPhone backend (no utility-process sherpa there).
  mediaOwner: false,
};

const KEYS = Object.keys(REMOTE_SCREEN_CAPABILITIES) as Array<keyof Capabilities>;

/** Read a capabilities object that arrived over the wire (untrusted, possibly from an older or newer host).
 *  A key that is missing or the wrong type takes the conservative default; unknown keys are dropped. */
export function normalizeCapabilities(raw: unknown): Capabilities {
  const out: Record<string, unknown> = { ...REMOTE_SCREEN_CAPABILITIES };
  if (raw && typeof raw === 'object') {
    for (const k of KEYS) {
      const v = (raw as Record<string, unknown>)[k];
      if (k === 'terminalTransport' ? (v === 'text' || v === 'raw-bytes') : typeof v === 'boolean') out[k] = v;
    }
  }
  return out as unknown as Capabilities;
}

/** The protocol version a handshake reported: a positive whole number, or 0 when the host sent none (an older host). */
export function normalizeProtocolVersion(raw: unknown): number {
  return typeof raw === 'number' && Number.isInteger(raw) && raw > 0 ? raw : 0;
}
