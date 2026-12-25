// Gemini speech via the Interactions API (the 3.8 models document no generateContent): aistudio.google.com/docs/speech-generation.
// Asks for WAV (the AI label goes in WAV); raw PCM is wrapped.
import { MediaProviderError } from '../errors';
import { computeSpeechCost } from '../catalog';
import { pcmToWav } from '../label';
import type { SoundRequest, SoundResult } from '../types';
import { failureStatus, fromBase64, parseWav, mapGoogleFailure, redact, sendOnce, tryJson, unreadableReply } from './common';

const GOOGLE_INTERACTIONS_URL = 'https://generativelanguage.googleapis.com/v1beta/interactions';
const SAMPLE_RATE = 24000;

/** Base64 audio and its mime type. */
function findAudio(parsed: any): { data: string; mime: string } | null {
  for (const step of Array.isArray(parsed?.steps) ? parsed.steps : []) {
    if (step?.type !== 'model_output') continue;
    for (const c of Array.isArray(step.content) ? step.content : []) {
      if (c?.type === 'audio' && typeof c.data === 'string' && c.data) return { data: c.data, mime: String(c.mime_type ?? '') };
    }
  }
  return null;
}

export async function makeSound(req: SoundRequest): Promise<SoundResult> {
  const { status, text } = await sendOnce(req.fetch ?? fetch, GOOGLE_INTERACTIONS_URL, {
    method: 'POST',
    // Header, not ?key=, so the key stays out of logged URLs.
    headers: { 'x-goog-api-key': req.key, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: req.model, input: req.text,
      // Google need not keep it.
      store: false,
      generation_config: { speech_config: [{ voice: req.voice }] },
      response_format: { type: 'audio', mime_type: 'audio/wav', sample_rate: SAMPLE_RATE },
    }),
    signal: req.signal,
  }, req.key);
  const parsed = tryJson(text);
  const audio = status >= 200 && status < 300 ? findAudio(parsed) : null;

  const failed = failureStatus(status, parsed, !!audio);
  if (failed !== null) throw mapGoogleFailure(failed, text, parsed, req.key);
  if (!parsed || typeof parsed !== 'object') throw unreadableReply('audio', 'Reply was not JSON', text, req.key);
  // A failed interaction answers 200 with `errors`.
  if (!audio) {
    const bits = [`status: ${parsed.status ?? 'none'}`];
    if (parsed.errors) bits.push(`errors: ${JSON.stringify(parsed.errors)}`.slice(0, 600));
    throw new MediaProviderError('unknown', 'The service replied without audio.', redact(bits.join('; '), req.key));
  }
  const raw = fromBase64(audio.data);
  if (!raw) throw unreadableReply('audio', 'The audio data was empty', text, req.key);
  const buf = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);

  let wav: Buffer; let durationSec: number;
  const info = parseWav(buf);
  if (info) {
    // The header is not always 44 bytes.
    wav = buf; durationSec = info.durationSec;
  } else {
    // Wrap only PCM at the rate we assume.
    const rate = /rate=(\d+)/i.exec(audio.mime)?.[1];
    if (audio.mime && !/l16|pcm/i.test(audio.mime)) throw unreadableReply('audio', `Unexpected audio type ${audio.mime}`, text.length > 400 ? '' : text, req.key);
    const sr = rate ? Number(rate) : SAMPLE_RATE;
    wav = pcmToWav(buf, sr);
    durationSec = buf.length / (sr * 2);
  }
  return {
    bytes: new Uint8Array(wav.buffer, wav.byteOffset, wav.byteLength),
    mime: 'audio/wav', durationSec,
    // No price in the reply.
    costUsd: computeSpeechCost('google', req.text.length, durationSec, req.now), costComputed: true, approximate: false,
  };
}
