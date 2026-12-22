// Makers, price estimates (OpenRouter /models cached 24 h; dated tables for OpenAI/Google) and ceilings. No honest price =
// `known: false`, and the limit check uses the kind's ceiling.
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

// Model ids checked against each service's own docs, 2026-12-13.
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

// Ceilings used when a price is unknown.
const CEILINGS: Record<MediaKind, number> = { picture: 0.25, sound: 0.10, video: 2.0 };
export const ceilingUsd = (kind: MediaKind): number => CEILINGS[kind];

// Pinned prices (dollars, Standard tier, per 1M tokens): aistudio.google.com/docs/pricing (a 1K picture = 1,120 image tokens) and
// developers.openai.com/api/docs/pricing (no per-image price there, so token-based and approximate).
export const PRICE_TABLES = {
  google: {
    verifiedAt: '2026-12-13',
    inputPerM: 1.5, textOutputPerM: 7.5, imageOutputPerM: 30,
    perImage1K: { 'gemini-nano-banana-2.1': 0.0336 } as Record<string, number>,
  },
  openai: {
    verifiedAt: '2026-12-13',
    textInputPerM: 5, imageInputPerM: 8, imageOutputPerM: 30,
    /** Output tokens of a 1 MP "medium" picture (what the provider requests); scaled by pixels. */
    mediumTokens1MP: 1056,
  },
} as const;

const OPENAI_PIXELS: Record<PictureAspect, number> = {
  '1:1': 1024 * 1024, '16:9': 1536 * 864, '9:16': 864 * 1536, '4:3': 1536 * 1152, '3:4': 1152 * 1536,
};

/** `outputImageUsd` = one OUTPUT picture at 1K, from the endpoints listing. Not /models `pricing.image`, the price per INPUT
 *  picture (up to 15x too low). */
export interface OrModel { id: string; pricing?: Record<string, string>; outputImageUsd?: number }

const DAY_MS = 24 * 3600_000;
const OPENROUTER_IMAGE_MODELS_URL = 'https://openrouter.ai/api/v1/models?output_modalities=image';

/** OpenRouter image models, fetched at most daily, memory only. */
export class OpenRouterImageModels {
  private cached: { at: number; models: OrModel[] } | null = null;
  private inflight: Promise<OrModel[] | null> | null = null;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  constructor(deps: { fetch?: typeof fetch; now?: () => number } = {}) {
    this.fetchImpl = deps.fetch ?? ((i, o) => fetch(i, o));
    this.now = deps.now ?? Date.now;
  }
  /** A failed refresh returns the stale list; failures are not cached. */
  async get(): Promise<OrModel[] | null> {
    if (this.cached && this.now() - this.cached.at <= DAY_MS) return this.cached.models;
    if (!this.inflight) {
      this.inflight = this.load().finally(() => { this.inflight = null; });
    }
    return (await this.inflight) ?? this.cached?.models ?? null;
  }
  private async load(): Promise<OrModel[] | null> {
    try {
      // A hung request would hold every estimate.
      const res = await this.fetchImpl(OPENROUTER_IMAGE_MODELS_URL, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(10_000) });
      if (!res.ok) return null;
      const body: any = await res.json();
      if (!Array.isArray(body?.data)) return null;
      // The query parameter is only a hint.
      const models: OrModel[] = body.data
        .filter((m: any) => typeof m?.id === 'string' && Array.isArray(m?.architecture?.output_modalities) && m.architecture.output_modalities.includes('image'))
        .map((m: any) => ({ id: m.id, pricing: m.pricing }));
      // Caching an empty list would hide every OpenRouter maker for a day.
      if (models.length === 0) return null;
      const wanted = new Set(MAKERS.filter((m) => m.service === 'openrouter').map((m) => m.model));
      await Promise.all(models.filter((m) => wanted.has(m.id)).map(async (m) => { m.outputImageUsd = await this.outputPrice(m.id); }));
      this.cached = { at: this.now(), models };
      return models;
    } catch { return null; }
  }
  /** The '1k' or plain price, highest across providers (it feeds a spending limit). */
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

/** OpenRouter makers only when /models advertises image output. */
export function listMakers(orModels: OrModel[] | null): Maker[] {
  const ids = new Set((orModels ?? []).map((m) => m.id));
  return MAKERS.filter((m) => m.service !== 'openrouter' || ids.has(m.model));
}

/** `known:false`: usd is the ceiling. `approximate`: token-based, or an edit (input cost unknowable). */
export function estimate(maker: Maker, aspect: PictureAspect, orModels: OrModel[] | null, hasInputImage = false): { usd: number; known: boolean; approximate: boolean } {
  if (maker.service === 'google') {
    const per = PRICE_TABLES.google.perImage1K[maker.model];
    if (per !== undefined) {
      // ~1,120 input tokens per attached picture.
      return { usd: per + (hasInputImage ? 1120 * PRICE_TABLES.google.inputPerM / 1e6 : 0), known: true, approximate: hasInputImage };
    }
  } else if (maker.service === 'openai') {
    const t = PRICE_TABLES.openai;
    const tokens = Math.round(t.mediumTokens1MP * OPENAI_PIXELS[aspect] / (1024 * 1024));
    // ~50 prompt tokens; a guessed 1,100 image-input tokens when editing.
    const usd = (tokens * t.imageOutputPerM + 50 * t.textInputPerM + (hasInputImage ? 1100 * t.imageInputPerM : 0)) / 1e6;
    return { usd, known: true, approximate: true };
  } else {
    // Only a per-picture price: token counts cannot be known beforehand.
    const flat = orModels?.find((m) => m.id === maker.model)?.outputImageUsd;
    if (flat !== undefined && Number.isFinite(flat) && flat > 0) return { usd: flat, known: true, approximate: hasInputImage };
  }
  return { usd: ceilingUsd('picture'), known: false, approximate: false };
}

// Cost computed from usage (OpenAI/Google return tokens).
interface OpenAiUsage { input_tokens?: number; input_tokens_details?: { text_tokens?: number; image_tokens?: number }; output_tokens?: number }
export function computeOpenAiCost(u: OpenAiUsage | undefined | null): number | undefined {
  if (!u || typeof u.output_tokens !== 'number') return undefined;
  const t = PRICE_TABLES.openai;
  const d = u.input_tokens_details;
  // No split: the higher image rate, never under-report.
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

// ---- sound and video ----
export interface SoundMaker extends Maker { voices: readonly string[]; defaultVoice: string }
/** Whether a cloud voice takes a speed; decides both sending it and showing Settings' slider (a dead slider must not show).
 *  OpenAI's gpt-4o family ignores `speed`; Gemini voices have none. */
export const voiceTakesSpeed = (m: { service: string; model: string }): boolean => m.service === 'openai' && !m.model.startsWith('gpt-4o');
export interface VideoMaker extends Maker {
  /** The request is clamped to the nearest. */
  durations: readonly number[]; defaultDuration: number;
}

// Verified 2026-12-13. OpenAI's tts-1, tts-1-hd and gpt-4o-mini-tts SHUT DOWN 2027-01-06 with no /audio/speech replacement, so
// that maker will start failing. Veo 3.1 full is left out: one clip exceeds the video ceiling. Google video is Omni (old Veo is gone).
const OPENAI_VOICES = ['marin', 'cedar', 'alloy', 'ash', 'ballad', 'coral', 'echo', 'fable', 'nova', 'onyx', 'sage', 'shimmer', 'verse'] as const;
const GEMINI_VOICES = ['Kore', 'Puck', 'Zephyr', 'Charon', 'Fenrir', 'Leda', 'Orus', 'Aoede', 'Callirrhoe', 'Autonoe', 'Enceladus', 'Iapetus', 'Umbriel', 'Algieba', 'Despina', 'Erinome', 'Algenib', 'Rasalgethi', 'Laomedeia', 'Achernar', 'Alnilam', 'Schedar', 'Gacrux', 'Pulcherrima', 'Achird', 'Zubenelgenubi', 'Vindemiatrix', 'Sadachbia', 'Sadaltager', 'Sulafat'] as const;

const SOUND_MAKERS: readonly SoundMaker[] = [
  { id: 'gemini-voice', label: 'Google Gemini voice', service: 'google', model: 'gemini-3.8-flash-tts', voices: GEMINI_VOICES, defaultVoice: 'Kore' },
  { id: 'openai-voice', label: 'OpenAI GPT-4o mini voice', service: 'openai', model: 'gpt-4o-mini-tts', voices: OPENAI_VOICES, defaultVoice: 'marin' },
  // Last, after Google's and OpenAI's. Gemini TTS because it alone answers WAV (needed for the length and AI label).
  { id: 'openrouter-voice', label: 'OpenRouter Gemini voice', service: 'openrouter', model: 'google/gemini-3.8-flash-tts', voices: GEMINI_VOICES, defaultVoice: 'Kore' },
];
/** Default: OpenAI's speech models shut down 2027-01-06. */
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

/** Nearest allowed duration; ties go shorter (cheaper). */
export function clampDuration(maker: VideoMaker, want: number | undefined): number {
  if (!Number.isFinite(want)) return maker.defaultDuration;
  let best = maker.durations[0];
  for (const d of maker.durations) if (Math.abs(d - want!) < Math.abs(best - want!)) best = d;
  return best;
}

// Pinned sound/video prices (dollars), 2026-12-13.
export const MEDIA_PRICE_TABLES = {
  verifiedAt: '2026-12-13',
  /** Only to guess length from text. */
  charsPerSecond: 15,
  openaiSpeech: {
    // https://developers.openai.com/api/docs/models/gpt-4o-mini-tts : $0.60/M text in, $12/M audio out.
    textInputPerM: 0.6, audioOutputPerM: 12,
    // Guessed from ~$0.015/min, so OpenAI sound estimates are approximate.
    audioTokensPerSec: 21,
  },
  geminiSpeech: {
    // Gemini TTS prices DOUBLE on 2027-01-01, so the rate goes by date (speechRateFor): charging the later rate now would count double
    // against the limit.
    doublesOn: '2027-01-01T00:00:00Z',
    before: { textInputPerM: 0.5, audioOutputPerM: 9 },
    after: { textInputPerM: 1.0, audioOutputPerM: 18 },
    // 250 tokens per 10 s.
    audioTokensPerSec: 25,
  },
  // Per second of 720p with sound (OpenRouter's videos/models; Google says "about $0.07/s").
  videoPerSec720p: { 'google/veo-3.1-lite': 0.05, 'google/veo-3.1-fast': 0.10, 'gemini-omni-1.2-flash': 0.07 } as Record<string, number>,
} as const;

function geminiRate(now: Date) {
  const t = MEDIA_PRICE_TABLES.geminiSpeech;
  return now.getTime() >= Date.parse(t.doublesOn) ? t.after : t.before;
}

/** `google` rates also serve OpenRouter's Gemini voice. */
export function computeSpeechCost(service: 'openai' | 'google', textChars: number, audioSec: number, now: Date = new Date()): number {
  const t = service === 'openai' ? { ...MEDIA_PRICE_TABLES.openaiSpeech } : { ...geminiRate(now), audioTokensPerSec: MEDIA_PRICE_TABLES.geminiSpeech.audioTokensPerSec };
  const textTokens = Math.ceil(textChars / 4);
  return (textTokens * t.textInputPerM + audioSec * t.audioTokensPerSec * t.audioOutputPerM) / 1e6;
}

/** Always approximate: spoken length is unknown beforehand. */
export function estimateSound(maker: SoundMaker, text: string, now: Date = new Date()): { usd: number; known: boolean; approximate: boolean } {
  const sec = Math.max(1, text.length / MEDIA_PRICE_TABLES.charsPerSecond);
  return { usd: computeSpeechCost(maker.service === 'openai' ? 'openai' : 'google', text.length, sec, now), known: true, approximate: true };
}

/** Undefined with no pinned rate. */
export function computeVideoCost(model: string, durationSec: number): number | undefined {
  const per = MEDIA_PRICE_TABLES.videoPerSec720p[model];
  return per === undefined ? undefined : per * durationSec;
}

/** OpenRouter's rate is exact; Google's is "about". */
export function estimateVideo(maker: VideoMaker, durationSec: number): { usd: number; known: boolean; approximate: boolean } {
  const usd = computeVideoCost(maker.model, durationSec);
  if (usd === undefined) return { usd: ceilingUsd('video'), known: false, approximate: false };
  return { usd, known: true, approximate: maker.service === 'google' };
}
