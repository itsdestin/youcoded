// Video providers (card 267 task 4, design §2/§6): one paid POST, free polling, streamed download. No network.
import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { startVideo, pollVideo, downloadVideo } from '../src/main/media/providers/video';
import { MediaProviderError } from '../src/main/media/errors';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const fx = (r: Response) => vi.fn(async () => r.clone());
const sig = new AbortController().signal;
const base = { key: 'sk-test-SECRET', prompt: 'a fox in snow', aspect: '16:9' as const, durationSec: 8, signal: sig };
async function fails(p: Promise<unknown>): Promise<MediaProviderError> {
  try { await p; } catch (e) { expect(e).toBeInstanceOf(MediaProviderError); return e as MediaProviderError; }
  throw new Error('expected a MediaProviderError');
}
const tmps: string[] = [];
afterEach(() => { for (const d of tmps.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const tmpDir = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vid-')); tmps.push(d); return d; };

const orJob = { provider: 'openrouter' as const, jobId: 'abc123', model: 'google/veo-3.1-lite', durationSec: 8 };
const gJob = { provider: 'google' as const, jobId: 'v1_job', model: 'gemini-omni-1.2-flash', durationSec: 8 };
const opts = { key: 'sk-test-SECRET', signal: sig };

describe('openrouter video start', () => {
  const req = { ...base, provider: 'openrouter' as const, model: 'google/veo-3.1-lite' };
  it('makes ONE POST and returns the job', async () => {
    const f = fx(json(202, { id: 'abc123', polling_url: 'https://openrouter.ai/api/v1/videos/abc123', status: 'pending' }));
    const job = await startVideo({ ...req, fetch: f as any });
    expect(job).toEqual({ provider: 'openrouter', jobId: 'abc123', model: 'google/veo-3.1-lite', durationSec: 8 });
    const [url, init] = f.mock.calls[0] as any;
    expect(url).toBe('https://openrouter.ai/api/v1/videos'); expect(init.method).toBe('POST'); expect(init.redirect).toBe('error');
    expect(JSON.parse(init.body)).toMatchObject({ model: 'google/veo-3.1-lite', prompt: 'a fox in snow', duration: 8, resolution: '720p', aspect_ratio: '16:9', generate_audio: true });
    expect(f).toHaveBeenCalledTimes(1);
  });
  it('402 credits -> out-of-credit; 429 -> busy; moderation reasons -> refused; other -> unknown (all one fetch)', async () => {
    const cases: [number, any, string][] = [
      [402, { error: { code: 402, message: 'no credits', metadata: { limit_source: 'openrouter_credits' } } }, 'out-of-credit'],
      [429, { error: { message: 'slow down' } }, 'busy'],
      [403, { error: { message: 'flagged', metadata: { reasons: ['violence'] } } }, 'refused'],
      [500, { error: { message: 'boom sk-test-SECRET' } }, 'unknown'],
    ];
    for (const [s, b, kind] of cases) {
      const f = fx(json(s, b)); const e = await fails(startVideo({ ...req, fetch: f as any }));
      expect(e.kind).toBe(kind); expect(e.serviceDetail).not.toContain('SECRET'); expect(f).toHaveBeenCalledTimes(1);
    }
  });
  it('a 202 with no id is unknown (money may be spent)', async () => {
    expect((await fails(startVideo({ ...req, fetch: fx(json(202, { status: 'pending' })) as any }))).kind).toBe('unknown');
  });
  it('abort before send -> sent:false; during -> sent:true', async () => {
    const ac = new AbortController(); ac.abort(); const f = vi.fn();
    await expect(startVideo({ ...req, signal: ac.signal, fetch: f as any })).rejects.toMatchObject({ sent: false });
    expect(f).not.toHaveBeenCalled();
    const ac2 = new AbortController();
    const g = vi.fn(async () => { ac2.abort(); const e = new Error('x'); e.name = 'AbortError'; throw e; });
    await expect(startVideo({ ...req, signal: ac2.signal, fetch: g as any })).rejects.toMatchObject({ sent: true });
  });
});

describe('google video start (Gemini Omni, background interaction)', () => {
  const req = { ...base, provider: 'google' as const, model: 'gemini-omni-1.2-flash' };
  const uri = 'https://generativelanguage.googleapis.com/v1beta/files/abc:download?alt=media';
  const done = { id: 'v1_job', status: 'completed', object: 'interaction', steps: [{ type: 'model_output', content: [{ type: 'video', mime_type: 'video/mp4', uri }] }] };
  it('makes ONE documented (non-background) POST and keeps the file link from the reply', async () => {
    const f = fx(json(200, done));
    const job = await startVideo({ ...req, fetch: f as any });
    expect(job).toEqual({ ...gJob, videoUri: uri });
    const [url, init] = f.mock.calls[0] as any;
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/interactions');
    expect(init.redirect).toBe('error'); expect(init.headers['x-goog-api-key']).toBe('sk-test-SECRET'); expect(init.headers['Api-Revision']).toBeUndefined();
    expect(JSON.parse(init.body)).toEqual({
      model: 'gemini-omni-1.2-flash', input: 'a fox in snow', background: false, stream: false, store: true,
      response_format: { type: 'video', delivery: 'uri', aspect_ratio: '16:9', resolution: '720p', duration: '8s' },
    });
    expect(f).toHaveBeenCalledTimes(1);
  });
  it('a reply still in progress and without a link keeps the id (polled and fetched inline later)', async () => {
    const job = await startVideo({ ...req, fetch: fx(json(200, { id: 'v1_job', status: 'in_progress' })) as any });
    expect(job).toEqual(gJob); expect(job.videoUri).toBeUndefined();
  });
  it('rate-limit 429 -> busy; other -> unknown; status failed -> unknown', async () => {
    expect((await fails(startVideo({ ...req, fetch: fx(json(429, { error: { message: 'Rate limit exceeded' } })) as any }))).kind).toBe('busy');
    const f = fx(json(400, { error: { message: 'bad things' } }));
    const e = await fails(startVideo({ ...req, fetch: f as any }));
    expect(e.kind).toBe('unknown'); expect(e.serviceDetail).toContain('bad things'); expect(f).toHaveBeenCalledTimes(1);
    expect((await fails(startVideo({ ...req, fetch: fx(json(200, { id: 'x', status: 'failed', errors: [{ code: 'INTERNAL', message: 'oops' }] })) as any }))).kind).toBe('unknown');
  });
  it('abort before send -> sent:false', async () => {
    const ac = new AbortController(); ac.abort(); const f = vi.fn();
    await expect(startVideo({ ...req, signal: ac.signal, fetch: f as any })).rejects.toMatchObject({ sent: false });
  });
});

describe('pollVideo openrouter', () => {
  const get = (b: unknown, s = 200) => fx(json(s, b));
  it('maps pending/in_progress', async () => {
    expect((await pollVideo(orJob, { ...opts, fetch: get({ id: 'abc123', status: 'pending' }) as any })).state).toBe('queued');
    const f = get({ id: 'abc123', status: 'in_progress', progress: 40 });
    expect(await pollVideo(orJob, { ...opts, fetch: f as any })).toMatchObject({ state: 'running', progress: 40 });
    const [url, init] = f.mock.calls[0] as any;
    expect(url).toBe('https://openrouter.ai/api/v1/videos/abc123'); expect(init.headers.Authorization).toBe('Bearer sk-test-SECRET');
  });
  it('completed carries the real cost', async () => {
    const r = await pollVideo(orJob, { ...opts, fetch: get({ id: 'abc123', status: 'completed', unsigned_urls: ['https://openrouter.ai/api/v1/videos/abc123/content?index=0'], usage: { cost: 0.4, is_byok: false } }) as any });
    expect(r).toMatchObject({ state: 'completed', costUsd: 0.4, costComputed: false });
  });
  it('completed without a cost falls back to the pinned price, marked computed', async () => {
    const r = await pollVideo(orJob, { ...opts, fetch: get({ id: 'abc123', status: 'completed' }) as any });
    expect(r).toMatchObject({ state: 'completed', costUsd: 0.4, costComputed: true });
  });
  it('failed / cancelled / expired are terminal with the service error', async () => {
    const f = await pollVideo(orJob, { ...opts, fetch: get({ status: 'failed', error: 'model crashed sk-test-SECRET' }) as any });
    expect(f.state).toBe('failed'); expect(f.error).toContain('model crashed'); expect(f.error).not.toContain('SECRET');
    expect((await pollVideo(orJob, { ...opts, fetch: get({ status: 'cancelled' }) as any })).state).toBe('cancelled');
    expect((await pollVideo(orJob, { ...opts, fetch: get({ status: 'expired', error: { message: 'timed out' } }) as any })).state).toBe('expired');
  });
  it('a transient poll failure (5xx, 429, network drop, junk body) is NOT terminal', async () => {
    for (const f of [get({ error: { message: 'bad gateway' } }, 502), get({ error: { message: 'slow' } }, 429),
      vi.fn(async () => { throw new TypeError('fetch failed'); }), fx(new Response('<html>', { status: 200 }))]) {
      const r = await pollVideo(orJob, { ...opts, fetch: f as any });
      expect(r.state).toBe('unknown'); expect(r.error).toBeTruthy();
    }
  });
  it('an unrecognised status is not terminal either', async () => {
    expect((await pollVideo(orJob, { ...opts, fetch: get({ status: 'warming' }) as any })).state).toBe('unknown');
  });
  it('a 401 / 404 is permanent but NEVER failed: unknown + permanent, no throw (the runner must not release money on it)', async () => {
    for (const s of [401, 404]) {
      const r = await pollVideo(orJob, { ...opts, fetch: get({ error: { message: 'nope' } }, s) as any });
      expect(r).toMatchObject({ state: 'unknown', permanent: true }); expect(r.error).toContain('nope');
    }
    expect((await pollVideo(orJob, { ...opts, fetch: get({ error: { message: 'x' } }, 502) as any })).permanent).toBeUndefined();
  });
  it('abort rethrows', async () => {
    const ac = new AbortController(); ac.abort();
    await expect(pollVideo(orJob, { ...opts, signal: ac.signal, fetch: vi.fn() as any })).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('pollVideo google', () => {
  const get = (b: unknown, s = 200) => fx(json(s, b));
  const withUri = { ...gJob, videoUri: 'https://generativelanguage.googleapis.com/v1beta/files/abc:download?alt=media' };
  it('a job with a file link is judged by the FILE state: PROCESSING running, ACTIVE completed, FAILED failed', async () => {
    const f = get({ name: 'files/abc', state: 'PROCESSING' });
    expect((await pollVideo(withUri, { ...opts, fetch: f as any })).state).toBe('running');
    expect((f.mock.calls[0] as any)[0]).toBe('https://generativelanguage.googleapis.com/v1beta/files/abc');
    const ok = await pollVideo(withUri, { ...opts, fetch: get({ state: 'ACTIVE' }) as any });
    expect(ok).toMatchObject({ state: 'completed', costComputed: true, approximate: true }); expect(ok.costUsd).toBeCloseTo(0.56, 5);
    expect((await pollVideo(withUri, { ...opts, fetch: get({ state: 'FAILED' }) as any })).state).toBe('failed');
  });
  it('in_progress -> running; completed -> computed cost; failed (HTTP 200) -> failed; cancelled', async () => {
    const f = get({ id: 'v1_job', status: 'in_progress' });
    expect((await pollVideo(gJob, { ...opts, fetch: f as any })).state).toBe('running');
    const [url, init] = f.mock.calls[0] as any;
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/interactions/v1_job'); expect(init.headers['x-goog-api-key']).toBe('sk-test-SECRET'); expect(init.headers['Api-Revision']).toBeUndefined();
    const done = await pollVideo(gJob, { ...opts, fetch: get({ status: 'completed', steps: [] }) as any });
    expect(done.state).toBe('completed'); expect(done.costComputed).toBe(true); expect(done.approximate).toBe(true); expect(done.costUsd).toBeCloseTo(0.56, 5);
    const bad = await pollVideo(gJob, { ...opts, fetch: get({ status: 'failed', errors: [{ code: 'INTERNAL', message: 'oops' }] }) as any });
    expect(bad.state).toBe('failed'); expect(bad.error).toContain('oops');
    expect((await pollVideo(gJob, { ...opts, fetch: get({ status: 'cancelled' }) as any })).state).toBe('cancelled');
  });
  it('transient poll errors are not terminal', async () => {
    expect((await pollVideo(gJob, { ...opts, fetch: get({ error: { message: 'unavailable' } }, 503) as any })).state).toBe('unknown');
    expect((await pollVideo(gJob, { ...opts, fetch: vi.fn(async () => { throw new TypeError('fetch failed'); }) as any })).state).toBe('unknown');
  });
});

describe('downloadVideo', () => {
  const vid = { 'content-type': 'video/mp4' };
  /** A body that yields many chunks. */
  function chunked(n: number, size: number) {
    let sent = 0;
    return new ReadableStream<Uint8Array>({ pull(c) { if (sent >= n) return c.close(); sent++; c.enqueue(new Uint8Array(size).fill(sent)); } });
  }
  const gUri = 'https://generativelanguage.googleapis.com/v1beta/files/abc:download?alt=media';
  it('openrouter: streams the content to disk', async () => {
    const dir = tmpDir(); const dest = path.join(dir, 'out.mp4');
    const f = vi.fn(async () => new Response(chunked(8, 1024), { status: 200, headers: vid }));
    const r = await downloadVideo(orJob, dest, { ...opts, fetch: f as any });
    expect(r.bytes).toBe(8 * 1024);
    expect(fs.statSync(dest).size).toBe(8 * 1024);
    expect(fs.readFileSync(dest)[0]).toBe(1); expect(fs.readFileSync(dest)[8 * 1024 - 1]).toBe(8);
    const [url, init] = f.mock.calls[0] as any;
    expect(url).toBe('https://openrouter.ai/api/v1/videos/abc123/content?index=0'); expect(init.headers.Authorization).toBe('Bearer sk-test-SECRET'); expect(init.redirect).toBe('manual');
    expect(fs.readdirSync(dir)).toEqual(['out.mp4']);
  });
  it('never buffers the body whole: res.arrayBuffer/blob/text are not touched', async () => {
    const dir = tmpDir(); const dest = path.join(dir, 'o.mp4');
    const res = new Response(Readable.toWeb(Readable.from([Buffer.alloc(10), Buffer.alloc(10)])) as any, { status: 200, headers: vid });
    for (const m of ['arrayBuffer', 'blob', 'text', 'bytes'] as const) (res as any)[m] = () => { throw new Error(`buffered via ${m}`); };
    await downloadVideo(orJob, dest, { ...opts, fetch: (async () => res) as any });
    expect(fs.statSync(dest).size).toBe(20);
  });
  it('google with a file link: streams that link with the key', async () => {
    const dir = tmpDir(); const dest = path.join(dir, 'g.mp4');
    const f = vi.fn(async () => new Response(Buffer.from('FAKEMP4DATA'), { status: 200, headers: vid }));
    const r = await downloadVideo({ ...gJob, videoUri: gUri }, dest, { ...opts, fetch: f as any });
    expect(r.bytes).toBe(11); expect(fs.readFileSync(dest, 'utf8')).toBe('FAKEMP4DATA');
    expect((f.mock.calls[0] as any)[0]).toBe(gUri); expect((f.mock.calls[0] as any)[1].headers['x-goog-api-key']).toBe('sk-test-SECRET');
  });
  it('google without a link: the interaction GET returns the clip INLINE as base64 (the documented fallback) and it is written to disk', async () => {
    const dir = tmpDir(); const dest = path.join(dir, 'i.mp4');
    const clip = Buffer.from('INLINE-CLIP-BYTES');
    const f = vi.fn(async () => json(200, { status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'video', mime_type: 'video/mp4', data: clip.toString('base64') }] }] }));
    const r = await downloadVideo(gJob, dest, { ...opts, fetch: f as any });
    expect(r.bytes).toBe(clip.length); expect(fs.readFileSync(dest).equals(clip)).toBe(true); expect(fs.readdirSync(dir)).toEqual(['i.mp4']);
    expect((f.mock.calls[0] as any)[0]).toBe('https://generativelanguage.googleapis.com/v1beta/interactions/v1_job');
  });
  it('google: refuses a file link on another host (the key would leak)', async () => {
    const f = vi.fn();
    const e = await fails(downloadVideo({ ...gJob, videoUri: 'https://evil.example/x.mp4' }, path.join(tmpDir(), 'x.mp4'), { ...opts, fetch: f as any }));
    expect(e.kind).toBe('unknown'); expect(f).not.toHaveBeenCalled();
  });
  it('a redirect to another host is followed WITHOUT the key; a non-https or disallowed host is refused; more than 3 hops is refused', async () => {
    const dir = tmpDir();
    // allowed CDN host (a subdomain of the service host family), no key sent there
    const seen: Array<[string, any]> = [];
    const f = vi.fn(async (u: string, init: any) => {
      seen.push([u, init.headers]);
      if (u.startsWith('https://openrouter.ai/')) return new Response(null, { status: 302, headers: { location: 'https://cdn.openrouter.ai/v/x.mp4' } });
      return new Response(Buffer.from('VIDEO'), { status: 200, headers: vid });
    });
    const r = await downloadVideo(orJob, path.join(dir, 'a.mp4'), { ...opts, fetch: f as any });
    expect(r.bytes).toBe(5); expect(seen[0][1].Authorization).toBe('Bearer sk-test-SECRET');
    expect(seen[1][0]).toBe('https://cdn.openrouter.ai/v/x.mp4'); expect(seen[1][1].Authorization).toBeUndefined();
    for (const location of ['https://evil.example/x.mp4', 'http://openrouter.ai/x.mp4']) {
      const g = vi.fn(async () => new Response(null, { status: 302, headers: { location } }));
      const e = await fails(downloadVideo(orJob, path.join(dir, 'b.mp4'), { ...opts, fetch: g as any }));
      expect(e.kind).toBe('unknown'); expect(g).toHaveBeenCalledTimes(1);
    }
    const loop = vi.fn(async () => new Response(null, { status: 302, headers: { location: 'https://openrouter.ai/loop' } }));
    await fails(downloadVideo(orJob, path.join(dir, 'c.mp4'), { ...opts, fetch: loop as any }));
    expect(loop).toHaveBeenCalledTimes(4); // first request + 3 hops, then refuses
    expect(fs.readdirSync(dir)).toEqual(['a.mp4']);
  });
  it('a Google clip with no link is saved over the placeholder the poller made', async () => {
    const dir = tmpDir(); const dest = path.join(dir, 'g.mp4'); fs.writeFileSync(dest, '');
    const f = (async () => json(200, { id: 'int_1', status: 'completed', steps: [{ content: [{ type: 'video', data: Buffer.from('CLIP').toString('base64') }] }] })) as any;
    const r = await downloadVideo(gJob, dest, { ...opts, fetch: f });
    expect(r.bytes).toBe(4); expect(fs.readFileSync(dest, 'utf8')).toBe('CLIP'); expect(fs.readdirSync(dir)).toEqual(['g.mp4']);
  });
  it('says when a refusal is permanent, so the poller knows to stop asking', async () => {
    const at = async (status: number) => (await fails(downloadVideo(orJob, path.join(tmpDir(), 'p.mp4'), { ...opts, fetch: (async () => new Response('no', { status })) as any }))).permanent;
    expect([await at(401), await at(404), await at(410)]).toEqual([true, true, true]);
    expect([await at(429), await at(503)]).toEqual([false, false]);
  });
  it('removes a stale .part before writing, so an old partial can never be mistaken for this download', async () => {
    const dir = tmpDir(); const dest = path.join(dir, 's.mp4');
    fs.writeFileSync(`${dest}.part`, 'OLD-PARTIAL-DATA-THAT-IS-LONG');
    await downloadVideo(orJob, dest, { ...opts, fetch: (async () => new Response(Buffer.from('NEW'), { status: 200, headers: vid })) as any });
    expect(fs.readFileSync(dest, 'utf8')).toBe('NEW'); expect(fs.readdirSync(dir)).toEqual(['s.mp4']);
  });
  it('a zero-byte body, or one that is not video/*, is refused and leaves no file', async () => {
    const dir = tmpDir();
    const e1 = await fails(downloadVideo(orJob, path.join(dir, 'z.mp4'), { ...opts, fetch: (async () => new Response(new Uint8Array(0), { status: 200, headers: vid })) as any }));
    expect(e1.kind).toBe('unknown');
    const e2 = await fails(downloadVideo(orJob, path.join(dir, 'h.mp4'), { ...opts, fetch: (async () => new Response('<html>nope</html>', { status: 200, headers: { 'content-type': 'text/html' } })) as any }));
    expect(e2.serviceDetail).toContain('text/html');
    expect(fs.readdirSync(dir)).toEqual([]);
  });
  it('a pre-aborted download is MediaAbortError(false) and sends nothing', async () => {
    const ac = new AbortController(); ac.abort(); const f = vi.fn();
    await expect(downloadVideo(orJob, path.join(tmpDir(), 'p.mp4'), { key: 'k', signal: ac.signal, fetch: f as any })).rejects.toMatchObject({ name: 'AbortError', sent: false });
    expect(f).not.toHaveBeenCalled();
  });
  it('a non-2xx download is unknown and leaves no file; a mid-stream break removes the partial file', async () => {
    const dir = tmpDir(); const dest = path.join(dir, 'bad.mp4');
    const e = await fails(downloadVideo(orJob, dest, { ...opts, fetch: (async () => json(410, { error: { message: 'gone' } })) as any }));
    expect(e.serviceDetail).toContain('gone'); expect(fs.readdirSync(dir)).toEqual([]);
    let n = 0;
    const broken = new ReadableStream<Uint8Array>({ pull(c) { if (n++ < 2) c.enqueue(new Uint8Array(100)); else c.error(new Error('socket hang up')); } });
    await expect(downloadVideo(orJob, dest, { ...opts, fetch: (async () => new Response(broken, { status: 200, headers: vid })) as any })).rejects.toBeInstanceOf(MediaProviderError);
    expect(fs.readdirSync(dir)).toEqual([]);
  });
  it('abort stops the download and removes the partial file', async () => {
    const dir = tmpDir(); const ac = new AbortController();
    const body = new ReadableStream<Uint8Array>({ pull(c) { c.enqueue(new Uint8Array(100)); ac.abort(); } });
    await expect(downloadVideo(orJob, path.join(dir, 'a.mp4'), { key: 'k', signal: ac.signal, fetch: (async () => new Response(body, { status: 200, headers: vid })) as any })).rejects.toMatchObject({ name: 'AbortError' });
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});
