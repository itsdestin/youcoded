// YouCoded Pages: shared shapes. A page is a small app inside YouCoded, built in chat, shown in the live theme.

import type { PageCustomIcon } from './page-custom-icon';
export type { PageCustomIcon } from './page-custom-icon';

/** Where a page lives. Personal pages belong to the person; project pages
 *  belong to one project folder and say so on their card. Explicit, never
 *  inferred from the current session. */
export type PageHome =
  | { kind: 'personal' }
  | { kind: 'project'; path: string; name: string }
  // Office ships with the app: it lists, pins and opens like a page, but its body is the app's own view.
  | { kind: 'builtin' };

/** The named icon set a page picks from. A glyph, not an image: the pinned button is 16px and follows `currentColor`. */
export type PageIcon =
  | 'page' | 'timer' | 'notes' | 'paint' | 'chart' | 'calendar' | 'list' | 'game' | 'money'
  // Built-in pages only.
  | 'office';

/** The built-in Office page's id. Stable, so a pin syncs like any page's. */
export const OFFICE_PAGE_ID = 'builtin:office';

/** The built-in Office page as the pages list carries it (where the add-on is installed). Unpinned until pinned. */
export const OFFICE_PAGE_SUMMARY: PageSummary = {
  id: OFFICE_PAGE_ID, name: 'Office', description: 'Documents, spreadsheets and presentations.',
  icon: 'office', home: { kind: 'builtin' }, pinned: false, updatedAt: '2026-09-28T00:00:00Z', htmlStamp: 0,
};

// Connections: everything a page reaches outside its frame is listed here and approved once; anything unlisted is
// blocked. `lookup` sends look-ups only and blocks the rest; never word it "read-only" or "safe" for an outside service.
/** The word a service expects before a key in a header. */
export type KeyScheme = 'bearer' | 'token' | 'none';

export type PageAccess = 'lookup' | 'full';

export type PageConnection =
  /** YouCoded's own service, as the signed-in person. */
  | {
      id: string; kind: 'youcoded';
      /** Changes are allowed ONLY at these exact places (e.g. `/admin/analytics/website-campaigns`). No "change
       *  anything" form: the sign-in controls the whole account. */
      writePaths?: string[];
    }
  /** A service that takes a pasted key. The key lives in the app, never the page. */
  | {
      id: string; kind: 'key'; service: string; address: string; access: PageAccess;
      /** The page author's words on how to find the key. */
      keyHelp?: { steps: string[] };
      /** Where the service wants the key; main attaches it there. Default: the `Authorization` header. */
      keyIn?: 'header' | 'query';
      keyParam?: string;
      /** Absent: "Bearer" for an Authorization header, nothing for any other. */
      keyScheme?: KeyScheme;
    }
  /** Public information: an approved address, nothing secret. */
  | { id: string; kind: 'public'; address: string }
  /** The GitHub sign-in the app already holds. */
  | { id: string; kind: 'github'; access: PageAccess }
  /** The whole internet: its own blunt approval, never combined with a key or sign-in on the same page. */
  | { id: string; kind: 'open' }
  /** ONE device in the home or tailnet. The page SUGGESTS an address; what the person allows is what is used.
   *  Home and Tailscale addresses only (page-device-address.ts). Never combined with `open`. */
  | {
      id: string; kind: 'device'; service: string;
      /** `host` or `host:port`. Before approval: the page's suggestion. After:
       *  the address the person allowed, which may differ from the manifest. */
      address: string;
      access: PageAccess;
      /** False for a device that needs no key (most home devices do). */
      needsKey: boolean;
      keyHelp?: { steps: string[] };
      /** A path on the device where its key is made (Home Assistant:
       *  `/profile/security`). The key step offers a button that opens it in
       *  the browser, so the person does not have to find it. */
      keyPage?: string;
      keyIn?: 'header' | 'query';
      keyParam?: string;
      keyScheme?: KeyScheme;
      /** Sent BY THE APP before any page message on a socket, with `{{key}}` replaced, so a device that signs in over
       *  its socket gets the key without the page ever holding it (it cannot place the key in its own messages).
       *  Part of the approval fingerprint. */
      socketHello?: string;
      // The device profile (the four fields below): read from the approved manifest, never chosen by a page, and all
      // in the approval fingerprint.
      /** The reply TYPE that means "logged in" (Home Assistant: `auth_ok`). */
      socketReady?: string;
      /** The reply TYPE that means "wrong key" (`auth_invalid`). */
      socketAuthFailed?: string;
      /** Extra lower-case type prefixes refused on this device's socket, added
       *  to main's built-in floor. */
      socketDeny?: string[];
      /** How main plays a camera on the page's behalf. */
      videoProfile?: VideoProfile;
    }
  /** Bank balances through Plaid: the page asks the app (`youcoded.plaid`); main holds the keys and bank sign-ins
   *  (main/pages/plaid.ts). The key is saved per environment address, so sandbox and production never mix. */
  | { id: string; kind: 'plaid'; environment: PlaidEnvironment; keyHelp?: { steps: string[] } }
  /** `youcoded.startSession`: open the new-conversation window with the page's message. WHY its approval ignores the
   *  page's code: nothing is sent until the person presses Start, so a rebuilt page.html must not re-ask. */
  | { id: string; kind: 'session' }
  /** The person's chat list. `lookup` reads names, dates, tags, notes and state, and offers Resume after a click;
   *  `full` also sets tags, notes and pinned/complete (widening re-asks). Never what was said in a chat.
   *  `scope` is what the card says: every chat, named projects, or one tag. */
  | { id: string; kind: 'chats'; access: PageAccess; scope: PageChatScope }
  /** A program in the page's own folder, run with the person's full account access. Its approval follows the program
   *  file, not page.html: an edited program asks again. `file` never leaves the page's folder. */
  | { id: string; kind: 'program'; file: string };

/** Which chats a `chats` connection covers. */
export type PageChatScope = { all: true } | { projects: string[] } | { tag: string };

/** Longest message a page may put in the new-conversation window: a guard against a broken page. */
export const MAX_PAGE_SESSION_PROMPT = 20_000;

/** Characters a page's message may not carry: Unicode format characters (zero-width, bidi controls, soft hyphen…)
 *  and the tag block. They show nothing or reorder text in the composer yet reach the model. Refused, not stripped
 *  (cost: ZWJ emoji are refused too). Shared by page-theme.ts (as `.source`) and PageHost.tsx. */
export const PAGE_SESSION_HIDDEN_CHARS = /[\p{Cf}\u{E0000}-\u{E007F}]/u;

/** The plain reasons a page hears when startSession answers { ok: false }.
 *  Written for the page's author; the bootstrap and the host share them. */
export const PAGE_SESSION_REFUSED = {
  notAllowed: 'This page has not been allowed to start conversations.',
  badMessage: `The message is empty or longer than ${MAX_PAGE_SESSION_PROMPT.toLocaleString('en-US')} characters.`,
  hidden: 'The message contains hidden characters (such as zero-width or text-direction marks), so it was not passed on.',
  noClick: 'A conversation can only be started right after the person clicks on the page.',
  alreadyOpen: 'The new-conversation window is already open.',
  closed: 'The page was closed or changed before the window could open.',
} as const;

/** One chat as a page sees it. NEVER what was said. `id` is what `chats.resume(id)` and the change calls take. */
export interface PageChat {
  id: string;
  name: string;
  /** ISO time of the last message. */
  lastActive: string;
  /** ISO time the chat began, or null when the app does not know. */
  created: string | null;
  /** The tags on it, resolved from the app's tag list (a deleted tag is left out).
   *  `color` is the app's tag colour name (`tag-amber`); the page kit paints it as `var(--tag-amber)`. */
  tags: { id: string; name: string; color: string }[];
  note: string;
  /** The project folder, named as the app names it. Null when the chat has none. */
  project: { name: string; path: string } | null;
  /** The model it last used, as the Resume list shows it. Null when none is recorded. */
  model: string | null;
  /** The app's Priority mark ("pins to top"). */
  pinned: boolean;
  complete: boolean;
  /** The git branch the chat's folder was on at its last message. Null when not recorded. */
  branch: string | null;
  /** True while the chat is open in the app right now (on any window). */
  open: boolean;
}

/** What `youcoded.chats.*` answers. A refusal is a normal answer, never a throw. */
export type PageChatsAnswer<T = object> = ({ ok: true } & T) | { ok: false; reason: string };

/** The plain reasons a page hears when a chats call answers { ok: false }. */
export const PAGE_CHATS_REFUSED = {
  notAllowed: 'This page has not been allowed to see your chats.',
  notAllowedToChange: 'This page may look at your chats but has not been allowed to change them.',
  noClick: 'A chat can only be opened right after the person clicks on the page.',
  outOfScope: 'That chat is not one of the chats this page was allowed to use.',
  badRequest: 'The request was not understood.',
  unknownTag: 'That tag does not exist in the app.',
  noteTooLong: 'A note can be at most 8,000 characters.',
  unavailable: 'The list of chats could not be read.',
  closed: 'The page was closed or changed before the request finished.',
  cannotResume: 'That chat cannot be opened on this computer.',
} as const;

/** The most a page may hand a program on its input, in bytes. */
export const MAX_PAGE_PROGRAM_INPUT = 1_000_000;

/** What `youcoded.program.run` answers. A program that ran and failed is `ok: true` with a non-zero `exitCode`
 *  (stderr tail); `ok: false` is "it did not run to the end". */
export type PageProgramResult =
  | { ok: true; output: string; exitCode: number; stderr?: string }
  | { ok: false; reason: string };

/** The plain reasons for a program call the page itself refuses before asking main. */
export const PAGE_PROGRAM_REFUSED = {
  notAllowed: 'This page has not been allowed to run that program.',
  badRequest: 'The program name or its input was not valid.',
  unsupported: 'This window cannot run programs for a page.',
  closed: 'The page was closed or changed before the program finished.',
} as const;

export type PlaidEnvironment = 'sandbox' | 'production';
/** The saved-key address for a Plaid environment. */
export function plaidAddress(env: PlaidEnvironment): string { return `${env}.plaid.com`; }
export const PLAID_SERVICE = 'Plaid';

/** Which browser a bank sign-in opens in: some banks' login pages fail in one and work in another. */
export type PlaidBrowser = 'default' | 'firefox' | 'chrome';

/** What a page may ask Plaid for, through the app. */
export type PlaidRequest =
  | { op: 'status' }
  | { op: 'connect'; browser?: PlaidBrowser }
  /** Stop waiting for a bank sign-in (the person closed the browser tab). */
  | { op: 'cancel' }
  | { op: 'accounts'; live?: boolean }
  /** New, changed and removed purchases since the page's bookmark (Plaid's sync cursor). The page keeps it with what
   *  it saved, so a failed save just asks again. */
  | { op: 'transactions'; cursors?: Record<string, string> }
  | { op: 'reconnect'; itemId: string; browser?: PlaidBrowser }
  | { op: 'remove'; itemId: string };

/** A bank as Plaid describes it. `logo` is a data: PNG; `color` a #rrggbb. */
export interface PlaidInstitution { id: string; name: string; logo?: string; color?: string; url?: string }

export interface PlaidAccount {
  id: string; name: string; officialName?: string; mask?: string;
  type: string; subtype?: string;
  kind: 'checking' | 'savings' | 'investment' | 'credit' | 'loan' | 'other';
  /** Plaid's `current`: what is in the account, or what is owed on a card or loan. */
  balance: number;
  available?: number; limit?: number; currency?: string;
  /** Cards and loans, where the bank shares it (Plaid Liabilities). */
  liability?: {
    apr?: number; minimumPayment?: number; nextDue?: string;
    lastPaymentDate?: string; lastPaymentAmount?: number; isOverdue?: boolean;
  };
}

/** One connected bank. `error.reconnect` means "sign in to this bank again". */
export interface PlaidItemSummary {
  itemId: string;
  institution: PlaidInstitution;
  ok: boolean;
  error?: { code: string; message: string; reconnect: boolean };
  accounts: PlaidAccount[];
  /** Only on a `transactions` answer. */
  /** `history` is Plaid's transactions_update_status: HISTORICAL_UPDATE_COMPLETE once older purchases have all arrived. */
  transactions?: { added: PlaidTransaction[]; modified: PlaidTransaction[]; removed: string[]; cursor: string; history?: string };
}

/** One purchase or deposit, kept small because the page saves them. `amount` follows Plaid: positive is money out. */
export interface PlaidTransaction {
  id: string;
  /** The account's Plaid id. */
  account: string;
  date: string;
  amount: number;
  /** The merchant when Plaid knows it, else the bank's own description. */
  name: string;
  /** Plaid's category, e.g. FOOD_AND_DRINK / FOOD_AND_DRINK_RESTAURANT. */
  category?: string;
  detail?: string;
  pending?: boolean;
}

export type PlaidResult =
  | { ok: true; op: PlaidRequest['op']; items: PlaidItemSummary[] }
  | { ok: false; op: PlaidRequest['op']; code: string; message: string };

/** How main asks a device for camera video. `send` is a JSON template that
 *  may hold `{{offer}}` and `{{target}}` but never `{{key}}`; the other three
 *  are dotted paths into the device's replies. */
export interface VideoProfile {
  /** What a page may ask to watch. Must end with "." (the device's
   *  `domain.` form, e.g. `camera.`): one character or a bare word would
   *  widen "a camera" to "anything on the device". */
  targetPrefix: string;
  /** The path of the device's socket (default `/api/websocket`). Main opens
   *  its own connection there for a video, never one the page names. */
  socketPath?: string;
  send: string;
  answer: string;
  candidate: string;
  failed: string;
}

/** A connection as the person sees it on one page. */
export type PageConnectionStatus = PageConnection & {
  /** False for a line added since the last approval: the page pauses and that line is marked New. */
  approved: boolean;
  /** `key` and `device`: a key for this service is already saved. Keys are kept per service AND address. */
  savedKey?: boolean;
};

/** Freshness of a connected page, shown in the band. `at` is null before the first successful update. */
export interface PageRefreshState {
  at: string | null;
  failed: boolean;
}

/** A saved key with the pages using it. Identified by service AND address, matched byte for byte, so a second page
 *  cannot point your key at its own collector. */
export interface SavedPageKey {
  service: string;
  address: string;
  usedBy: { id: string; name: string }[];
}

/** What a page asked the app to fetch on its behalf. The page never holds the
 *  credential; main attaches it and redacts it from everything it returns. */
export interface PageFetchRequest {
  /** Absolute http(s) URL. A relative or protocol-relative URL is refused. */
  url: string;
  method?: string;
  /** Only Accept, Accept-Language and Content-Type survive. */
  headers?: Record<string, string>;
  body?: string;
  /** `picture` / `video`: answer as a `data:` link for <img> / <video>. Refused for anything that is not an image
   *  (or a `video/mp4` with `ftyp`, ≤4 MB, device only, one at a time), so it cannot carry other bytes past the
   *  text redaction. Default: text. */
  as?: 'text' | 'picture' | 'video';
  /** A one-shot socket exchange with an approved `device` that may make changes: the app opens ws(s):// to the SAME
   *  host and port, sends `socketHello` then `send`, collects `until` text messages (or close) and closes. `body` is
   *  a JSON array of them with the key removed. A hidden or closed page holds no socket. */
  socket?: { send: string[]; until: number; timeoutMs?: number };
}

type PageFetchRefusal =
  | 'not-approved'        // no connection covers that address, or it is not approved
  | 'method-not-allowed'  // a look-up connection was asked to send a change
  | 'too-many-requests'   // the page's own rate cap
  | 'bad-url'             // not an absolute http(s) URL
  | 'unsupported'         // this window cannot fetch for a page at all (Android, an older host)
  | 'network';            // the guard or the service refused; `message` says what

export type PageFetchResult =
  | { ok: true; status: number; headers: Record<string, string>; body: string }
  | { ok: false; reason: PageFetchRefusal; message: string };

/** Approving can fail for a reason the person must see (no keychain: the secrets store refuses, and NO approval is
 *  recorded). */
export type PageApproveResult =
  | { ok: true; pages: PageSummary[] }
  | { ok: false; message: string };

export interface PageSummary {
  /** `personal:<slug>` or `project:<project name>:<slug>`: the same on every device, so a synced pin matches. */
  id: string;
  name: string;
  /** One line, shown on the card under the name. */
  description: string;
  icon: PageIcon;
  /** Optional page-authored outline; the named icon remains the fallback. */
  customIcon?: PageCustomIcon;
  home: PageHome;
  /** Pinned pages get their own icon beside Projects. Per device. */
  pinned: boolean;
  /** ISO timestamp of the last change to the page's manifest or document. */
  updatedAt: string;
  /** Changes only when `page.html` is rewritten, so a data save never reloads the frame. Milliseconds. */
  htmlStamp: number;
  /** What the page reaches. Absent or empty: a page that reaches nothing. */
  connections?: PageConnectionStatus[];
  /** Present only for a connected page that has been approved. */
  refresh?: PageRefreshState;
  /** The page's code is not the approved code (its connections are). It still reaches only what was allowed. */
  codeChanged?: boolean;
}

/** A page's working version, ready to show. `html` is a complete document;
 *  the host injects the theme, the style kit and `data` before it is framed. */
export interface PageDocument extends PageSummary {
  html: string;
  /** The page's own saved data, folded; null when it has never saved. */
  data: unknown | null;
}

/** Largest `data.json` the host will write (checked in renderer and main); keeps a remote save short. */
export const MAX_PAGE_DATA_BYTES = 5_000_000;
export const PAGE_DATA_TOO_BIG = 'A page can keep at most 5 MB of saved data.';

/** Why a page could not be shown. Never invent a cause (docs/error-message-standards.md). */
export type PageLoadFailure =
  | { kind: 'missing'; message: string }
  | { kind: 'unreadable'; message: string };

// ── The live socket ──
/** `paused` is made by the host (window hidden), never by main. */
export type PageSocketState = 'connecting' | 'open' | 'reconnecting' | 'paused' | 'closed';
/** Every call names the page and the FRAME INSTANCE it came from; main also
 *  knows the caller (window or remote client) itself, so a socket is usable
 *  only by the frame that opened it. */
export interface PageSocketCall { page: string; frame: string; }
export type PageSocketOpenResult = { ok: true; socket: string } | { ok: false; message: string };
export type PageSocketCallResult = { ok: true } | { ok: false; message: string };
/** Pushed by main to the owner only. `socket` is main's id for it. */
export type PageSocketEvent =
  | { socket: string; kind: 'state'; state: PageSocketState; why?: string }
  | { socket: string; kind: 'messages'; texts: string[] }
  // Camera video. `socket` is main's id for the VIDEO; only the device's filtered, redacted answer is passed on.
  | { socket: string; kind: 'video-answer'; answer: string }
  | { socket: string; kind: 'video-candidate'; candidate: string }
  | { socket: string; kind: 'video-stopped'; why: string };
/** The page socket and video channels (pinned equal to the contract's by tests/ipc-channels.test.ts). */
export const PAGE_SOCKET_CHANNELS = {
  open: 'pages:socket-open', send: 'pages:socket-send', close: 'pages:socket-close',
  ping: 'pages:socket-ping', event: 'pages:socket-event',
} as const;

/** Camera video: the host asks main to start / stop / keep alive one video.
 *  Events come back on the same push channel as the live socket. */
export type PageVideoStartRequest = PageSocketCall & { connection: string; target: string; offer: string };
export type PageVideoCall = PageSocketCall & { video: string };
export type PageVideoStartResult = { ok: true; video: string } | { ok: false; message: string };
export const PAGE_VIDEO_CHANNELS = { start: 'pages:video-start', stop: 'pages:video-stop', ping: 'pages:video-ping' } as const;

/** How old the edit being saved is (an age, because devices' clocks differ) and the `savedAt` of this
 *  caller's own last write. The latest edit wins. */
export interface PageEdit { ageMs: number; after?: string }
export type PageSaveResult =
  | { ok: true; savedAt?: string }
  /** `final`: retrying cannot help. `gone`: the page was not found on this look. `superseded`: the file is newer. */
  | { ok: false; message: string; final?: boolean; gone?: boolean; superseded?: boolean };

export interface PagesBridge {
  list: () => Promise<PageSummary[]>;
  get: (id: string) => Promise<{ ok: true; page: PageDocument } | { ok: false; failure: PageLoadFailure }>;
  setPinned: (id: string, pinned: boolean) => Promise<PageSummary[]>;
  /** Writes the page's own data beside it (`data.json`, later save wins).
   *  Refused over MAX_PAGE_DATA_BYTES or for an unknown page; `final` means retrying cannot help. */
  setData: (id: string, data: unknown, edit?: PageEdit) => Promise<PageSaveResult>;
  /** Fires with the fresh list whenever a page is added, rewritten, renamed,
   *  pinned or removed — on this device or arriving by sync. Returns the
   *  unsubscribe. */
  onChanged: (cb: (pages: PageSummary[]) => void) => () => void;
  // Connections.
  /** Approves every unapproved line. `keys` carries a pasted key per `key` or
   *  `device` connection id, or 'saved' to use the one already kept.
   *  `addresses` carries the address the person allowed per `device` id; main
   *  re-checks it is a home address before recording anything. */
  approve?: (id: string, keys: Record<string, string>, addresses?: Record<string, string>) => Promise<PageApproveResult>;
  /** Stops future use of one connection; the page asks again next time. */
  removeConnection?: (id: string, connectionId: string) => Promise<PageSummary[]>;
  /** Fetch fresh information now (the band's refresh button). */
  refresh?: (id: string) => Promise<PageSummary[]>;
  savedKeys?: () => Promise<SavedPageKey[]>;
  /** Both parts, because a key is identified by service AND address. */
  deleteSavedKey?: (service: string, address: string) => Promise<SavedPageKey[]>;
  /** The one door out of a page. Main checks it against the approvals on disk. */
  fetch?: (id: string, req: PageFetchRequest) => Promise<PageFetchResult>;
  /** Plaid on the page's behalf (main/pages/plaid.ts). Desktop only. */
  plaid?: (id: string, req: PlaidRequest) => Promise<PlaidResult>;
  /** Run a program in the page's folder. Main checks an approved `program` line and that the file is the approved
   *  one. Desktop only. */
  runProgram?: (id: string, file: string, input: string) => Promise<PageProgramResult>;
  /** Stop every program this window started for the page (closing or switching the page). */
  stopPrograms?: (id: string) => Promise<{ ok: true }>;
  /** The live socket (platform tooling). Absent where a window cannot hold one. */
  socketOpen?: (req: PageSocketCall & { url: string }) => Promise<PageSocketOpenResult>;
  socketSend?: (req: PageSocketCall & { socket: string; text: string }) => Promise<PageSocketCallResult>;
  socketClose?: (req: PageSocketCall & { socket: string }) => Promise<PageSocketCallResult>;
  /** The lease: main closes a socket that has not been pinged for 60 s. */
  socketPing?: (req: PageSocketCall & { socket: string }) => Promise<PageSocketCallResult>;
  onSocketEvent?: (cb: (e: PageSocketEvent) => void) => () => void;
  /** Camera video played by the app (platform tooling). */
  videoStart?: (req: PageVideoStartRequest) => Promise<PageVideoStartResult>;
  videoStop?: (req: PageVideoCall) => Promise<PageSocketCallResult>;
  videoPing?: (req: PageVideoCall) => Promise<PageSocketCallResult>;
  /** Tests only: a pretend peer connection and picture source for the host
   *  code to run against. Real bridges never set it. */
  videoPlayback?: object;
}

/** Pinned pages shown in the header; small because packSessions() competes for that width. */
export const MAX_PINNED_PAGES = 4;
