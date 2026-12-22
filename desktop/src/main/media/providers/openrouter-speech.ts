// OpenRouter speech via POST /api/v1/audio/speech, WAV out (Gemini TTS is the one family that can answer WAV).
// Docs: https://openrouter.ai/docs/guides/overview/multimodal/tts (read 2026-12-13): OpenAI-Audio-Speech compatible; body
// {model, input, voice, response_format}; the reply is RAW audio bytes (not JSON), with the generation id in the X-Generation-Id header.
// WHY wav, as with the OpenAI client: a WAV states its own length exactly, so the price can be worked out from the real length and the
// AI label can be written into WAV (design §7). `pcm` is the service default, so wav must be asked for.
import { computeSpeechCost } from '../catalog';
import type { SoundRequest, SoundResult } from '../types';
import { failureStatus, mapOpenRouterFailure, parseWav, sendOnceBytes, tryJson, unreadableReply } from './common';

const OPENROUTER_SPEECH_URL = 'https://openrouter.ai/api/v1/audio/speech';

export async function makeSound(req: SoundRequest): Promise<SoundResult> {
  const { status, bytes, text } = await sendOnceBytes(req.fetch ?? fetch, OPENROUTER_SPEECH_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${req.key}`, 'Content-Type': 'application/json', 'X-Title': 'YouCoded' },
    body: JSON.stringify({ model: req.model, input: req.text, voice: req.voice, response_format: 'wav' }),
    signal: req.signal,
  }, req.key);

  // WHY a JSON body is looked at even on 200: OpenRouter can answer 200 with the real status inside an `error` object, and a success body is audio, never JSON.
  const jsonBody = status >= 200 && status < 300 ? (bytes[0] === 0x7b ? bytes.toString('utf8') : '') : text;
  const parsed = jsonBody ? tryJson(jsonBody) : undefined;
  const failed = failureStatus(status, parsed, status >= 200 && status < 300 && !parsed?.error);
  if (failed !== null) throw mapOpenRouterFailure(failed, jsonBody, parsed, req.key);

  // WHY parse: an empty 200, or any non-WAV body, is not audio we can play or price, and the money may be spent.
  const info = parseWav(bytes);
  if (!info || info.dataBytes === 0) throw unreadableReply('audio', bytes.length === 0 ? 'The reply was empty' : 'The reply was not a WAV file', bytes[0] === 0x7b ? bytes.toString('utf8') : '', req.key);
  return {
    bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    mime: 'audio/wav', durationSec: info.durationSec,
    // WHY approximate and NOT computed: the reply carries no dollars (only a generation id), and OpenRouter's own date for the Gemini price
    // change is not stated, so the Google rates (length exact, rate pinned) are shown as "about", never as OpenRouter's stated figure.
    costUsd: computeSpeechCost('google', req.text.length, info.durationSec, req.now), costComputed: false, approximate: true,
  };
}
