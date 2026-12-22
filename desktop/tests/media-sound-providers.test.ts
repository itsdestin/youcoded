// Sound providers against hand-written response fixtures (card 267 task 4, design §2/§6). No network.
import { describe, it, expect, vi } from 'vitest';
import { makeSound as oaiSound } from '../src/main/media/providers/openai-speech';
import { makeSound as gSound } from '../src/main/media/providers/google-speech';
import { makeSound as orSound } from '../src/main/media/providers/openrouter-speech';
import { makeSound as pick } from '../src/main/media/providers/sound';
import { MediaProviderError, MediaAbortError } from '../src/main/media/errors';

const json = (status: number, body: unknown) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const fx = (r: Response) => vi.fn(async () => r.clone());
const base = { key: 'sk-test-SECRET', text: 'Hello there, this is a test of reading aloud.', signal: new AbortController().signal };
async function fails(p: Promise<unknown>): Promise<MediaProviderError> {
  try { await p; } catch (e) { expect(e).toBeInstanceOf(MediaProviderError); return e as MediaProviderError; }
  throw new Error('expected a MediaProviderError');
}
// An MP3 frame header followed by junk (binary, includes bytes that are not valid UTF-8).
import { pcmToWav } from '../src/main/media/label';
// 2 s of 24 kHz 16-bit mono silence as a WAV, with a LIST chunk BEFORE `data` (so the header is not a fixed 44 bytes).
function wavWithExtraChunk(seconds: number): Buffer {
  const plain = pcmToWav(Buffer.alloc(48000 * seconds));
  const list = Buffer.concat([Buffer.from('LIST'), Buffer.from([4, 0, 0, 0]), Buffer.from('INFO')]);
  const out = Buffer.concat([plain.subarray(0, 36), list, plain.subarray(36)]);
  out.writeUInt32LE(out.length - 8, 4);
  return out;
}

describe('openai makeSound', () => {
  const req = { ...base, model: 'gpt-4o-mini-tts', voice: 'marin' };
  it('asks for WAV so the length is exact; cost is from that length but flagged approximate (token rate is a guess)', async () => {
    const wav = wavWithExtraChunk(2);
    const f = fx(new Response(wav as any, { status: 200, headers: { 'content-type': 'audio/wav' } }));
    const r = await oaiSound({ ...req, fetch: f as any });
    expect(r.mime).toBe('audio/wav');
    expect(Buffer.from(r.bytes).equals(wav)).toBe(true);
    expect(r.durationSec).toBeCloseTo(2, 5);
    expect(r.approximate).toBe(true); expect(r.costComputed).toBe(false); expect(r.costUsd).toBeGreaterThan(0);
    const [url, init] = f.mock.calls[0] as any;
    expect(url).toBe('https://api.openai.com/v1/audio/speech');
    expect(init.redirect).toBe('error');
    expect(init.headers.Authorization).toBe('Bearer sk-test-SECRET');
    expect(JSON.parse(init.body)).toEqual({ model: 'gpt-4o-mini-tts', input: base.text, voice: 'marin', response_format: 'wav' });
    expect(f).toHaveBeenCalledTimes(1);
  });
  it('sends a speed only where OpenAI documents it (not the gpt-4o voices, not at normal speed); the Gemini voices never get one', async () => {
    const body = async (r: any) => { const f = fx(new Response(wavWithExtraChunk(1) as any, { status: 200, headers: { 'content-type': 'audio/wav' } })); await oaiSound({ ...r, fetch: f as any }); return JSON.parse((f.mock.calls[0] as any)[1].body); };
    expect(await body({ ...req, speed: 2 })).not.toHaveProperty('speed'); // gpt-4o-mini-tts: speed does not work there
    expect(await body({ ...req, model: 'tts-1', speed: 2 })).toMatchObject({ speed: 2 });
    expect(await body({ ...req, model: 'tts-1', speed: 1 })).not.toHaveProperty('speed');
  });
  it('insufficient_quota -> out-of-credit with a billing link', async () => {
    const f = fx(json(429, { error: { code: 'insufficient_quota', message: 'You exceeded your current quota' } }));
    const e = await fails(oaiSound({ ...req, fetch: f as any }));
    expect(e.kind).toBe('out-of-credit'); expect(e.billingUrl).toContain('platform.openai.com'); expect(f).toHaveBeenCalledTimes(1);
  });
  it('plain 429 -> busy', async () => {
    expect((await fails(oaiSound({ ...req, fetch: fx(json(429, { error: { message: 'Rate limit reached' } })) as any }))).kind).toBe('busy');
  });
  it('organization must be verified -> not-set-up', async () => {
    const f = fx(json(403, { error: { code: 'organization_must_be_verified', message: 'Your organization must be verified' } }));
    expect((await fails(oaiSound({ ...req, fetch: f as any }))).kind).toBe('not-set-up');
  });
  it('content_policy_violation -> refused', async () => {
    expect((await fails(oaiSound({ ...req, fetch: fx(json(400, { error: { code: 'content_policy_violation', message: 'no' } })) as any }))).kind).toBe('refused');
  });
  it('anything else -> unknown with the raw detail, key redacted, one fetch', async () => {
    const f = fx(json(500, { error: { message: 'boom sk-test-SECRET' } }));
    const e = await fails(oaiSound({ ...req, fetch: f as any }));
    expect(e.kind).toBe('unknown'); expect(e.serviceDetail).toContain('boom'); expect(e.serviceDetail).not.toContain('SECRET'); expect(f).toHaveBeenCalledTimes(1);
  });
  it('a 200 that is not a WAV is unknown (the money may be spent)', async () => {
    const e = await fails(oaiSound({ ...req, fetch: fx(new Response(Buffer.from([0xff, 0xfb, 0x90, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]), { status: 200 })) as any }));
    expect(e.kind).toBe('unknown');
  });
  it('an empty 200 is unknown (the money may be spent)', async () => {
    const e = await fails(oaiSound({ ...req, fetch: fx(new Response('', { status: 200 })) as any }));
    expect(e.kind).toBe('unknown');
  });
  it('abort before send -> sent:false and no fetch', async () => {
    const ac = new AbortController(); ac.abort(); const f = vi.fn();
    await expect(oaiSound({ ...req, signal: ac.signal, fetch: f as any })).rejects.toMatchObject({ name: 'AbortError', sent: false });
    expect(f).not.toHaveBeenCalled();
  });
  it('abort during the request -> sent:true', async () => {
    const ac = new AbortController();
    const f = vi.fn(async () => { ac.abort(); const e = new Error('aborted'); e.name = 'AbortError'; throw e; });
    const err = await oaiSound({ ...req, signal: ac.signal, fetch: f as any }).catch((e) => e);
    expect(err).toBeInstanceOf(MediaAbortError); expect(err.sent).toBe(true);
  });
});

describe('google makeSound', () => {
  const req = { ...base, model: 'gemini-3.8-flash-tts', voice: 'Kore' };
  const pcm = Buffer.alloc(48000); // 1 s of 24 kHz 16-bit mono
  const ok = (data: Buffer, mime = 'audio/l16;rate=24000') => ({
    id: 'v1_abc', status: 'completed', model: 'gemini-3.8-flash-tts', object: 'interaction',
    steps: [{ type: 'user_input', content: [{ type: 'text', text: 'hi' }] }, { type: 'model_output', content: [{ type: 'audio', mime_type: mime, data: data.toString('base64') }] }],
  });
  it('asks for WAV, reads the length from the data chunk (not a fixed 44-byte header) and passes it through', async () => {
    const wav = wavWithExtraChunk(2);
    const f = fx(json(200, ok(wav, 'audio/wav')));
    const r = await gSound({ ...req, fetch: f as any });
    expect(Buffer.from(r.bytes).equals(wav)).toBe(true); expect(r.mime).toBe('audio/wav');
    expect(r.durationSec).toBeCloseTo(2, 5); expect(r.approximate).toBe(false); expect(r.costComputed).toBe(true);
    expect(JSON.parse((f.mock.calls[0] as any)[1].body).response_format).toEqual({ type: 'audio', mime_type: 'audio/wav', sample_rate: 24000 });
  });
  it('falls back to wrapping raw PCM into a valid WAV and reports its length', async () => {
    const f = fx(json(200, ok(pcm)));
    const r = await gSound({ ...req, fetch: f as any });
    const b = Buffer.from(r.bytes);
    expect(r.mime).toBe('audio/wav');
    expect(b.subarray(0, 4).toString()).toBe('RIFF'); expect(b.subarray(8, 12).toString()).toBe('WAVE');
    expect(b.readUInt32LE(24)).toBe(24000); expect(b.readUInt16LE(34)).toBe(16);
    expect(b.readUInt32LE(40)).toBe(pcm.length); expect(b.length).toBe(44 + pcm.length);
    expect(r.durationSec).toBeCloseTo(1, 5);
    expect(r.costComputed).toBe(true); expect(r.approximate).toBe(false); expect(r.costUsd).toBeGreaterThan(0);
    const later = await gSound({ ...req, now: new Date('2027-02-01T00:00:00Z'), fetch: fx(json(200, ok(pcm))) as any });
    const earlier = await gSound({ ...req, now: new Date('2026-12-01T00:00:00Z'), fetch: fx(json(200, ok(pcm))) as any });
    expect(later.costUsd! / earlier.costUsd!).toBeGreaterThan(1.9);
    const [url, init] = f.mock.calls[0] as any;
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/interactions');
    expect(init.redirect).toBe('error'); expect(init.headers['x-goog-api-key']).toBe('sk-test-SECRET');
    const body = JSON.parse(init.body);
    expect(body).toMatchObject({ model: 'gemini-3.8-flash-tts', input: base.text, generation_config: { speech_config: [{ voice: 'Kore' }] }, response_format: { type: 'audio', mime_type: 'audio/wav', sample_rate: 24000 } });
    expect(f).toHaveBeenCalledTimes(1);
  });
  it('a WAV the service already wrapped is passed through, not wrapped twice', async () => {
    const wav = pcmToWav(pcm);
    const r = await gSound({ ...req, fetch: fx(json(200, ok(wav, 'audio/wav'))) as any });
    expect(Buffer.from(r.bytes).equals(wav)).toBe(true); expect(r.durationSec).toBeCloseTo(1, 5);
  });
  it('a 429 that says rate limit -> busy; a quota 429 -> unknown', async () => {
    expect((await fails(gSound({ ...req, fetch: fx(json(429, { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Rate limit exceeded, try later' } })) as any }))).kind).toBe('busy');
    const e = await fails(gSound({ ...req, fetch: fx(json(429, { error: { status: 'RESOURCE_EXHAUSTED', message: 'You exceeded your current quota' } })) as any }));
    expect(e.kind).toBe('unknown'); expect(e.serviceDetail).toContain('quota');
  });
  it('a failed interaction (HTTP 200, status failed) -> unknown with the service errors', async () => {
    const f = fx(json(200, { id: 'v1_x', status: 'failed', errors: [{ code: 'INTERNAL', message: 'oops' }], steps: [] }));
    const e = await fails(gSound({ ...req, fetch: f as any }));
    expect(e.kind).toBe('unknown'); expect(e.serviceDetail).toContain('oops'); expect(f).toHaveBeenCalledTimes(1);
  });
  it('a reply with no audio -> unknown', async () => {
    const e = await fails(gSound({ ...req, fetch: fx(json(200, { id: 'v1', status: 'completed', steps: [] })) as any }));
    expect(e.kind).toBe('unknown');
  });
  it('abort before send -> sent:false; during -> sent:true', async () => {
    const ac = new AbortController(); ac.abort(); const f = vi.fn();
    await expect(gSound({ ...req, signal: ac.signal, fetch: f as any })).rejects.toMatchObject({ sent: false });
    expect(f).not.toHaveBeenCalled();
    const ac2 = new AbortController();
    const g = vi.fn(async () => { ac2.abort(); const e = new Error('x'); e.name = 'AbortError'; throw e; });
    await expect(gSound({ ...req, signal: ac2.signal, fetch: g as any })).rejects.toMatchObject({ sent: true });
  });
});

describe('makeSound dispatcher', () => {
  it('sends openai makers to OpenAI and google makers to Google', async () => {
    const { makeSound } = await import('../src/main/media/providers/sound');
    const wav = wavWithExtraChunk(1);
    const f = vi.fn(async () => new Response(wav as any, { status: 200 }));
    await makeSound('openai', { ...base, model: 'gpt-4o-mini-tts', voice: 'marin', fetch: f as any });
    expect((f.mock.calls[0] as any)[0]).toContain('api.openai.com');
    const g = vi.fn(async () => new Response(JSON.stringify({ status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'audio', mime_type: 'audio/wav', data: wav.toString('base64') }] }] }), { status: 200 }));
    await makeSound('google', { ...base, model: 'gemini-3.8-flash-tts', voice: 'Kore', fetch: g as any });
    expect((g.mock.calls[0] as any)[0]).toContain('generativelanguage');
  });
});

// OpenRouter speech: POST /api/v1/audio/speech answers RAW audio bytes (not JSON); Gemini TTS is the one family that can answer WAV.
describe('openrouter makeSound', () => {
  const req = { ...base, model: 'google/gemini-3.8-flash-tts', voice: 'Kore' };
  it('asks for WAV from the speech endpoint, sends the key as Bearer once with no redirects, and reads the length from the WAV', async () => {
    const wav = wavWithExtraChunk(2);
    const f = fx(new Response(wav as any, { status: 200, headers: { 'content-type': 'audio/wav', 'X-Generation-Id': 'gen-tts-1' } }));
    const r = await orSound({ ...req, fetch: f as any });
    const [url, init] = f.mock.calls[0] as any;
    expect(url).toBe('https://openrouter.ai/api/v1/audio/speech');
    expect(init.redirect).toBe('error'); expect(init.headers.Authorization).toBe('Bearer sk-test-SECRET');
    expect(JSON.parse(init.body)).toEqual({ model: 'google/gemini-3.8-flash-tts', input: base.text, voice: 'Kore', response_format: 'wav' });
    expect(f).toHaveBeenCalledTimes(1);
    expect(r.mime).toBe('audio/wav'); expect(Buffer.from(r.bytes).equals(wav)).toBe(true); expect(r.durationSec).toBeCloseTo(2, 5);
    // The reply carries no dollars: the price is the exact length x the listed Gemini rate, so it is shown as "about".
    expect(r.costUsd).toBeGreaterThan(0); expect(r.costComputed).toBe(false); expect(r.approximate).toBe(true);
  });
  it('402 with the credits limit -> out-of-credit with the OpenRouter billing link; the in-flight budget -> busy', async () => {
    const e = await fails(orSound({ ...req, fetch: fx(json(402, { error: { code: 402, message: 'Insufficient credits', metadata: { limit_source: 'openrouter_credits' } } })) as any }));
    expect(e.kind).toBe('out-of-credit'); expect(e.billingUrl).toBe('https://openrouter.ai/settings/credits');
    expect((await fails(orSound({ ...req, fetch: fx(json(402, { error: { message: 'x', metadata: { limit_source: 'openrouter_in_flight_budget' } } })) as any }))).kind).toBe('busy');
    expect((await fails(orSound({ ...req, fetch: fx(json(402, { error: { message: 'mystery' } })) as any }))).kind).toBe('unknown');
  });
  it('429 -> busy; moderation reasons -> refused; anything else -> unknown with the key redacted, one fetch', async () => {
    expect((await fails(orSound({ ...req, fetch: fx(json(429, { error: { message: 'slow down' } })) as any }))).kind).toBe('busy');
    expect((await fails(orSound({ ...req, fetch: fx(json(403, { error: { message: 'flagged', metadata: { reasons: ['x'] } } })) as any }))).kind).toBe('refused');
    const f = fx(json(502, { error: { message: 'upstream sk-test-SECRET died' } }));
    const e = await fails(orSound({ ...req, fetch: f as any }));
    expect(e.kind).toBe('unknown'); expect(e.serviceDetail).toContain('upstream'); expect(e.serviceDetail).not.toContain('SECRET'); expect(f).toHaveBeenCalledTimes(1);
  });
  it('a 200 whose body is a JSON error is a failure by that error\'s own status (OpenRouter can do this)', async () => {
    const e = await fails(orSound({ ...req, fetch: fx(json(200, { error: { code: 402, message: 'no credit', metadata: { limit_source: 'openrouter_credits' } } })) as any }));
    expect(e.kind).toBe('out-of-credit');
  });
  it('an empty 200, or one that is not a WAV, is unknown (the money may be spent)', async () => {
    expect((await fails(orSound({ ...req, fetch: fx(new Response('', { status: 200 })) as any }))).kind).toBe('unknown');
    expect((await fails(orSound({ ...req, fetch: fx(new Response(Buffer.from([0xff, 0xfb, 0x90, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]), { status: 200 })) as any }))).kind).toBe('unknown');
  });
  it('abort before send -> sent:false and no fetch; abort during -> sent:true', async () => {
    const ac = new AbortController(); ac.abort(); const f0 = vi.fn();
    await expect(orSound({ ...req, signal: ac.signal, fetch: f0 as any })).rejects.toMatchObject({ name: 'AbortError', sent: false });
    expect(f0).not.toHaveBeenCalled();
    const ac2 = new AbortController();
    const f = vi.fn(async () => { ac2.abort(); const e = new Error('aborted'); e.name = 'AbortError'; throw e; });
    const err = await orSound({ ...req, signal: ac2.signal, fetch: f as any }).catch((e) => e);
    expect(err).toBeInstanceOf(MediaAbortError); expect(err.sent).toBe(true);
  });
  it('the dispatcher routes the openrouter service to this client', async () => {
    const f = fx(new Response(wavWithExtraChunk(1) as any, { status: 200 }));
    await pick('openrouter', { ...req, fetch: f as any });
    expect((f.mock.calls[0] as any)[0]).toBe('https://openrouter.ai/api/v1/audio/speech');
  });
});
