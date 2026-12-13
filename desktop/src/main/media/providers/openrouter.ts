// OpenRouter pictures via the Images API.
// WHY /images and not chat completions (a deviation from design §2, flagged in the task report):
// OpenRouter's docs now say image-only models (FLUX, Seedream) are served ONLY by POST /api/v1/images
// and chat completions fails for them; /images also covers Gemini/GPT image models, takes edit inputs
// as `input_references`, and returns real dollars in `usage.cost`.
// Docs: https://openrouter.ai/docs/guides/overview/multimodal/image-generation
import { MediaProviderError } from '../errors';
import type { PictureRequest, PictureResult } from '../types';
import { describeFailure, fromBase64, sendOnce, toPicture, tryJson, unknownError, unreadable } from './common';

const OPENROUTER_IMAGES_URL = 'https://openrouter.ai/api/v1/images';
const OPENROUTER_BILLING_URL = 'https://openrouter.ai/settings/credits';

export async function makePicture(req: PictureRequest): Promise<PictureResult> {
  const body: Record<string, unknown> = {
    model: req.model, prompt: req.prompt, aspect_ratio: req.aspect, n: 1, response_format: 'b64_json',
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

  if (status < 200 || status >= 300) {
    // Only what OpenRouter clearly states is mapped. 402 = "out of credits" is its documented meaning.
    if (status === 402) throw new MediaProviderError('out-of-credit', 'OpenRouter is out of credit.', describeFailure(status, text, parsed, req.key), OPENROUTER_BILLING_URL);
    if (status === 429) throw new MediaProviderError('busy', 'OpenRouter is busy right now.', describeFailure(status, text, parsed, req.key));
    // OpenRouter's moderation failure lists `metadata.reasons`; that is its own statement of a refusal.
    if (Array.isArray(parsed?.error?.metadata?.reasons)) {
      throw new MediaProviderError('refused', 'The request was refused.', describeFailure(status, text, parsed, req.key));
    }
    throw unknownError(status, text, parsed, req.key);
  }
  if (!parsed || typeof parsed !== 'object') throw unreadable('Reply was not JSON', text, req.key);
  const bytes = fromBase64(parsed.data?.[0]?.b64_json);
  if (!bytes) throw unreadable('Reply held no inline picture', text, req.key);
  const cost = parsed.usage?.cost;
  return toPicture(bytes, typeof cost === 'number' && Number.isFinite(cost) ? cost : undefined, false, text, req.key);
}
