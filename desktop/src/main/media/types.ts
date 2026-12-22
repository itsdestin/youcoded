// Shared shapes for the picture providers (card 267 task 3, design §2).
/** The shapes the assistant may ask for (design D-shape). Each provider maps these to its own field. */
export type PictureAspect = '1:1' | '16:9' | '9:16' | '4:3' | '3:4';

export interface PictureRequest {
  key: string;
  model: string;
  prompt: string;
  aspect: PictureAspect;
  /** The attached picture to edit, when there is one. */
  inputImage?: { bytes: Uint8Array; mime: string };
  signal?: AbortSignal;
  /** Test seam; production uses the global fetch like provider-registry.ts does. */
  fetch?: typeof fetch;
}

export interface PictureResult {
  bytes: Uint8Array;
  mime: string;
  width: number;
  height: number;
  /** Dollars. From the service (costComputed false) or computed from its token counts (true). */
  costUsd?: number;
  costComputed: boolean;
}

// ---- sound (card 267 task 4, design §2) ----
export interface SoundRequest {
  key: string;
  model: string;
  text: string;
  /** A voice name as that service spells it (see catalog.voicesFor). */
  voice: string;
  /** Talking speed (1 = normal), already bounded. Used only by services whose API has a speed field (OpenAI's older speech models); the Gemini voices (Google, OpenRouter) have none and ignore it. */
  speed?: number;
  /** The clock for date-dependent prices (Gemini speech doubles on 2027-01-01). Absent = the real time. */
  now?: Date;
  signal?: AbortSignal;
  fetch?: typeof fetch;
}

export interface SoundResult {
  bytes: Uint8Array;
  /** 'audio/mpeg' (OpenAI) or 'audio/wav' (Gemini, wrapped from raw PCM). */
  mime: string;
  /** Known exactly only where the audio is raw PCM/WAV (Gemini). */
  durationSec?: number;
  costUsd?: number;
  /** true = costUsd was worked out from OUR pinned table (exact length x the service's stated rate). */
  costComputed: boolean;
  /** true = costUsd rests on a guess (e.g. an audio-token rate nobody published), so show it as "about". */
  approximate: boolean;
}

// ---- video (card 267 task 4, design §2/§6) ----
type VideoAspect = '16:9' | '9:16';
export type VideoProvider = 'openrouter' | 'google';

export interface VideoStartRequest {
  key: string;
  model: string;
  prompt: string;
  aspect: VideoAspect;
  durationSec: number;
  signal?: AbortSignal;
  fetch?: typeof fetch;
}

/** What the runner stores (with the account id) the moment the one paid POST returns. Never holds the key. */
export interface VideoJob {
  provider: VideoProvider;
  jobId: string;
  model: string;
  durationSec: number;
  /** Google only: the file link the service gave in the creation reply (it is only guaranteed THERE). */
  videoUri?: string;
}

export interface VideoPollOptions { key: string; signal?: AbortSignal; fetch?: typeof fetch }

/** 'unknown' = this poll could not be answered (network drop, 5xx, 429, unreadable reply, or a refusal such as
 *  401/404 flagged `permanent`). Polling is free and the job may still be alive, so it is NOT terminal.
 *  RUNNER CONTRACT: never settle or release a charge on 'unknown' (permanent or not) — a 404/401 says nothing
 *  about whether money was billed. Keep polling under a deadline; when the deadline passes, mark the charge
 *  UNCONFIRMED (design §6). Only completed/failed/cancelled/expired are the service's own verdicts. */
export type VideoState = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'expired' | 'unknown';

export interface VideoPollResult {
  state: VideoState;
  progress?: number;
  /** failed/cancelled/expired: what the service said. unknown: why this poll failed. Redacted. */
  error?: string;
  /** unknown only: asking again will not help (401, 404, other client errors). Still NOT a verdict on the money. */
  permanent?: boolean;
  /** completed only. */
  costUsd?: number;
  costComputed?: boolean;
  /** completed only: the price rests on a rate the service gave as "about". */
  approximate?: boolean;
}
