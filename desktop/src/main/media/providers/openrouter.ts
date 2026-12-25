// OpenRouter pictures via /api/v1/images: image-only models fail on chat completions. Returns dollars in `usage.cost`.
// openrouter.ai/docs/guides/overview/multimodal/image-generation
import { MediaProviderError } from '../errors';
import type { PictureRequest, PictureResult } from '../types';
import { describeFailure, failureStatus, fromBase64, sendOnce, toPicture, tryJson, unknownError, unreadable } from './common';

const OPENROUTER_IMAGES_URL = 'https://openrouter.ai/api/v1/images';
const OPENROUTER_BILLING_URL = 'https://openrouter.ai/settings/credits';

export async function makePicture(req: PictureRequest): Promise<PictureResult> {
  const body: Record<string, unknown> = {
    // 1K is the priced tier.
    model: req.model, prompt: req.prompt, aspect_ratio: req.aspect, resolution: '1K', n: 1, response_format: 'b64_json',
  };
  if (req.inputImage) {
    const data = Buffer.from(req.inputImage.bytes).toString('base64');
    body.input_references = [{ type: 'image_url', image_url: { url: `data:${req.inputImage.mime};base64,${data}` } }];
  }
  const { status, text } = await sendOnce(req.fetch ?? fetch, OPENROUTER_IMAGES_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${req.key}`, 'Content-Type': 'application/json', 'X-Title': 'YouCoded' },
    body: JSON.stringify(body),
    signal: req.signal,
  }, req.key);
  const parsed = tryJson(text);

  const bytes0 = status >= 200 && status < 300 ? fromBase64(parsed?.data?.[0]?.b64_json) : null;
  const failed = failureStatus(status, parsed, !!bytes0);
  if (failed !== null) {
    const detail = describeFailure(failed, text, parsed, req.key);
    // Map only what is clearly stated; a 402's metadata.limit_source says which kind.
    if (failed === 402) {
      const source = parsed?.error?.metadata?.limit_source;
      if (source === 'openrouter_credits') throw new MediaProviderError('out-of-credit', 'OpenRouter is out of credit.', detail, OPENROUTER_BILLING_URL);
      if (source === 'openrouter_in_flight_budget') throw new MediaProviderError('busy', 'OpenRouter is busy right now.', detail);
      throw unknownError('OpenRouter', failed, text, parsed, req.key);
    }
    if (failed === 429) throw new MediaProviderError('busy', 'OpenRouter is busy right now.', detail);
    // `metadata.reasons` is OpenRouter's own statement of a refusal.
    if (Array.isArray(parsed?.error?.metadata?.reasons)) throw new MediaProviderError('refused', 'The request was refused.', detail);
    throw unknownError('OpenRouter', failed, text, parsed, req.key);
  }
  if (!parsed || typeof parsed !== 'object') throw unreadable('Reply was not JSON', text, req.key);
  const bytes = bytes0;
  if (!bytes) throw unreadable('Reply held no inline picture', text, req.key);
  const cost = parsed.usage?.cost;
  return toPicture(bytes, typeof cost === 'number' && Number.isFinite(cost) ? cost : undefined, false, text, req.key);
}
