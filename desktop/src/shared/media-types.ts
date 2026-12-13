// media-types.ts — what the media money card (`session:live` fact `media-ask`) and the media:* channels carry
// (card 267, design §4, §8, §11). Types only: nothing here runs, and the renderer reads them (task 6).
//
// WHY the fact carries only DISPLAY data: main keeps the real estimate, the offered makers and the offered
// limits next to the ask (main/media/ask.ts) and ignores any price or list a renderer sends back, so a
// compromised or stale screen can never approve a price it was not shown.

export type MediaKindName = 'picture' | 'sound' | 'video';

/** One maker on the card's list. `priceUsd` is main's estimate for THIS maker (the ceiling when unknown). */
export interface MediaAskMaker {
  id: string;
  label: string;
  priceUsd: number;
  /** false = "price unknown": the card says so and never shows a number as if it were real. */
  priceKnown: boolean;
  /** true = show "about $x" (token-based prices, every edit). */
  approximate: boolean;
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
  /** The picture being edited, so the card can show a small copy (S-edit). The path is only ever opened by main. */
  edit?: { path: string; name: string };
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

export interface MediaInfo {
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

export interface MediaChannelTypes {
  'media:answer': { request: MediaAnswerRequest; response: MediaAnswerResult };
  'media:info': { request: { sessionId: string; mediaId: string }; response: MediaInfoResult };
  'media:read': { request: { sessionId: string; mediaId: string }; response: MediaReadResult };
}

/** window.claude.media (desktop, Android and a paired phone share the shape). */
export interface MediaBridge {
  answer: (req: MediaAnswerRequest) => Promise<MediaAnswerResult>;
  info: (sessionId: string, mediaId: string) => Promise<MediaInfoResult>;
  read: (sessionId: string, mediaId: string) => Promise<MediaReadResult>;
}
