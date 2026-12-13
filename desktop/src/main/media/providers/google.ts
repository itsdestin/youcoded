// Google Gemini pictures via generateContent (Nano Banana models).
// Docs: https://aistudio.google.com/api-reference/generate-content (responseModalities, imageConfig.aspectRatio,
// inlineData parts, promptFeedback.blockReason, finishReason IMAGE_SAFETY / IMAGE_PROHIBITED_CONTENT / ...).
import { MediaProviderError } from '../errors';
import { computeGoogleCost } from '../catalog';
import type { PictureRequest, PictureResult } from '../types';
import { describeFailure, fromBase64, sendOnce, toPicture, tryJson, unknownError, unreadable } from './common';

/** Block reasons / finish reasons Google itself words as a safety or policy stop. */
const REFUSAL = new Set(['SAFETY', 'IMAGE_SAFETY', 'PROHIBITED_CONTENT', 'IMAGE_PROHIBITED_CONTENT', 'IMAGE_RECITATION', 'BLOCKLIST']);

export async function makePicture(req: PictureRequest): Promise<PictureResult> {
  const parts: unknown[] = [{ text: req.prompt }];
  if (req.inputImage) parts.push({ inlineData: { mimeType: req.inputImage.mime, data: Buffer.from(req.inputImage.bytes).toString('base64') } });
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(req.model)}:generateContent`;
  const { status, text } = await sendOnce(req.fetch ?? fetch, url, {
    method: 'POST',
    // WHY header, not ?key=: keeps the key out of URLs that might be logged.
    headers: { 'x-goog-api-key': req.key, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts }],
      // WHY imageSize 1K: the pinned price table is the 1K price, so the estimate stays honest.
      generationConfig: { responseModalities: ['TEXT', 'IMAGE'], imageConfig: { aspectRatio: req.aspect, imageSize: '1K' } },
    }),
    signal: req.signal,
  }, req.key);
  const parsed = tryJson(text);

  if (status < 200 || status >= 300) {
    if (status === 429) throw new MediaProviderError('busy', 'Google is busy right now.', describeFailure(status, text, parsed, req.key));
    throw unknownError(status, text, parsed, req.key);
  }
  if (!parsed || typeof parsed !== 'object') throw unreadable('Reply was not JSON', text, req.key);

  const block = parsed.promptFeedback?.blockReason;
  if (typeof block === 'string' && REFUSAL.has(block)) {
    throw new MediaProviderError('refused', 'The request was refused.', `Blocked: ${block}`);
  }
  const cand = parsed.candidates?.[0];
  const finish = cand?.finishReason;
  const inline = (cand?.content?.parts ?? []).find((p: any) => p?.inlineData?.data);
  const bytes = fromBase64(inline?.inlineData?.data);
  if (!bytes) {
    if (typeof finish === 'string' && REFUSAL.has(finish)) throw new MediaProviderError('refused', 'The request was refused.', `Stopped: ${finish}`);
    const said = (cand?.content?.parts ?? []).map((p: any) => p?.text).filter(Boolean).join(' ');
    throw new MediaProviderError('unknown', 'The service replied without a picture.', `finishReason: ${finish ?? 'none'}${said ? `; text: ${said}`.slice(0, 600) : ''}`);
  }
  return toPicture(bytes, computeGoogleCost(parsed.usageMetadata), true, text, req.key);
}
