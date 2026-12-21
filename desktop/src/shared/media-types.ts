// media-types.ts — what the media money card (`session:live` fact `media-ask`) and the media:* channels carry
// (card 267, design §4, §8, §11). Types only: nothing here runs, and the renderer reads them (task 6).
//
// WHY the fact carries only DISPLAY data: main keeps the real estimate, the offered makers and the offered
// limits next to the ask (main/media/ask.ts) and ignores any price or list a renderer sends back, so a
// compromised or stale screen can never approve a price it was not shown.

import type { ReadAloudSettings } from './tts-types';
type MediaKindName = 'picture' | 'sound' | 'video';

/** One maker on the card's list. `priceUsd` is main's estimate for THIS maker (the ceiling when unknown). */
export interface MediaAskMaker {
  id: string;
  label: string;
  priceUsd: number;
  /** false = "price unknown": the card says so and never shows a number as if it were real. */
  priceKnown: boolean;
  /** true = show "about $x" (token-based prices, every edit). */
  approximate: boolean;
  /** The service that is paid, as a person says it: "Google", "OpenAI", "OpenRouter". The card shows "<label> · <service> · <price>" and says "charged to your <service> account". */
  service: string;
  /** Names the paying account only when more than one account of that service exists. */
  accountLabel?: string;
}

/**
 * The card a chat is waiting on. `kind`:
 *  - approve: the money card (maker list, price, shape, Decline / Allow for this chat / Approve);
 *  - limit: the chat's spending limit was reached; `limit.options` are the new limits offered;
 *  - no-provider / chatgpt-only: nothing to approve (a notice with a button to Cloud providers), shown once.
 */
export interface MediaAskFact {
  id: string;
  kind: 'approve' | 'limit' | 'no-provider' | 'chatgpt-only';
  media: MediaKindName;
  /** What was asked for, shortened. */
  prompt: string;
  makers?: MediaAskMaker[];
  makerId?: string;
  /** "square", "wide"... the shape the assistant picked (D-shape). */
  shape?: string;
  /** The picture being edited, so the card can show a small copy (S-edit). WHY a media id and never a path: a window is never handed a file path;
   *  main records the source in its file index and the card loads the thumbnail with media:read like any made picture. */
  edit?: { name: string; mediaId?: string;
    /** Set only when the picture is from outside the chat's project (or the project is unknown): the card names its folder and offers no Allow for this chat. */
    outside?: boolean; folder?: string };
  limit?: { spentUsd: number; limitUsd: number; options: number[] };
  at: number;
}
/** Is the assistant stopped on this card? A price or a limit holds the work until it is answered. WHY not the other two kinds: "no maker" and "ChatGPT only"
 *  are notices, the assistant has already carried on, so they must not turn a chat red or sound (rule R-5: red for anything that stops the work). */
export const mediaAskWaits = (ask: Pick<MediaAskFact, 'kind'> | null | undefined): boolean => ask?.kind === 'approve' || ask?.kind === 'limit';

/** What a screen sends back. Main validates every field against what it stored with the ask. */
export interface MediaAnswerRequest {
  askId: string;
  choice: 'approve' | 'allow-chat' | 'decline';
  /** A maker id from the card's own list. */
  maker?: string;
  /** For the limit card: one of the limits it offered. */
  newLimit?: number;
}
export type MediaAnswerResult = { ok: true } | { ok: false; error: string };

interface MediaInfo {
  mediaId: string;
  kind: string;
  name: string;
  maker?: string;
  costUsd?: number;
  costComputed?: boolean;
  /** Sound: the price rests on a guess (an audio rate nobody published), so the box says "about". */
  costApproximate?: boolean;
  madeAt?: string;
  width?: number;
  height?: number;
  mime?: string;
  /** false = made on another computer or deleted since: the screen shows the "not on this computer" box. */
  onThisComputer: boolean;
  sizeBytes?: number;
  /** Video only: the length, and what became of its job when the file is not (yet) here. See MediaJobFact. */
  durationSec?: number;
  jobState?: MediaJobState;
  jobReason?: MediaJobReason;
  /** Video only, unconfirmed: the ledger charge Clear removes from the total. */
  chargeId?: string;
  service?: MediaServiceKey;
  /** Video only, failed: what the service said, redacted. */
  jobDetail?: string;
}
export type MediaInfoResult = { ok: true; info: MediaInfo } | { ok: false; error: string };
/** The bytes as they are, on every door (nothing is turned into a 53 MB text in main). `base64` arrives in their place only where the page or the
 *  computer is too old for a binary frame (remote-server's `respond`). Exactly one of the two is present. */
export type MediaReadResult = { ok: true; mime: string; sizeBytes: number; bytes?: Uint8Array; base64?: string } | { ok: false; error: string };

export type MediaFileActionResult = { ok: true; canceled?: boolean } | { ok: false; error: string };

/** A recording the composer made (card 267 task 10): where main saved it, what it is called and how long it plays. */
export type RecordingSaveResult = { ok: true; path: string; name: string; durationSec: number } | { ok: false; error: string };

// ---- Video jobs (card 267 task 7, design §6, §8) ------------------------------------------------------------------------
// A video takes minutes. The tool call returns at once with a media id; the job then lives in main's poller (main/media/jobs.ts) and is told to the
// chat as the `media-jobs` session fact (one list per chat), so every window and a phone draw the same job card.
//   making       the service is still working (the approved "Making your video" line with Stop)
//   done         the file is saved: the chat then asks media:info for the small finished card
//   failed       the service said it failed, was cancelled or expired (the charge stays counted as "may have been charged", design §6)
//   unconfirmed  no verdict came (the wait ran out, the service stopped answering, or Stop was pressed): "may have been charged"
export type MediaJobState = 'making' | 'done' | 'failed' | 'unconfirmed';
/** Why a job ended without a video. The words for each live in the renderer. */
export type MediaJobReason = 'failed' | 'cancelled' | 'expired' | 'timed-out' | 'lost' | 'stopped' | 'download';
export interface MediaJobFact {
  mediaId: string;
  state: MediaJobState;
  /** 0 to 1, when the service reports it. */
  progress?: number;
  /** Seconds left, worked out from the progress so far. Absent = say nothing about time. */
  etaSec?: number;
  reason?: MediaJobReason;
  /** What the service said (failed/cancelled/expired), redacted; goes under Details, never in the headline. */
  detail?: string;
  /** unconfirmed/failed: the ledger charge Clear removes from the total. */
  chargeId?: string;
  service?: MediaServiceKey;
}

// ---- The outcome line (card 267, G4) -------------------------------------------------------------------------------------
// EVERY media tool result ends with one machine line, after the human sentence the model reads (the Full Auto sentence alone is exempt: it is
// returned verbatim). The chat classifies a media call ONLY from this line, never by matching sentences:
//
//   [media kind=<kind> charged=<none|maybe|yes> id=<m_…> service=<google|openai|openrouter> charge=<ch_…> billing=<service> verify=<service>]
//
// Keys are space separated key=value with values of [A-Za-z0-9_-]; `kind` and `charged` are always there, the rest only when they apply.
//   kind     picture | sound | video | refused | busy | out-of-credit | not-set-up | unknown | declined | stopped | other   (other = nothing for the chat to draw)
//   charged  none = certainly no money moved; maybe = the request left and the service did not say; yes = a picture was made and paid for
//   id       the made picture's or sound's media id (kind=picture, kind=sound), or the video job's media id (kind=video: the job card, then the finished card, is drawn from it)
//   service  the paying service (for "check your <service> account")
//   charge   the ledger charge id (when charged=maybe), so Clear can remove it from the total
//   billing  out-of-credit: whose billing page the chat may offer (the renderer owns the allow-listed address)
//   verify   not-set-up: whose verification page the chat may offer (same rule)
// It is always the LAST line, and only a last line is read, so a sentence a service sends back cannot forge one. Format/parse: shared/media-outcome.ts.
export const MEDIA_OUTCOME_KINDS = ['picture', 'sound', 'video', 'refused', 'busy', 'out-of-credit', 'not-set-up', 'unknown', 'declined', 'stopped', 'other'] as const;
export type MediaOutcomeKind = (typeof MEDIA_OUTCOME_KINDS)[number];
export const MEDIA_SERVICES = ['google', 'openai', 'openrouter'] as const;
export type MediaServiceKey = (typeof MEDIA_SERVICES)[number];
export interface MediaOutcomeLine {
  kind: MediaOutcomeKind;
  charged: 'none' | 'maybe' | 'yes';
  id?: string;
  service?: MediaServiceKey;
  charge?: string;
  billing?: MediaServiceKey;
  verify?: MediaServiceKey;
}

export interface MediaChannelTypes {
  /** The Read aloud voice setting (computer and the Android app only: a paired phone cannot change the computer's settings). */
  'media:prefs-get': { request: void; response: { readAloud: ReadAloudSettings } };
  'media:prefs-set': { request: { readAloud: Partial<ReadAloudSettings> }; response: { readAloud: ReadAloudSettings } };
  'media:answer': { request: MediaAnswerRequest; response: MediaAnswerResult };
  'media:info': { request: { sessionId: string; mediaId: string }; response: MediaInfoResult };
  'media:read': { request: { sessionId: string; mediaId: string }; response: MediaReadResult };
  // WHY every one takes ids and never a path: main resolves the path from its own ledger, so a window can never make main open or copy another file.
  'media:open-file': { request: { sessionId: string; mediaId: string }; response: MediaFileActionResult };
  'media:reveal-file': { request: { sessionId: string; mediaId: string }; response: MediaFileActionResult };
  /** Opens the computer's save dialog and copies the made file there; `canceled` = the person closed the dialog. */
  'media:save-as': { request: { sessionId: string; mediaId: string }; response: MediaFileActionResult };
  /** Stop on a video being made: the chat stops watching it; the charge becomes "may have been charged" (nothing can be recalled from the service). */
  'media:stop-video': { request: { sessionId: string; mediaId: string }; response: MediaFileActionResult };
  /** Saves a recording (a 16 kHz mono 16-bit WAV) in the app's own folder: `wav` from a computer window, `wavBase64` from the Android app's page, whose socket carries text. Computer and the Android app only: a paired phone has no
   *  microphone on this computer's behalf, so it is refused there and the menu item is not drawn. */
  'recording:save': { request: { sessionId: string; wav?: Uint8Array; wavBase64?: string }; response: RecordingSaveResult };
  /** Removes a recording the composer made and then took out of the message box (only the recorder's own file in this chat's folder). Same policy as recording:save. */
  'recording:delete': { request: { sessionId: string; path: string }; response: { ok: boolean } };
  /** Removes a "may have been charged" charge from this chat's total. */
  'media:clear-unconfirmed': { request: { sessionId: string; chargeId: string }; response: MediaFileActionResult };
}

/** window.claude.media (desktop, Android and a paired phone share the shape). */
export interface MediaBridge {
  answer: (req: MediaAnswerRequest) => Promise<MediaAnswerResult>;
  info: (sessionId: string, mediaId: string) => Promise<MediaInfoResult>;
  read: (sessionId: string, mediaId: string) => Promise<MediaReadResult>;
  openFile: (sessionId: string, mediaId: string) => Promise<MediaFileActionResult>;
  revealFile: (sessionId: string, mediaId: string) => Promise<MediaFileActionResult>;
  saveAs: (sessionId: string, mediaId: string) => Promise<MediaFileActionResult>;
  clearUnconfirmed: (sessionId: string, chargeId: string) => Promise<MediaFileActionResult>;
  stopVideo: (sessionId: string, mediaId: string) => Promise<MediaFileActionResult>;
  /** Recordings (task 10). `recordingAvailable` is false on a paired phone or a remote browser, where the mic menu has no Attach a recording. */
  saveRecording: (sessionId: string, wav: Uint8Array) => Promise<RecordingSaveResult>;
  deleteRecording: (sessionId: string, path: string) => Promise<{ ok: boolean }>;
  recordingAvailable: boolean;
  prefsGet: () => Promise<{ readAloud: ReadAloudSettings }>;
  prefsSet: (patch: Partial<ReadAloudSettings>) => Promise<{ readAloud: ReadAloudSettings }>;
}
