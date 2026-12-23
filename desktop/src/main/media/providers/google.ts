// Gemini pictures via generateContent: aistudio.google.com/api-reference/generate-content.
import { MediaProviderError } from '../errors';
import { computeGoogleCost } from '../catalog';
import type { PictureRequest, PictureResult } from '../types';
import { describeFailure, failureStatus, fromBase64, redact, sendOnce, toPicture, tryJson, unknownError, unreadable } from './common';

/** Reasons Google itself words as a safety or policy stop. */
const REFUSAL = new Set(['SAFETY', 'IMAGE_SAFETY', 'PROHIBITED_CONTENT', 'IMAGE_PROHIBITED_CONTENT', 'IMAGE_RECITATION', 'BLOCKLIST']);

export async function makePicture(req: PictureRequest): Promise<PictureResult> {
  const parts: unknown[] = [{ text: req.prompt }];
  if (req.inputImage) parts.push({ inlineData: { mimeType: req.inputImage.mime, data: Buffer.from(req.inputImage.bytes).toString('base64') } });
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(req.model)}:generateContent`;
  const { status, text } = await sendOnce(req.fetch ?? fetch, url, {
    method: 'POST',
    // Header, not ?key=, so the key stays out of logged URLs.
    headers: { 'x-goog-api-key': req.key, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts }],
      // 1K is the priced tier.
      generationConfig: { responseModalities: ['TEXT', 'IMAGE'], imageConfig: { aspectRatio: req.aspect, imageSize: '1K' } },
    }),
    signal: req.signal,
  }, req.key);
  const parsed = tryJson(text);

  // `thought: true` parts are drafts; take the last non-thought image.
  const cand = parsed?.candidates?.[0];
  const candParts: any[] = Array.isArray(cand?.content?.parts) ? cand.content.parts : [];
  const inlineParts = candParts.filter((p) => p?.inlineData?.data && p.thought !== true);
  const bytes0 = status >= 200 && status < 300 ? fromBase64(inlineParts[inlineParts.length - 1]?.inlineData?.data) : null;

  const failed = failureStatus(status, parsed, !!bytes0);
  if (failed !== null) {
    const detail = describeFailure(failed, text, parsed, req.key);
    // RESOURCE_EXHAUSTED also means quota or billing: busy only if it says rate limit.
    const msg = String(parsed?.error?.message ?? '');
    if (failed === 429 && /rate.?limit|too many requests|requests per minute/i.test(msg)) {
      throw new MediaProviderError('busy', 'Google is busy right now.', detail);
    }
    throw unknownError('Google', failed, text, parsed, req.key);
  }
  if (!parsed || typeof parsed !== 'object') throw unreadable('Reply was not JSON', text, req.key);

  const block = parsed.promptFeedback?.blockReason;
  if (typeof block === 'string' && REFUSAL.has(block)) {
    throw new MediaProviderError('refused', 'The request was refused.', redact(`Blocked: ${block}`, req.key));
  }
  const finish = cand?.finishReason;
  if (!bytes0) {
    if (typeof finish === 'string' && REFUSAL.has(finish)) throw new MediaProviderError('refused', 'The request was refused.', redact(`Stopped: ${finish}`, req.key));
    const said = candParts.filter((p) => !p?.thought).map((p) => p?.text).filter(Boolean).join(' ');
    const bits = [`finishReason: ${finish ?? 'none'}`];
    if (block) bits.push(`blockReason: ${block}`);
    if (said) bits.push(`text: ${said}`.slice(0, 600));
    throw new MediaProviderError('unknown', 'The service replied without a picture.', redact(bits.join('; '), req.key));
  }
  return toPicture(bytes0, computeGoogleCost(parsed.usageMetadata), true, text, req.key);
}
