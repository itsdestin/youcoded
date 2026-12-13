// OpenAI pictures via the Images API (generations; edits when a picture is attached).
// Docs: https://developers.openai.com/api/docs/guides/image-generation
//       (sizes: multiples of 16, ratio within 1:3..3:1, 655,360..8,294,400 pixels for the 2.5 models)
import { MediaProviderError } from '../errors';
import { computeOpenAiCost } from '../catalog';
import type { PictureAspect, PictureRequest, PictureResult } from '../types';
import { describeFailure, failureStatus, fromBase64, sendOnce, toPicture, tryJson, unknownError, unreadable } from './common';

const OPENAI_BILLING_URL = 'https://platform.openai.com/settings/organization/billing/overview';

/** All sizes satisfy the documented custom-size rules. */
const OPENAI_SIZES: Record<PictureAspect, string> = {
  '1:1': '1024x1024', '16:9': '1536x864', '9:16': '864x1536', '4:3': '1536x1152', '3:4': '1152x1536',
};

export async function makePicture(req: PictureRequest): Promise<PictureResult> {
  const size = OPENAI_SIZES[req.aspect];
  const headers: Record<string, string> = { Authorization: `Bearer ${req.key}` };
  let url: string; let body: BodyInit;
  if (req.inputImage) {
    url = 'https://api.openai.com/v1/images/edits';
    const form = new FormData();
    form.set('model', req.model); form.set('prompt', req.prompt); form.set('size', size); form.set('n', '1'); form.set('quality', 'medium');
    // WHY no Content-Type header: fetch must add the multipart boundary itself.
    // WHY a typed filename: OpenAI picks the decoder from the upload's name/type.
    const ext = req.inputImage.mime === 'image/jpeg' ? 'jpg' : req.inputImage.mime === 'image/webp' ? 'webp' : 'png';
    form.set('image[]', new Blob([req.inputImage.bytes as BlobPart], { type: req.inputImage.mime }), `input.${ext}`);
    body = form;
  } else {
    url = 'https://api.openai.com/v1/images/generations';
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify({ model: req.model, prompt: req.prompt, size, n: 1, quality: 'medium', output_format: 'png' });
  }
  const { status, text } = await sendOnce(req.fetch ?? fetch, url, { method: 'POST', headers, body, signal: req.signal }, req.key);
  const parsed = tryJson(text);

  const bytes0 = status >= 200 && status < 300 ? fromBase64(parsed?.data?.[0]?.b64_json) : null;
  const failed = failureStatus(status, parsed, !!bytes0);
  if (failed !== null) {
    const err = parsed?.error; const code: string | undefined = typeof err?.code === 'string' ? err.code : undefined;
    const detail = describeFailure(failed, text, parsed, req.key);
    // Only codes/messages OpenAI itself states.
    if (code === 'organization_must_be_verified' || /organization must be verified/i.test(String(err?.message ?? ''))) {
      throw new MediaProviderError('not-set-up', 'OpenAI needs this account verified before it will make pictures.', detail);
    }
    if (code === 'insufficient_quota') throw new MediaProviderError('out-of-credit', 'OpenAI says this account is out of credit.', detail, OPENAI_BILLING_URL);
    if (code === 'moderation_blocked' || code === 'content_policy_violation') throw new MediaProviderError('refused', 'The request was refused.', detail);
    if (failed === 429) throw new MediaProviderError('busy', 'OpenAI is busy right now.', detail);
    throw unknownError(failed, text, parsed, req.key);
  }
  if (!parsed || typeof parsed !== 'object') throw unreadable('Reply was not JSON', text, req.key);
  const bytes = bytes0;
  if (!bytes) throw unreadable('Reply held no inline picture', text, req.key);
  return toPicture(bytes, computeOpenAiCost(parsed.usage), true, text, req.key);
}
