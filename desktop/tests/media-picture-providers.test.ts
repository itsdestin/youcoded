// Picture providers against hand-written response fixtures (card 267 task 3, design §2/§6).
// No real network: every call goes through an injected fetch. Each error test also asserts the
// paid-call rule: exactly ONE fetch happened (no automatic retry, design §6).
import { describe, it, expect, vi } from 'vitest';
import { makePicture as orPicture } from '../src/main/media/providers/openrouter';
import { makePicture as oaiPicture } from '../src/main/media/providers/openai';
import { makePicture as gPicture } from '../src/main/media/providers/google';
import { MediaProviderError, MediaKeyError, MediaAbortError } from '../src/main/media/errors';
import { sendOnce, sendOnceBytes, PAID_REQUEST_TIMEOUT_MS } from '../src/main/media/providers/common';
import { pngBytes, jpegBytes, b64 } from './media-image-fixtures';

const json = (status: number, body: unknown) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const fx = (r: Response | (() => Response)) => vi.fn(async () => (typeof r === 'function' ? r() : r.clone()));
const png = pngBytes(1024, 1024);
const base = { key: 'sk-test-SECRET', prompt: 'a red fox', aspect: '1:1' as const, signal: new AbortController().signal };
async function fails(p: Promise<unknown>): Promise<MediaProviderError> {
  try { await p; } catch (e) { expect(e).toBeInstanceOf(MediaProviderError); return e as MediaProviderError; }
  throw new Error('expected a MediaProviderError');
}

describe('openrouter makePicture', () => {
  const model = 'black-forest-labs/flux-3-image';
  it('returns the picture, size and the real cost', async () => {
    const f = fx(json(200, { data: [{ b64_json: b64(png), media_type: 'image/png' }], usage: { cost: 0.04 } }));
    const r = await orPicture({ ...base, model, fetch: f as any });
    expect(r).toMatchObject({ mime: 'image/png', width: 1024, height: 1024, costUsd: 0.04, costComputed: false });
    expect(Buffer.from(r.bytes).equals(Buffer.from(png))).toBe(true);
    const [url, init] = f.mock.calls[0] as any;
    expect(url).toBe('https://openrouter.ai/api/v1/images');
    expect(init.headers.Authorization).toBe('Bearer sk-test-SECRET');
    const body = JSON.parse(init.body);
    expect(body).toMatchObject({ model, prompt: 'a red fox', aspect_ratio: '1:1', n: 1, response_format: 'b64_json' });
    expect(body.input_references).toBeUndefined();
  });
  it('has no cost when the service gives none', async () => {
    const r = await orPicture({ ...base, model, fetch: fx(json(200, { data: [{ b64_json: b64(png) }] })) as any });
    expect(r.costUsd).toBeUndefined(); expect(r.costComputed).toBe(false);
  });
  it('sends an attached picture as input_references', async () => {
    const f = fx(json(200, { data: [{ b64_json: b64(png) }] }));
    await orPicture({ ...base, model, inputImage: { bytes: jpegBytes(4, 4), mime: 'image/jpeg' }, fetch: f as any });
    const body = JSON.parse((f.mock.calls[0] as any)[1].body);
    expect(body.input_references[0].type).toBe('image_url');
    expect(body.input_references[0].image_url.url).toMatch(/^data:image\/jpeg;base64,/);
  });
  it('402 with limit_source openrouter_credits -> out-of-credit with a billing link', async () => {
    const f = fx(json(402, { error: { code: 402, message: 'Insufficient credits', metadata: { limit_source: 'openrouter_credits' } } }));
    const e = await fails(orPicture({ ...base, model, fetch: f as any }));
    expect(e.kind).toBe('out-of-credit'); expect(e.billingUrl).toBe('https://openrouter.ai/settings/credits'); expect(f).toHaveBeenCalledTimes(1);
  });
  it('402 with limit_source openrouter_in_flight_budget -> busy (money is not the problem)', async () => {
    const f = fx(json(402, { error: { code: 402, message: 'Too many requests in flight', metadata: { limit_source: 'openrouter_in_flight_budget' } } }));
    const e = await fails(orPicture({ ...base, model, fetch: f as any }));
    expect(e.kind).toBe('busy'); expect(e.billingUrl).toBeUndefined();
  });
  it('any other 402 -> unknown with the raw detail', async () => {
    const f = fx(json(402, { error: { code: 402, message: 'Key limit exceeded', metadata: { limit_source: 'key_limit' } } }));
    const e = await fails(orPicture({ ...base, model, fetch: f as any }));
    expect(e.kind).toBe('unknown'); expect(e.serviceDetail).toContain('Key limit exceeded');
    expect((await fails(orPicture({ ...base, model, fetch: fx(json(402, { error: { message: 'nope' } })) as any }))).kind).toBe('unknown');
  });
  it('sends with redirect: error so a 307/308 can never re-send the paid POST', async () => {
    const f = fx(json(200, { data: [{ b64_json: b64(png) }] }));
    await orPicture({ ...base, model, fetch: f as any });
    expect((f.mock.calls[0] as any)[1].redirect).toBe('error');
  });
  it('asks for the 1K tier so the priced variant is the one billed', async () => {
    const f = fx(json(200, { data: [{ b64_json: b64(png) }] }));
    await orPicture({ ...base, model, fetch: f as any });
    expect(JSON.parse((f.mock.calls[0] as any)[1].body).resolution).toBe('1K');
  });
  it('never sends when the signal is already aborted (sent: false)', async () => {
    const ab = new AbortController(); ab.abort();
    const f = fx(json(200, {}));
    const e: any = await orPicture({ ...base, signal: ab.signal, model, fetch: f as any }).catch((x) => x);
    expect(e).toBeInstanceOf(MediaAbortError); expect(e.name).toBe('AbortError'); expect(e.sent).toBe(false); expect(f).not.toHaveBeenCalled();
  });
  it('an abort during the fetch surfaces as MediaAbortError sent: true', async () => {
    const f = vi.fn(async () => { throw new AbortError(); });
    const e: any = await orPicture({ ...base, model, fetch: f as any }).catch((x) => x);
    expect(e).toBeInstanceOf(MediaAbortError); expect(e.sent).toBe(true);
  });
  it('an abort while reading the reply body surfaces as MediaAbortError sent: true', async () => {
    const res = { status: 200, text: async () => { throw new AbortError(); } } as unknown as Response;
    const e: any = await orPicture({ ...base, model, fetch: (async () => res) as any }).catch((x) => x);
    expect(e).toBeInstanceOf(MediaAbortError); expect(e.sent).toBe(true);
  });
  it('a 200 holding an error object is a failure, classified like the same error over HTTP', async () => {
    const e = await fails(orPicture({ ...base, model, fetch: fx(json(200, { error: { code: 402, message: 'Insufficient credits', metadata: { limit_source: 'openrouter_credits' } } })) as any }));
    expect(e.kind).toBe('out-of-credit');
    const u = await fails(orPicture({ ...base, model, fetch: fx(json(200, { error: { code: 500, message: 'provider crashed' } })) as any }));
    expect(u.kind).toBe('unknown'); expect(u.serviceDetail).toContain('provider crashed');
  });
  it('redacts the key if the service echoes it in an error body', async () => {
    const e = await fails(orPicture({ ...base, model, fetch: fx(json(401, { error: { message: 'Invalid key sk-test-SECRET' } })) as any }));
    expect(e.serviceDetail).not.toContain('sk-test-SECRET'); expect(e.serviceDetail).toContain('[key]');
  });
  it('429 -> busy', async () => {
    const f = fx(json(429, { error: { message: 'rate limited' } }));
    expect((await fails(orPicture({ ...base, model, fetch: f as any }))).kind).toBe('busy'); expect(f).toHaveBeenCalledTimes(1);
  });
  it('a stated moderation refusal -> refused', async () => {
    const f = fx(json(403, { error: { code: 403, message: 'Input flagged', metadata: { reasons: ['violence'], flagged_input: 'x' } } }));
    expect((await fails(orPicture({ ...base, model, fetch: f as any }))).kind).toBe('refused');
  });
  it('unrecognised error -> unknown with the raw detail, no retry on 5xx', async () => {
    const f = fx(json(502, { error: { message: 'upstream exploded' } }));
    const e = await fails(orPicture({ ...base, model, fetch: f as any }));
    expect(e.kind).toBe('unknown'); expect(e.serviceDetail).toContain('upstream exploded'); expect(e.serviceDetail).toContain('502'); expect(f).toHaveBeenCalledTimes(1);
  });
  it('an unparseable 200 -> unknown', async () => {
    const f = fx(json(200, 'not json at all'));
    expect((await fails(orPicture({ ...base, model, fetch: f as any }))).kind).toBe('unknown'); expect(f).toHaveBeenCalledTimes(1);
  });
  it('a 200 whose image is not a picture -> unknown', async () => {
    const e = await fails(orPicture({ ...base, model, fetch: fx(json(200, { data: [{ b64_json: b64(new Uint8Array([1, 2, 3])) }] })) as any }));
    expect(e.kind).toBe('unknown');
  });
  it('a network failure -> unknown, one attempt, and the key is never in the detail', async () => {
    const f = vi.fn(async () => { throw new TypeError('fetch failed sk-test-SECRET'); });
    const e = await fails(orPicture({ ...base, model, fetch: f as any }));
    expect(e.kind).toBe('unknown'); expect(f).toHaveBeenCalledTimes(1);
    expect(e.serviceDetail).not.toContain('sk-test-SECRET'); expect(e.message).not.toContain('sk-test-SECRET');
  });
});
class AbortError extends Error { constructor() { super('aborted'); this.name = 'AbortError'; } }

describe('openai makePicture', () => {
  const model = 'gpt-image-2.5-flare';
  const okBody = { data: [{ b64_json: b64(pngBytes(1536, 864)) }], usage: { input_tokens: 20, input_tokens_details: { text_tokens: 20, image_tokens: 0 }, output_tokens: 1000 } };
  it('generates, reads the size and computes the cost from usage', async () => {
    const f = fx(json(200, okBody));
    const r = await oaiPicture({ ...base, aspect: '16:9', model, fetch: f as any });
    expect(r).toMatchObject({ mime: 'image/png', width: 1536, height: 864, costComputed: true });
    expect(r.costUsd).toBeCloseTo((20 * 5 + 1000 * 30) / 1e6, 10);
    const [url, init] = f.mock.calls[0] as any;
    expect(url).toBe('https://api.openai.com/v1/images/generations');
    expect(init.headers.Authorization).toBe('Bearer sk-test-SECRET');
    expect(JSON.parse(init.body)).toMatchObject({ model, prompt: 'a red fox', size: '1536x864', n: 1 });
  });
  it('edits with multipart when a picture is attached', async () => {
    const f = fx(json(200, okBody));
    await oaiPicture({ ...base, model, inputImage: { bytes: png, mime: 'image/png' }, fetch: f as any });
    const [url, init] = f.mock.calls[0] as any;
    expect(url).toBe('https://api.openai.com/v1/images/edits');
    expect(init.body).toBeInstanceOf(FormData);
    expect(init.body.get('prompt')).toBe('a red fox'); expect(init.body.get('model')).toBe(model);
    expect(init.body.get('image[]')).toBeInstanceOf(Blob);
    expect(init.headers['Content-Type']).toBeUndefined(); // fetch must set the multipart boundary itself
  });
  it('organisation-verification error -> not-set-up', async () => {
    const f = fx(json(403, { error: { message: 'Your organization must be verified to use the model `gpt-image-2.5-flare`.', type: 'invalid_request_error', param: 'model', code: 'organization_must_be_verified' } }));
    const e = await fails(oaiPicture({ ...base, model, fetch: f as any }));
    expect(e.kind).toBe('not-set-up'); expect(f).toHaveBeenCalledTimes(1);
  });
  it('moderation_blocked -> refused', async () => {
    const f = fx(json(400, { error: { message: 'Your request was rejected by the safety system.', code: 'moderation_blocked' } }));
    expect((await fails(oaiPicture({ ...base, model, fetch: f as any }))).kind).toBe('refused');
  });
  it('insufficient_quota -> out-of-credit with a billing link', async () => {
    const f = fx(json(429, { error: { message: 'You exceeded your current quota', code: 'insufficient_quota' } }));
    const e = await fails(oaiPicture({ ...base, model, fetch: f as any }));
    expect(e.kind).toBe('out-of-credit'); expect(e.billingUrl).toContain('platform.openai.com');
  });
  it('plain 429 -> busy', async () => {
    const f = fx(json(429, { error: { message: 'Rate limit reached', code: 'rate_limit_exceeded' } }));
    expect((await fails(oaiPicture({ ...base, model, fetch: f as any }))).kind).toBe('busy');
  });
  it('unrecognised error -> unknown; 500 is not retried', async () => {
    const f = fx(json(500, { error: { message: 'The server had an error' } }));
    const e = await fails(oaiPicture({ ...base, model, fetch: f as any }));
    expect(e.kind).toBe('unknown'); expect(e.serviceDetail).toContain('The server had an error'); expect(f).toHaveBeenCalledTimes(1);
  });
  it('an unparseable 200 -> unknown', async () => {
    expect((await fails(oaiPicture({ ...base, model, fetch: fx(json(200, '<html>')) as any }))).kind).toBe('unknown');
  });
});

describe('google makePicture', () => {
  const model = 'gemini-nano-banana-2.1';
  const okBody = {
    candidates: [{ content: { parts: [{ text: 'here' }, { inlineData: { mimeType: 'image/jpeg', data: b64(jpegBytes(1024, 576)) } }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 1120, candidatesTokensDetails: [{ modality: 'IMAGE', tokenCount: 1120 }] },
  };
  it('returns the inline picture, size and a computed cost', async () => {
    const f = fx(json(200, okBody));
    const r = await gPicture({ ...base, aspect: '16:9', model, fetch: f as any });
    expect(r).toMatchObject({ mime: 'image/jpeg', width: 1024, height: 576, costComputed: true });
    expect(r.costUsd).toBeCloseTo((10 * 1.5 + 1120 * 30) / 1e6, 10);
    const [url, init] = f.mock.calls[0] as any;
    expect(url).toBe(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`);
    expect(init.headers['x-goog-api-key']).toBe('sk-test-SECRET');
    expect(url).not.toContain('sk-test-SECRET'); // the key rides in a header, never the URL
    const body = JSON.parse(init.body);
    expect(body.generationConfig.imageConfig.aspectRatio).toBe('16:9');
    expect(body.generationConfig.responseModalities).toContain('IMAGE');
    expect(body.contents[0].parts[0]).toEqual({ text: 'a red fox' });
  });
  it('sends an attached picture as an inline part', async () => {
    const f = fx(json(200, okBody));
    await gPicture({ ...base, model, inputImage: { bytes: png, mime: 'image/png' }, fetch: f as any });
    const parts = JSON.parse((f.mock.calls[0] as any)[1].body).contents[0].parts;
    expect(parts[1].inlineData.mimeType).toBe('image/png');
  });
  it('429 -> busy', async () => {
    const f = fx(json(429, { error: { code: 429, message: 'Rate limit exceeded, retry shortly', status: 'RESOURCE_EXHAUSTED' } }));
    expect((await fails(gPicture({ ...base, model, fetch: f as any }))).kind).toBe('busy'); expect(f).toHaveBeenCalledTimes(1);
  });
  it('a blocked prompt -> refused', async () => {
    const f = fx(json(200, { promptFeedback: { blockReason: 'IMAGE_SAFETY' } }));
    expect((await fails(gPicture({ ...base, model, fetch: f as any }))).kind).toBe('refused');
  });
  it('a candidate finished for safety -> refused', async () => {
    const f = fx(json(200, { candidates: [{ finishReason: 'IMAGE_PROHIBITED_CONTENT' }] }));
    expect((await fails(gPicture({ ...base, model, fetch: f as any }))).kind).toBe('refused');
  });
  it('no image and no stated reason -> unknown carrying what came back', async () => {
    const f = fx(json(200, { candidates: [{ content: { parts: [{ text: 'I cannot show that' }] }, finishReason: 'NO_IMAGE' }] }));
    const e = await fails(gPicture({ ...base, model, fetch: f as any }));
    expect(e.kind).toBe('unknown'); expect(e.serviceDetail).toContain('NO_IMAGE');
  });
  it('unrecognised error -> unknown; 503 is not retried', async () => {
    const f = fx(json(503, { error: { code: 503, message: 'The model is overloaded', status: 'UNAVAILABLE' } }));
    const e = await fails(gPicture({ ...base, model, fetch: f as any }));
    expect(e.kind).toBe('unknown'); expect(e.serviceDetail).toContain('overloaded'); expect(f).toHaveBeenCalledTimes(1);
  });
  it('an unparseable 200 -> unknown', async () => {
    expect((await fails(gPicture({ ...base, model, fetch: fx(json(200, 'garbage')) as any }))).kind).toBe('unknown');
  });
});

describe('openai makePicture (follow-up)', () => {
  const model = 'gpt-image-2.5-flare';
  const okBody = { data: [{ b64_json: b64(pngBytes(1024, 1024)) }] };
  it('names an edit upload after its real type', async () => {
    for (const [mime, name] of [['image/png', 'input.png'], ['image/jpeg', 'input.jpg'], ['image/webp', 'input.webp']] as const) {
      const f = fx(json(200, okBody));
      await oaiPicture({ ...base, model, inputImage: { bytes: png, mime }, fetch: f as any });
      expect(((f.mock.calls[0] as any)[1].body.get('image[]') as File).name).toBe(name);
    }
  });
  it('a 200 holding an error object is a failure', async () => {
    const e = await fails(oaiPicture({ ...base, model, fetch: fx(json(200, { error: { message: 'blocked', code: 'moderation_blocked' } })) as any }));
    expect(e.kind).toBe('refused');
  });
  it('redacts the key echoed in an error body', async () => {
    const e = await fails(oaiPicture({ ...base, model, fetch: fx(json(401, { error: { message: 'Incorrect API key provided: sk-test-SECRET' } })) as any }));
    expect(e.serviceDetail).not.toContain('sk-test-SECRET');
  });
  it('sends redirect: error and refuses to send when already aborted', async () => {
    const f = fx(json(200, okBody)); await oaiPicture({ ...base, model, fetch: f as any });
    expect((f.mock.calls[0] as any)[1].redirect).toBe('error');
    const ab = new AbortController(); ab.abort(); const g = fx(json(200, okBody));
    const e: any = await oaiPicture({ ...base, signal: ab.signal, model, fetch: g as any }).catch((x) => x);
    expect(e.sent).toBe(false); expect(g).not.toHaveBeenCalled();
  });
});

describe('google makePicture (follow-up)', () => {
  const model = 'gemini-nano-banana-2.1';
  const img = (w: number, h: number) => ({ inlineData: { mimeType: 'image/png', data: b64(pngBytes(w, h)) } });
  it('a 429 is busy only when the body clearly says rate limit', async () => {
    const rl = fx(json(429, { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Rate limit exceeded. Please retry in 20s.' } }));
    expect((await fails(gPicture({ ...base, model, fetch: rl as any }))).kind).toBe('busy');
    const quota = fx(json(429, { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'You exceeded your current quota, please check your plan and billing details.' } }));
    const e = await fails(gPicture({ ...base, model, fetch: quota as any }));
    expect(e.kind).toBe('unknown'); expect(e.serviceDetail).toContain('current quota');
  });
  it('skips thought parts and takes the last real image', async () => {
    const body = { candidates: [{ content: { parts: [{ ...img(100, 100), thought: true }, img(200, 300), img(512, 512)] } }] };
    const r = await gPicture({ ...base, model, fetch: fx(json(200, body)) as any });
    expect([r.width, r.height]).toEqual([512, 512]);
    const onlyThought = { candidates: [{ content: { parts: [{ ...img(100, 100), thought: true }] }, finishReason: 'STOP' }] };
    expect((await fails(gPicture({ ...base, model, fetch: fx(json(200, onlyThought)) as any }))).kind).toBe('unknown');
  });
  it('puts a non-refusal blockReason in the unknown detail', async () => {
    const f = fx(json(200, { promptFeedback: { blockReason: 'OTHER' } }));
    const e = await fails(gPicture({ ...base, model, fetch: f as any }));
    expect(e.kind).toBe('unknown'); expect(e.serviceDetail).toContain('OTHER');
  });
  it('redacts the key in every detail path (error body and model text)', async () => {
    const a = await fails(gPicture({ ...base, model, fetch: fx(json(400, { error: { message: 'API key not valid: sk-test-SECRET' } })) as any }));
    expect(a.serviceDetail).not.toContain('sk-test-SECRET');
    const b = await fails(gPicture({ ...base, model, fetch: fx(json(200, { candidates: [{ content: { parts: [{ text: 'my key sk-test-SECRET' }] }, finishReason: 'NO_IMAGE' }] })) as any }));
    expect(b.serviceDetail).not.toContain('sk-test-SECRET');
  });
  it('a 200 holding an error object is a failure; sends redirect: error; never sends when aborted', async () => {
    const e = await fails(gPicture({ ...base, model, fetch: fx(json(200, { error: { code: 503, message: 'overloaded' } })) as any }));
    expect(e.kind).toBe('unknown'); expect(e.serviceDetail).toContain('overloaded');
    const f = fx(json(200, { candidates: [{ content: { parts: [img(64, 64)] } }] })); await gPicture({ ...base, model, fetch: f as any });
    expect((f.mock.calls[0] as any)[1].redirect).toBe('error');
    const ab = new AbortController(); ab.abort(); const g = fx(json(200, {}));
    const x: any = await gPicture({ ...base, signal: ab.signal, model, fetch: g as any }).catch((y) => y);
    expect(x.sent).toBe(false); expect(g).not.toHaveBeenCalled();
  });
});

describe('a paid request that never gets an answer', () => {
  // A service that accepts the request and then says nothing until it is told to stop.
  const silent = () => vi.fn((_u: string, init: RequestInit) => new Promise<Response>((_res, rej) => {
    init.signal?.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  }));
  it.each([['picture and sound text', sendOnce], ['sound bytes', sendOnceBytes]] as const)('%s: gives up after the limit and reports "may have been charged" (sent)', async (_n, send) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const f = silent();
      const settled = (send as any)(f, 'https://x.test', { method: 'POST' }, 'k').then(() => null, (e: unknown) => e);
      await vi.advanceTimersByTimeAsync(PAID_REQUEST_TIMEOUT_MS - 1000);
      expect(f).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(2000);
      const e: any = await settled;
      expect(e).toBeInstanceOf(MediaAbortError); expect(e.sent).toBe(true); expect(e.timedOut).toBe(true);
    } finally { vi.useRealTimers(); }
  });
  it('a Stop pressed by the person is not reported as a timeout', async () => {
    const f = silent(); const ac = new AbortController();
    const settled = sendOnce(f as any, 'https://x.test', { method: 'POST', signal: ac.signal }, 'k').then(() => null, (e: unknown) => e);
    await vi.waitFor(() => expect(f).toHaveBeenCalled());
    ac.abort();
    const e: any = await settled;
    expect(e).toBeInstanceOf(MediaAbortError); expect(e.sent).toBe(true); expect(e.timedOut).toBeFalsy();
  });
  it('is generous: longer than the slowest picture the services take (about two minutes)', () => {
    expect(PAID_REQUEST_TIMEOUT_MS).toBeGreaterThanOrEqual(240_000);
  });
});

describe('a key the service turns away', () => {
  const badGoogle = { error: { code: 400, message: 'API key not valid.', details: [{ reason: 'API_KEY_INVALID' }] } };
  it.each([
    ['OpenRouter', () => orPicture({ ...base, model: 'black-forest-labs/flux-3-image', fetch: fx(json(401, { error: { message: 'No auth' } })) as any })],
    ['OpenAI', () => oaiPicture({ ...base, model: 'gpt-image-2', fetch: fx(json(401, { error: { message: 'Incorrect API key' } })) as any })],
    ['Google', () => gPicture({ ...base, model: 'gemini-3-image', fetch: fx(json(400, badGoogle)) as any })],
  ])('%s is "not set up" and says it was the key', async (service, run) => {
    const e = await fails(run());
    expect(e).toBeInstanceOf(MediaKeyError);
    expect(e.kind).toBe('not-set-up');
    expect(e.message).toBe(`${service} didn't accept your key.`);
  });
  it('OpenRouter 403 stays unknown: it can mean moderation', async () => {
    expect((await fails(orPicture({ ...base, model: 'black-forest-labs/flux-3-image', fetch: fx(json(403, { error: { message: 'no' } })) as any }))).kind).toBe('unknown');
  });
});
