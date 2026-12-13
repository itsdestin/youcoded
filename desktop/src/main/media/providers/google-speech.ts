// Google Gemini speech via the Interactions API.
// Docs: https://aistudio.google.com/docs/speech-generation — gemini-3.8-flash-tts takes
// `response_format {type:'audio', mime_type, sample_rate}` and `generation_config.speech_config [{voice}]`;
// audio comes back base64 in steps[].content[].data. We ask for raw 24 kHz 16-bit mono PCM (audio/l16) and wrap
// it as WAV with pcmToWav (design §2), because the AI label can be written into WAV. (The page's default is
// already a WAV; if the service sends one anyway it is passed through, never wrapped twice.)
// WHY not generateContent as the design says: the current docs describe only Interactions for the 3.8 models.
import { MediaProviderError } from '../errors';
import { computeSpeechCost } from '../catalog';
import { pcmToWav } from '../label';
import type { SoundRequest, SoundResult } from '../types';
import { failureStatus, fromBase64, mapGoogleFailure, redact, sendOnce, tryJson, unreadableReply } from './common';

const GOOGLE_INTERACTIONS_URL = 'https://generativelanguage.googleapis.com/v1beta/interactions';
const SAMPLE_RATE = 24000;

/** Find the audio part the service returned (base64 + its stated mime type). */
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
    // WHY header, not ?key=: keeps the key out of URLs that might be logged.
    headers: { 'x-goog-api-key': req.key, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: req.model, input: req.text,
      // WHY store:false: nothing here needs the interaction kept on Google's side.
      store: false,
      generation_config: { speech_config: [{ voice: req.voice }] },
      response_format: { type: 'audio', mime_type: 'audio/l16', sample_rate: SAMPLE_RATE },
    }),
    signal: req.signal,
  }, req.key);
  const parsed = tryJson(text);
  const audio = status >= 200 && status < 300 ? findAudio(parsed) : null;

  const failed = failureStatus(status, parsed, !!audio);
  if (failed !== null) throw mapGoogleFailure(failed, text, parsed, req.key);
  if (!parsed || typeof parsed !== 'object') throw unreadableReply('audio', 'Reply was not JSON', text, req.key);
  // WHY: a failed interaction answers HTTP 200 with status 'failed' and its reasons in `errors`.
  if (!audio) {
    const bits = [`status: ${parsed.status ?? 'none'}`];
    if (parsed.errors) bits.push(`errors: ${JSON.stringify(parsed.errors)}`.slice(0, 600));
    throw new MediaProviderError('unknown', 'The service replied without audio.', redact(bits.join('; '), req.key));
  }
  const raw = fromBase64(audio.data);
  if (!raw) throw unreadableReply('audio', 'The audio data was empty', text, req.key);
  const buf = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);

  let wav: Buffer; let durationSec: number;
  if (buf.length >= 44 && buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WAVE') {
    wav = buf;
    const byteRate = buf.readUInt32LE(28);
    durationSec = byteRate > 0 ? (buf.length - 44) / byteRate : req.text.length / 15;
  } else {
    // WHY the mime check: only wrap what the service says is 16-bit PCM at the rate we assume.
    const rate = /rate=(\d+)/i.exec(audio.mime)?.[1];
    if (audio.mime && !/l16|pcm/i.test(audio.mime)) throw unreadableReply('audio', `Unexpected audio type ${audio.mime}`, text.length > 400 ? '' : text, req.key);
    const sr = rate ? Number(rate) : SAMPLE_RATE;
    wav = pcmToWav(buf, sr);
    durationSec = buf.length / (sr * 2);
  }
  return {
    bytes: new Uint8Array(wav.buffer, wav.byteOffset, wav.byteLength),
    mime: 'audio/wav', durationSec,
    // WHY computed: the reply carries no dollars; exact audio length x the pinned token rate.
    costUsd: computeSpeechCost('google', req.text.length, durationSec), costComputed: true,
  };
}
