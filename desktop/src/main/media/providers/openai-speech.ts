// OpenAI speech via POST /v1/audio/speech, mp3 out.
// Docs: https://developers.openai.com/api/docs/guides/text-to-speech (gpt-4o-mini-tts, 13 voices, response_format mp3).
// WHY mp3: the AI label (design §7) can be written into MP3 (ID3 TXXX), and every player opens it.
// The model shuts down 2027-01-06 per that page; the maker will start failing then (reported to the owner).
import { MediaProviderError } from '../errors';
import { computeSpeechCost, MEDIA_PRICE_TABLES } from '../catalog';
import type { SoundRequest, SoundResult } from '../types';
import { describeFailure, failureStatus, sendOnceBytes, tryJson, unknownError, unreadableReply } from './common';

const OPENAI_SPEECH_URL = 'https://api.openai.com/v1/audio/speech';
const OPENAI_BILLING_URL = 'https://platform.openai.com/settings/organization/billing/overview';

export async function makeSound(req: SoundRequest): Promise<SoundResult> {
  const { status, bytes, text } = await sendOnceBytes(req.fetch ?? fetch, OPENAI_SPEECH_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${req.key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: req.model, input: req.text, voice: req.voice, response_format: 'mp3' }),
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
  // WHY the sync check: an empty 200, or a JSON error body sent with 200, is not audio, and the money may be spent.
  if (bytes.length === 0) throw unreadableReply('audio', 'The reply was empty', '', req.key);
  if (bytes[0] === 0x7b /* '{' */) throw unreadableReply('audio', 'The reply was JSON, not audio', bytes.toString('utf8'), req.key);
  // WHY computed, not read: this endpoint returns bytes only. Length is unknown without decoding mp3, so
  // the text-length guess is used (hence approximate in the estimate; the ledger marks it "computed").
  const secGuess = Math.max(1, req.text.length / MEDIA_PRICE_TABLES.charsPerSecond);
  return {
    bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    mime: 'audio/mpeg',
    costUsd: computeSpeechCost('openai', req.text.length, secGuess),
    costComputed: true,
  };
}
