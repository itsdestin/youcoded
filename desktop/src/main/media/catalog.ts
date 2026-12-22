// The maker list, prices and ceilings (card 267 task 3, design §3).
// Makers decide the service that pays. Estimates come from OpenRouter's /models (cached 24 h) or
// dated pinned tables for OpenAI/Google; when no honest price exists, `known: false` and the money
// card says "price unknown" while the limit check uses the kind's ceiling.
import type { PictureAspect } from './types';

export type MediaKind = 'picture' | 'sound' | 'video';
type MakerService = 'google' | 'openai' | 'openrouter';

export interface Maker {
  id: string;
  /** Shown on the card. */
  label: string;
  service: MakerService;
  /** The model id as that service spells it. */
  model: string;
}

// WHY these ids: verified 2026-12-13 against
//  - Google pricing page https://aistudio.google.com/docs/pricing  (gemini-nano-banana-2.1)
//  - OpenAI image guide https://developers.openai.com/api/docs/guides/image-generation (gpt-image-2.5-flare)
//  - OpenRouter GET /api/v1/models?output_modalities=image (flux-3-image, seedream-5-0-pro)
const MAKERS: readonly Maker[] = [
  { id: 'nano-banana', label: 'Google Nano Banana 2.1', service: 'google', model: 'gemini-nano-banana-2.1' },
  { id: 'gpt-image', label: 'GPT Image', service: 'openai', model: 'gpt-image-2.5-flare' },
  { id: 'flux', label: 'FLUX', service: 'openrouter', model: 'black-forest-labs/flux-3-image' },
  { id: 'seedream', label: 'Seedream', service: 'openrouter', model: 'bytedance-seed/seedream-5-0-pro' },
];
export const DEFAULT_MAKER_ID = 'nano-banana';

export const getMaker = (id: string): Maker | undefined => MAKERS.find((m) => m.id === id);
/** Every maker id, for the tool's `maker` enum. */
export const makerIds = (): string[] => MAKERS.map((m) => m.id);

// Per-kind spending ceilings, used when a price is unknown (design §3).
const CEILINGS: Record<MediaKind, number> = { picture: 0.25, sound: 0.10, video: 2.0 };
export const ceilingUsd = (kind: MediaKind): number => CEILINGS[kind];

// ---- pinned price tables (dollars) ----
// Google: https://aistudio.google.com/docs/pricing — Standard tier, per 1M tokens; a 1K picture is 1,120 image tokens.
// OpenAI: https://developers.openai.com/api/docs/pricing — Standard, per 1M tokens. The page lists no per-image
// price, so the estimate below is token-based (an approximation; the real cost is computed from usage).
export const PRICE_TABLES = {
  google: {
    verifiedAt: '2026-12-13',
    inputPerM: 1.5, textOutputPerM: 7.5, imageOutputPerM: 30,
    perImage1K: { 'gemini-nano-banana-2.1': 0.0336 } as Record<string, number>,
  },
  openai: {
    verifiedAt: '2026-12-13',
    textInputPerM: 5, imageInputPerM: 8, imageOutputPerM: 30,
    /** Output tokens of a 1024x1024 picture at quality "medium" (what the provider requests); scaled by pixels. */
    mediumTokens1MP: 1056,
  },
} as const;

const OPENAI_PIXELS: Record<PictureAspect, number> = {
  '1:1': 1024 * 1024, '16:9': 1536 * 864, '9:16': 864 * 1536, '4:3': 1536 * 1152, '3:4': 1152 * 1536,
};

// ---- OpenRouter model list ----
/** `outputImageUsd` = the price of ONE output picture at the 1K tier, from the model's endpoints listing.
 *  WHY not /models `pricing.image`: that field is the price per INPUT picture (seedream-5-0-pro lists 0.003
 *  there but bills 0.045 per output picture), so using it would understate the cost 15x. */
export interface OrModel { id: string; pricing?: Record<string, string>; outputImageUsd?: number }

const DAY_MS = 24 * 3600_000;
const OPENROUTER_IMAGE_MODELS_URL = 'https://openrouter.ai/api/v1/models?output_modalities=image';

/** Image-output models from OpenRouter, fetched at most once a day, never blocking (async, memory only). */
export class OpenRouterImageModels {
  private cached: { at: number; models: OrModel[] } | null = null;
  private inflight: Promise<OrModel[] | null> | null = null;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  constructor(deps: { fetch?: typeof fetch; now?: () => number } = {}) {
    this.fetchImpl = deps.fetch ?? ((i, o) => fetch(i, o));
    this.now = deps.now ?? Date.now;
  }
  /** The list, or null when it could not be fetched and none is cached. A failed refresh returns the stale
   *  list (a day-old price beats none); a failure is never cached, so the next call retries. */
  async get(): Promise<OrModel[] | null> {
    if (this.cached && this.now() - this.cached.at <= DAY_MS) return this.cached.models;
    if (!this.inflight) {
      this.inflight = this.load().finally(() => { this.inflight = null; });
    }
    return (await this.inflight) ?? this.cached?.models ?? null;
  }
  private async load(): Promise<OrModel[] | null> {
    try {
      // WHY a timeout: a hung request would otherwise hold every picture estimate behind it.
      const res = await this.fetchImpl(OPENROUTER_IMAGE_MODELS_URL, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(10_000) });
      if (!res.ok) return null;
      const body: any = await res.json();
      if (!Array.isArray(body?.data)) return null;
      // WHY filter again client-side: the query parameter is a hint; the entry's own output list is the truth.
      const models: OrModel[] = body.data
        .filter((m: any) => typeof m?.id === 'string' && Array.isArray(m?.architecture?.output_modalities) && m.architecture.output_modalities.includes('image'))
        .map((m: any) => ({ id: m.id, pricing: m.pricing }));
      // WHY never cache an empty list: it would hide every OpenRouter maker for a whole day.
      if (models.length === 0) return null;
      const wanted = new Set(MAKERS.filter((m) => m.service === 'openrouter').map((m) => m.model));
      await Promise.all(models.filter((m) => wanted.has(m.id)).map(async (m) => { m.outputImageUsd = await this.outputPrice(m.id); }));
      this.cached = { at: this.now(), models };
      return models;
    } catch { return null; }
  }
  /** Per-output-picture price at 1K: the '1k' variant if listed, else the plain (no-variant) entry. Highest
   *  across providers, since this feeds a spending limit. undefined when it cannot be read. */
  private async outputPrice(id: string): Promise<number | undefined> {
    try {
      const res = await this.fetchImpl(`https://openrouter.ai/api/v1/images/models/${id}/endpoints`, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(10_000) });
      if (!res.ok) return undefined;
      const body: any = await res.json();
      const prices: number[] = [];
      for (const ep of Array.isArray(body?.endpoints) ? body.endpoints : []) {
        const out = (Array.isArray(ep?.pricing) ? ep.pricing : []).filter((p: any) => p?.billable === 'output_image' && p?.unit === 'image' && Number.isFinite(p?.cost_usd));
        const pick = out.find((p: any) => String(p.variant ?? '').toLowerCase() === '1k') ?? out.find((p: any) => p.variant === undefined);
        if (pick) prices.push(pick.cost_usd);
      }
      return prices.length ? Math.max(...prices) : undefined;
    } catch { return undefined; }
  }
}

/** Makers offered right now. OpenRouter makers appear only when /models advertises image output for them. */
export function listMakers(orModels: OrModel[] | null): Maker[] {
  const ids = new Set((orModels ?? []).map((m) => m.id));
  return MAKERS.filter((m) => m.service !== 'openrouter' || ids.has(m.model));
}

/** Price before the call. `known:false` means "price unknown": usd is then the picture ceiling.
 *  `approximate` = a guess to be shown as "about": token-based prices, and every edit (an attached picture
 *  adds input tokens/charges nobody can state beforehand). */
export function estimate(maker: Maker, aspect: PictureAspect, orModels: OrModel[] | null, hasInputImage = false): { usd: number; known: boolean; approximate: boolean } {
  if (maker.service === 'google') {
    const per = PRICE_TABLES.google.perImage1K[maker.model];
    if (per !== undefined) {
      // An attached picture is ~1,120 input tokens (the page's figure for one image).
      return { usd: per + (hasInputImage ? 1120 * PRICE_TABLES.google.inputPerM / 1e6 : 0), known: true, approximate: hasInputImage };
    }
  } else if (maker.service === 'openai') {
    const t = PRICE_TABLES.openai;
    const tokens = Math.round(t.mediumTokens1MP * OPENAI_PIXELS[aspect] / (1024 * 1024));
    // + ~50 prompt tokens at the text rate; + a guessed 1,100 image-input tokens when editing.
    const usd = (tokens * t.imageOutputPerM + 50 * t.textInputPerM + (hasInputImage ? 1100 * t.imageInputPerM : 0)) / 1e6;
    return { usd, known: true, approximate: true };
  } else {
    // WHY only the endpoint's per-output-picture price counts: per-token prices need a token count nobody can
    // state beforehand. Real cost still arrives in usage.cost afterwards.
    const flat = orModels?.find((m) => m.id === maker.model)?.outputImageUsd;
    if (flat !== undefined && Number.isFinite(flat) && flat > 0) return { usd: flat, known: true, approximate: hasInputImage };
  }
  return { usd: ceilingUsd('picture'), known: false, approximate: false };
}

// ---- computed cost from usage (OpenAI / Google return tokens, not dollars) ----
interface OpenAiUsage { input_tokens?: number; input_tokens_details?: { text_tokens?: number; image_tokens?: number }; output_tokens?: number }
export function computeOpenAiCost(u: OpenAiUsage | undefined | null): number | undefined {
  if (!u || typeof u.output_tokens !== 'number') return undefined;
  const t = PRICE_TABLES.openai;
  const d = u.input_tokens_details;
  // WHY fall back to the higher image-input rate when no split is given: never under-report a charge.
  const textIn = d?.text_tokens ?? 0;
  const imageIn = d?.image_tokens ?? (d ? 0 : u.input_tokens ?? 0);
  return (textIn * t.textInputPerM + imageIn * t.imageInputPerM + u.output_tokens * t.imageOutputPerM) / 1e6;
}

interface GoogleUsage {
  promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number;
  candidatesTokensDetails?: { modality?: string; tokenCount?: number }[];
}
export function computeGoogleCost(u: GoogleUsage | undefined | null): number | undefined {
  if (!u || typeof u.candidatesTokenCount !== 'number') return undefined;
  const t = PRICE_TABLES.google;
  const detail = u.candidatesTokensDetails;
  let image = u.candidatesTokenCount; let text = 0;
  if (detail?.length) {
    image = detail.filter((x) => x.modality === 'IMAGE').reduce((a, x) => a + (x.tokenCount ?? 0), 0);
    text = detail.filter((x) => x.modality !== 'IMAGE').reduce((a, x) => a + (x.tokenCount ?? 0), 0);
  }
  text += u.thoughtsTokenCount ?? 0; // thinking tokens bill at the text-output rate
  return ((u.promptTokenCount ?? 0) * t.inputPerM + image * t.imageOutputPerM + text * t.textOutputPerM) / 1e6;
}

// ======================= sound and video (card 267 task 4) =======================
// Additive: pictures above are untouched. Sound/video makers are separate lists because their
// tool enums, voices and durations differ.
export interface SoundMaker extends Maker { voices: readonly string[]; defaultVoice: string }
/** Can this cloud voice be told how fast to talk? WHY one place: it decides both whether the speed is sent and whether Settings shows the slider (owner, 2026-12-22: a
 *  slider that does nothing must not be there). OpenAI documents `speed` for its older speech models and says it does NOT work with the gpt-4o family; Gemini voices have none. */
export const voiceTakesSpeed = (m: { service: string; model: string }): boolean => m.service === 'openai' && !m.model.startsWith('gpt-4o');
export interface VideoMaker extends Maker {
  /** Durations the service accepts; the request is clamped to the nearest allowed one. */
  durations: readonly number[]; defaultDuration: number;
}

// WHY these ids (verified 2026-12-13):
//  - OpenAI TTS guide https://developers.openai.com/api/docs/guides/text-to-speech : gpt-4o-mini-tts, 13 voices.
//    NOTE the page says tts-1, tts-1-hd and gpt-4o-mini-tts SHUT DOWN 2027-01-06 and /audio/speech has no
//    replacement (the suggested gpt-realtime-2.1-mini is Realtime-only). The maker will start failing then.
//  - Gemini TTS https://aistudio.google.com/docs/speech-generation : gemini-3.8-flash-tts, 30 prebuilt voices.
//  - OpenRouter GET /api/v1/videos/models : google/veo-3.1-lite and google/veo-3.1-fast. Veo 3.1 (full) is
//    $0.40/s with audio, so one 8 s clip is $3.20, over the $2.00 video ceiling, and is left out.
//  - Google Omni https://aistudio.google.com/docs/omni : gemini-omni-1.2-flash. The old Veo models on the Gemini
//    API were shut down 2026-10-22 (https://aistudio.google.com/docs/video), so Google video is Omni.
const OPENAI_VOICES = ['marin', 'cedar', 'alloy', 'ash', 'ballad', 'coral', 'echo', 'fable', 'nova', 'onyx', 'sage', 'shimmer', 'verse'] as const;
const GEMINI_VOICES = ['Kore', 'Puck', 'Zephyr', 'Charon', 'Fenrir', 'Leda', 'Orus', 'Aoede', 'Callirrhoe', 'Autonoe', 'Enceladus', 'Iapetus', 'Umbriel', 'Algieba', 'Despina', 'Erinome', 'Algenib', 'Rasalgethi', 'Laomedeia', 'Achernar', 'Alnilam', 'Schedar', 'Gacrux', 'Pulcherrima', 'Achird', 'Zubenelgenubi', 'Vindemiatrix', 'Sadachbia', 'Sadaltager', 'Sulafat'] as const;

const SOUND_MAKERS: readonly SoundMaker[] = [
  { id: 'gemini-voice', label: 'Google Gemini voice', service: 'google', model: 'gemini-3.8-flash-tts', voices: GEMINI_VOICES, defaultVoice: 'Kore' },
  { id: 'openai-voice', label: 'OpenAI GPT-4o mini voice', service: 'openai', model: 'gpt-4o-mini-tts', voices: OPENAI_VOICES, defaultVoice: 'marin' },
  // WHY listed last: pictures list OpenRouter's makers after Google's and OpenAI's. WHY Gemini TTS: OpenRouter's speech catalog
  // (GET https://openrouter.ai/api/v1/audio/speech/models, public, read 2026-12-13) lists google/gemini-3.8-flash-tts with the very same 30
  // voices and WAV output, and it is the only family that answers WAV (the app needs a WAV for the length and the AI label). gpt-4o-mini-tts is not listed there.
  { id: 'openrouter-voice', label: 'OpenRouter Gemini voice', service: 'openrouter', model: 'google/gemini-3.8-flash-tts', voices: GEMINI_VOICES, defaultVoice: 'Kore' },
];
/** Google's voice is the default sound maker (owner, 2026-12-13): OpenAI's speech models shut down 2027-01-06, so it is only used when chosen or when Google has no account. */
export const DEFAULT_SOUND_MAKER_ID = 'gemini-voice';
export const listSoundMakers = (): readonly SoundMaker[] => SOUND_MAKERS;
export const getSoundMaker = (id: string): SoundMaker | undefined => SOUND_MAKERS.find((m) => m.id === id);
export const soundMakerIds = (): string[] => SOUND_MAKERS.map((m) => m.id);

const OR_VEO_DURATIONS = [4, 6, 8] as const;
const VIDEO_MAKERS: readonly VideoMaker[] = [
  { id: 'veo-lite', label: 'Google Veo 3.1 Lite', service: 'openrouter', model: 'google/veo-3.1-lite', durations: OR_VEO_DURATIONS, defaultDuration: 8 },
  { id: 'veo-fast', label: 'Google Veo 3.1 Fast', service: 'openrouter', model: 'google/veo-3.1-fast', durations: OR_VEO_DURATIONS, defaultDuration: 8 },
  { id: 'gemini-omni', label: 'Google Gemini Omni', service: 'google', model: 'gemini-omni-1.2-flash', durations: [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], defaultDuration: 8 },
];
export const getVideoMaker = (id: string): VideoMaker | undefined => VIDEO_MAKERS.find((m) => m.id === id);
export const listVideoMakers = (): readonly VideoMaker[] => VIDEO_MAKERS;
export const videoMakerIds = (): string[] => VIDEO_MAKERS.map((m) => m.id);

/** The service's allowed duration nearest the request (ties go shorter: cheaper). */
export function clampDuration(maker: VideoMaker, want: number | undefined): number {
  if (!Number.isFinite(want)) return maker.defaultDuration;
  let best = maker.durations[0];
  for (const d of maker.durations) if (Math.abs(d - want!) < Math.abs(best - want!)) best = d;
  return best;
}

// ---- pinned sound/video prices (dollars), verified 2026-12-13 ----
export const MEDIA_PRICE_TABLES = {
  verifiedAt: '2026-12-13',
  /** Speech reads about 15 characters a second; used only to guess length from text. */
  charsPerSecond: 15,
  openaiSpeech: {
    // https://developers.openai.com/api/docs/models/gpt-4o-mini-tts : $0.60/M text in, $12/M audio out.
    textInputPerM: 0.6, audioOutputPerM: 12,
    // The page gives no audio-tokens-per-second; 21/s is derived from OpenAI's long-standing ~$0.015/min
    // figure for this model. A guess, so every OpenAI sound estimate is approximate.
    audioTokensPerSec: 21,
  },
  geminiSpeech: {
    // https://aistudio.google.com/docs/pricing : gemini-3.8-flash-tts Standard. Prices DOUBLE on 2027-01-01, so the rate is chosen by the date
    // (speechRateFor): `before` until then, `after` from then. WHY by date and not the later rate for all: an estimate that is twice the
    // real price would count double against the spending limit now.
    doublesOn: '2027-01-01T00:00:00Z',
    before: { textInputPerM: 0.5, audioOutputPerM: 9 },
    after: { textInputPerM: 1.0, audioOutputPerM: 18 },
    // $0.0045 per 10 s at $18/M => 250 tokens per 10 s.
    audioTokensPerSec: 25,
  },
  // Per second of 720p video with sound.
  // OpenRouter: GET https://openrouter.ai/api/v1/videos/models (pricing_skus.duration_seconds_with_audio_720p).
  // Google: https://aistudio.google.com/docs/pricing says Omni 720p is "about $0.07/s".
  videoPerSec720p: { 'google/veo-3.1-lite': 0.05, 'google/veo-3.1-fast': 0.10, 'gemini-omni-1.2-flash': 0.07 } as Record<string, number>,
} as const;

/** The Gemini speech rate in force at `now`. */
function geminiRate(now: Date) {
  const t = MEDIA_PRICE_TABLES.geminiSpeech;
  return now.getTime() >= Date.parse(t.doublesOn) ? t.after : t.before;
}

/** Dollars for reading `text` aloud, from a known (or guessed) audio length, at the rates in force on `now` (Gemini's change on 2027-01-01).
 *  `google` rates also stand in for OpenRouter's Gemini voice (same model, same listed prices). */
export function computeSpeechCost(service: 'openai' | 'google', textChars: number, audioSec: number, now: Date = new Date()): number {
  const t = service === 'openai' ? { ...MEDIA_PRICE_TABLES.openaiSpeech } : { ...geminiRate(now), audioTokensPerSec: MEDIA_PRICE_TABLES.geminiSpeech.audioTokensPerSec };
  const textTokens = Math.ceil(textChars / 4);
  return (textTokens * t.textInputPerM + audioSec * t.audioTokensPerSec * t.audioOutputPerM) / 1e6;
}

/** Price before a sound call, from text length. Always approximate: nobody knows the spoken length beforehand. */
export function estimateSound(maker: SoundMaker, text: string, now: Date = new Date()): { usd: number; known: boolean; approximate: boolean } {
  const sec = Math.max(1, text.length / MEDIA_PRICE_TABLES.charsPerSecond);
  return { usd: computeSpeechCost(maker.service === 'openai' ? 'openai' : 'google', text.length, sec, now), known: true, approximate: true };
}

/** Dollars for a clip at the pinned per-second rate, or undefined when the model has no pinned rate. */
export function computeVideoCost(model: string, durationSec: number): number | undefined {
  const per = MEDIA_PRICE_TABLES.videoPerSec720p[model];
  return per === undefined ? undefined : per * durationSec;
}

/** Price before a video call. OpenRouter rates are flat per second (exact); Google's page says "about". */
export function estimateVideo(maker: VideoMaker, durationSec: number): { usd: number; known: boolean; approximate: boolean } {
  const usd = computeVideoCost(maker.model, durationSec);
  if (usd === undefined) return { usd: ceilingUsd('video'), known: false, approximate: false };
  return { usd, known: true, approximate: maker.service === 'google' };
}
