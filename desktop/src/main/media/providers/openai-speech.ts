// OpenAI speech (/v1/audio/speech). WAV because it states its length exactly (cost) and takes the AI label.
// The model shuts down 2027-01-06.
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
    // The gpt-4o family does not take `speed`; sending it risks a rejected, possibly billed, request.
    body: JSON.stringify({ model: req.model, input: req.text, voice: req.voice, response_format: 'wav', ...(req.speed && req.speed !== 1 && voiceTakesSpeed({ service: 'openai', model: req.model }) ? { speed: req.speed } : {}) }),
    signal: req.signal,
  }, req.key);

  if (status < 200 || status >= 300) {
    const parsed = tryJson(text);
    const failed = failureStatus(status, parsed, false)!;
    const err = parsed?.error; const code: string | undefined = typeof err?.code === 'string' ? err.code : undefined;
    const detail = describeFailure(failed, text, parsed, req.key);
    // Only what OpenAI itself states.
    if (code === 'organization_must_be_verified' || /organization must be verified/i.test(String(err?.message ?? ''))) {
      throw new MediaProviderError('not-set-up', 'OpenAI needs this account verified before it will read aloud.', detail);
    }
    if (code === 'insufficient_quota') throw new MediaProviderError('out-of-credit', 'OpenAI says this account is out of credit.', detail, OPENAI_BILLING_URL);
    if (code === 'moderation_blocked' || code === 'content_policy_violation') throw new MediaProviderError('refused', 'The request was refused.', detail);
    if (failed === 429) throw new MediaProviderError('busy', 'OpenAI is busy right now.', detail);
    throw unknownError('OpenAI', failed, text, parsed, req.key);
  }
  // An empty or JSON 200 is not audio, and the money may be spent.
  const info = parseWav(bytes);
  if (!info || info.dataBytes === 0) throw unreadableReply('audio', bytes.length === 0 ? 'The reply was empty' : 'The reply was not a WAV file', bytes[0] === 0x7b ? bytes.toString('utf8') : '', req.key);
  return {
    bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    mime: 'audio/wav', durationSec: info.durationSec,
    // Approximate: OpenAI publishes no audio-token rate.
    costUsd: computeSpeechCost('openai', req.text.length, info.durationSec, req.now), costComputed: false, approximate: true,
  };
}
