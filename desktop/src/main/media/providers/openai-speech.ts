// OpenAI speech via POST /v1/audio/speech, WAV out.
// Docs: https://developers.openai.com/api/docs/guides/text-to-speech (gpt-4o-mini-tts, 13 voices, response_format mp3).
// WHY wav, not the design's mp3: a WAV states its own length exactly (an mp3's would need frame decoding), so
// the cost can be worked out from the real length; the AI label can be written into WAV (RIFF _PMX, design §7).
// The model shuts down 2027-01-06 per that page; the maker will start failing then (reported to the owner).
import { MediaProviderError } from '../errors';
import { computeSpeechCost, voiceTakesSpeed } from '../catalog';
import type { SoundRequest, SoundResult } from '../types';
import { describeFailure, failureStatus, parseWav, sendOnceBytes, tryJson, unknownError, unreadableReply } from './common';

const OPENAI_SPEECH_URL = 'https://api.openai.com/v1/audio/speech';
const OPENAI_BILLING_URL = 'https://platform.openai.com/settings/organization/billing/overview';

export async function makeSound(req: SoundRequest): Promise<SoundResult> {
  const { status, bytes, text } = await sendOnceBytes(req.fetch ?? fetch, OPENAI_SPEECH_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${req.key}`, 'Content-Type': 'application/json' },
    // WHY speed only for the older models: OpenAI documents `speed` (0.25-4.0) for tts-1 / tts-1-hd and says it does NOT work with the gpt-4o family (the catalog's only OpenAI voice today),
    // so sending it there risks a rejected, possibly billed, request. Nothing is sent unless it differs from normal.
    body: JSON.stringify({ model: req.model, input: req.text, voice: req.voice, response_format: 'wav', ...(req.speed && req.speed !== 1 && voiceTakesSpeed({ service: 'openai', model: req.model }) ? { speed: req.speed } : {}) }),
    signal: req.signal,
  }, req.key);

  if (status < 200 || status >= 300) {
    const parsed = tryJson(text);
    const failed = failureStatus(status, parsed, false)!;
    const err = parsed?.error; const code: string | undefined = typeof err?.code === 'string' ? err.code : undefined;
    const detail = describeFailure(failed, text, parsed, req.key);
    // Only codes/messages OpenAI itself states (same as the picture client).
    if (code === 'organization_must_be_verified' || /organization must be verified/i.test(String(err?.message ?? ''))) {
      throw new MediaProviderError('not-set-up', 'OpenAI needs this account verified before it will read aloud.', detail);
    }
    if (code === 'insufficient_quota') throw new MediaProviderError('out-of-credit', 'OpenAI says this account is out of credit.', detail, OPENAI_BILLING_URL);
    if (code === 'moderation_blocked' || code === 'content_policy_violation') throw new MediaProviderError('refused', 'The request was refused.', detail);
    if (failed === 429) throw new MediaProviderError('busy', 'OpenAI is busy right now.', detail);
    throw unknownError(failed, text, parsed, req.key);
  }
  // WHY parse: an empty 200, or a JSON/error body sent with 200, is not audio, and the money may be spent.
  const info = parseWav(bytes);
  if (!info || info.dataBytes === 0) throw unreadableReply('audio', bytes.length === 0 ? 'The reply was empty' : 'The reply was not a WAV file', bytes[0] === 0x7b ? bytes.toString('utf8') : '', req.key);
  return {
    bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    mime: 'audio/wav', durationSec: info.durationSec,
    // WHY approximate and NOT computed: the length is exact, but OpenAI publishes no audio-tokens-per-second,
    // so the price still rests on our guessed rate (catalog MEDIA_PRICE_TABLES.openaiSpeech).
    costUsd: computeSpeechCost('openai', req.text.length, info.durationSec, req.now), costComputed: false, approximate: true,
  };
}
