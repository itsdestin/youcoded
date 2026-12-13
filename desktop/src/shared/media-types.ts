// media-types.ts — what the media money card (`session:live` fact `media-ask`) and the media:* channels carry
// (card 267, design §4, §8, §11). Types only: nothing here runs, and the renderer reads them (task 6).
//
// WHY the fact carries only DISPLAY data: main keeps the real estimate, the offered makers and the offered
// limits next to the ask (main/media/ask.ts) and ignores any price or list a renderer sends back, so a
// compromised or stale screen can never approve a price it was not shown.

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
  edit?: { name: string; mediaId?: string };
  limit?: { spentUsd: number; limitUsd: number; options: number[] };
  at: number;
}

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
  madeAt?: string;
  width?: number;
  height?: number;
  mime?: string;
  /** false = made on another computer or deleted since: the screen shows the "not on this computer" box. */
  onThisComputer: boolean;
  sizeBytes?: number;
}
export type MediaInfoResult = { ok: true; info: MediaInfo } | { ok: false; error: string };
export type MediaReadResult = { ok: true; mime: string; base64: string; sizeBytes: number } | { ok: false; error: string };

export type MediaFileActionResult = { ok: true; canceled?: boolean } | { ok: false; error: string };

// ---- The outcome line (card 267, G4) -------------------------------------------------------------------------------------
// EVERY media tool result ends with one machine line, after the human sentence the model reads (the Full Auto sentence alone is exempt: it is
// returned verbatim). The chat classifies a media call ONLY from this line, never by matching sentences:
//
//   [media kind=<kind> charged=<none|maybe|yes> id=<m_…> service=<google|openai|openrouter> charge=<ch_…> billing=<service> verify=<service>]
//
// Keys are space separated key=value with values of [A-Za-z0-9_-]; `kind` and `charged` are always there, the rest only when they apply.
//   kind     picture | refused | busy | out-of-credit | not-set-up | unknown | declined | stopped | other   (other = nothing for the chat to draw)
//   charged  none = certainly no money moved; maybe = the request left and the service did not say; yes = a picture was made and paid for
//   id       the made picture's media id (kind=picture)
//   service  the paying service (for "check your <service> account")
//   charge   the ledger charge id (when charged=maybe), so Clear can remove it from the total
//   billing  out-of-credit: whose billing page the chat may offer (the renderer owns the allow-listed address)
//   verify   not-set-up: whose verification page the chat may offer (same rule)
// It is always the LAST line, and only a last line is read, so a sentence a service sends back cannot forge one. Format/parse: shared/media-outcome.ts.
export const MEDIA_OUTCOME_KINDS = ['picture', 'refused', 'busy', 'out-of-credit', 'not-set-up', 'unknown', 'declined', 'stopped', 'other'] as const;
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
  'media:answer': { request: MediaAnswerRequest; response: MediaAnswerResult };
  'media:info': { request: { sessionId: string; mediaId: string }; response: MediaInfoResult };
  'media:read': { request: { sessionId: string; mediaId: string }; response: MediaReadResult };
  // WHY every one takes ids and never a path: main resolves the path from its own ledger, so a window can never make main open or copy another file.
  'media:open-file': { request: { sessionId: string; mediaId: string }; response: MediaFileActionResult };
  'media:reveal-file': { request: { sessionId: string; mediaId: string }; response: MediaFileActionResult };
  /** Opens the computer's save dialog and copies the made file there; `canceled` = the person closed the dialog. */
  'media:save-as': { request: { sessionId: string; mediaId: string }; response: MediaFileActionResult };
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
}
