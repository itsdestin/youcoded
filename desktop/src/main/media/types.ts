// Shapes for the media providers.
export type PictureAspect = '1:1' | '16:9' | '9:16' | '4:3' | '3:4';

export interface PictureRequest {
  key: string;
  model: string;
  prompt: string;
  aspect: PictureAspect;
  inputImage?: { bytes: Uint8Array; mime: string };
  signal?: AbortSignal;
  fetch?: typeof fetch;
}

export interface PictureResult {
  bytes: Uint8Array;
  mime: string;
  width: number;
  height: number;
  /** Dollars: stated by the service, or computed from tokens (costComputed). */
  costUsd?: number;
  costComputed: boolean;
}

// ---- sound ----
export interface SoundRequest {
  key: string;
  model: string;
  text: string;
  /** A voice name as that service spells it. */
  voice: string;
  /** 1 = normal. Only OpenAI's older speech models take it. */
  speed?: number;
  /** Clock for date-dependent prices. */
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
  /** costUsd came from our pinned table. */
  costComputed: boolean;
  /** costUsd rests on a guess: show "about". */
  approximate: boolean;
}

// ---- video ----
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

/** Stored the moment the paid POST returns. Never holds the key. */
export interface VideoJob {
  provider: VideoProvider;
  jobId: string;
  model: string;
  durationSec: number;
  /** Google only: the file link the service gave in the creation reply (it is only guaranteed THERE). */
  videoUri?: string;
}

export interface VideoPollOptions { key: string; signal?: AbortSignal; fetch?: typeof fetch }

/** 'unknown' = this poll got no answer (incl. 401/404 flagged `permanent`); NOT terminal. Never settle or release a charge on it;
 *  past the deadline mark it unconfirmed. */
export type VideoState = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'expired' | 'unknown';

export interface VideoPollResult {
  state: VideoState;
  progress?: number;
  /** The service's words, or why the poll failed. Redacted. */
  error?: string;
  /** unknown only: asking again will not help. */
  permanent?: boolean;
  /** completed only. */
  costUsd?: number;
  costComputed?: boolean;
  /** The service gave the price as "about". */
  approximate?: boolean;
}
