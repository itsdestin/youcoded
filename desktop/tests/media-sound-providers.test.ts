// Sound providers against hand-written response fixtures (card 267 task 4, design §2/§6). No network.
import { describe, it, expect, vi } from 'vitest';
import { makeSound as oaiSound } from '../src/main/media/providers/openai-speech';
import { makeSound as gSound } from '../src/main/media/providers/google-speech';
import { MediaProviderError, MediaAbortError } from '../src/main/media/errors';

const json = (status: number, body: unknown) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const fx = (r: Response) => vi.fn(async () => r.clone());
const base = { key: 'sk-test-SECRET', text: 'Hello there, this is a test of reading aloud.', signal: new AbortController().signal };
async function fails(p: Promise<unknown>): Promise<MediaProviderError> {
  try { await p; } catch (e) { expect(e).toBeInstanceOf(MediaProviderError); return e as MediaProviderError; }
  throw new Error('expected a MediaProviderError');
}
// An MP3 frame header followed by junk (binary, includes bytes that are not valid UTF-8).
const mp3 = Buffer.from([0xff, 0xfb, 0x90, 0x00, 0x80, 0xc3, 0xff, 0xfe, 0x00, 0x81]);

describe('openai makeSound', () => {
  const req = { ...base, model: 'gpt-4o-mini-tts', voice: 'marin' };
  it('returns the mp3 bytes untouched, with a computed cost', async () => {
    const f = fx(new Response(mp3, { status: 200, headers: { 'content-type': 'audio/mpeg' } }));
    const r = await oaiSound({ ...req, fetch: f as any });
    expect(r.mime).toBe('audio/mpeg');
    expect(Buffer.from(r.bytes).equals(mp3)).toBe(true);
    expect(r.costComputed).toBe(true); expect(r.costUsd).toBeGreaterThan(0);
    const [url, init] = f.mock.calls[0] as any;
    expect(url).toBe('https://api.openai.com/v1/audio/speech');
    expect(init.redirect).toBe('error');
    expect(init.headers.Authorization).toBe('Bearer sk-test-SECRET');
    expect(JSON.parse(init.body)).toEqual({ model: 'gpt-4o-mini-tts', input: base.text, voice: 'marin', response_format: 'mp3' });
    expect(f).toHaveBeenCalledTimes(1);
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
  it('wraps raw PCM into a valid WAV and reports its length', async () => {
    const f = fx(json(200, ok(pcm)));
    const r = await gSound({ ...req, fetch: f as any });
    const b = Buffer.from(r.bytes);
    expect(r.mime).toBe('audio/wav');
    expect(b.subarray(0, 4).toString()).toBe('RIFF'); expect(b.subarray(8, 12).toString()).toBe('WAVE');
    expect(b.readUInt32LE(24)).toBe(24000); expect(b.readUInt16LE(34)).toBe(16);
    expect(b.readUInt32LE(40)).toBe(pcm.length); expect(b.length).toBe(44 + pcm.length);
    expect(r.durationSec).toBeCloseTo(1, 5);
    expect(r.costComputed).toBe(true); expect(r.costUsd).toBeGreaterThan(0);
    const [url, init] = f.mock.calls[0] as any;
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/interactions');
    expect(init.redirect).toBe('error'); expect(init.headers['x-goog-api-key']).toBe('sk-test-SECRET');
    const body = JSON.parse(init.body);
    expect(body).toMatchObject({ model: 'gemini-3.8-flash-tts', input: base.text, generation_config: { speech_config: [{ voice: 'Kore' }] }, response_format: { type: 'audio', mime_type: 'audio/l16', sample_rate: 24000 } });
    expect(f).toHaveBeenCalledTimes(1);
  });
  it('a WAV the service already wrapped is passed through, not wrapped twice', async () => {
    const { pcmToWav } = await import('../src/main/media/label');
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
