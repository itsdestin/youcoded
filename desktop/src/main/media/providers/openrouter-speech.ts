// OpenRouter speech (/api/v1/audio/speech): OpenAI-compatible, reply is raw audio. Ask for WAV (default is pcm): it states its
// length and takes the AI label.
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

  // A 200 can carry an `error` object; a success body is never JSON.
  const jsonBody = status >= 200 && status < 300 ? (bytes[0] === 0x7b ? bytes.toString('utf8') : '') : text;
  const parsed = jsonBody ? tryJson(jsonBody) : undefined;
  const failed = failureStatus(status, parsed, status >= 200 && status < 300 && !parsed?.error);
  if (failed !== null) throw mapOpenRouterFailure(failed, jsonBody, parsed, req.key);

  // A non-WAV 200 is not usable, and the money may be spent.
  const info = parseWav(bytes);
  if (!info || info.dataBytes === 0) throw unreadableReply('audio', bytes.length === 0 ? 'The reply was empty' : 'The reply was not a WAV file', bytes[0] === 0x7b ? bytes.toString('utf8') : '', req.key);
  return {
    bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    mime: 'audio/wav', durationSec: info.durationSec,
    // Approximate: no dollars in the reply, so Google's pinned rate is shown as "about".
    costUsd: computeSpeechCost('google', req.text.length, info.durationSec, req.now), costComputed: false, approximate: true,
  };
}
