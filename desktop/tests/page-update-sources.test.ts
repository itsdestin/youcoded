// pages sharing task 16: the real gist question of the update check, with a fake fetch (no network).
import { describe, it, expect } from 'vitest';
import { makeGistChecker } from '../src/main/pages/sharing/update-sources';

const G = 'a'.repeat(32);
const mk = (status: number, headers: Record<string, string> = {}, gist: any = {}, body = '{}') => {
  const calls: Array<{ url: string; init: any }> = [];
  const fetchFn = (async (url: string, init: any) => { calls.push({ url, init }); return new Response(status === 304 ? null : body, { status, headers }); }) as unknown as typeof fetch;
  return { calls, check: makeGistChecker({ fetchFn, gist: { client: { api: async () => ({ status: 404, json: {} }) } as any, fetchRaw: async () => ({ status: 404, text: '' }), ...gist } }) };
};

describe('gist update question', () => {
  it('sends the remembered ETag, refuses redirects, and says "unchanged" on 304', async () => {
    const h = mk(304);
    expect(await h.check(G, 'W/"x"')).toEqual({ status: 'unchanged' });
    expect(h.calls[0].url).toBe(`https://api.github.com/gists/${G}`);
    expect(h.calls[0].init.headers['If-None-Match']).toBe('W/"x"');
    expect(h.calls[0].init.redirect).toBe('error');
  });
  it('404 and 410 are "gone"; 429 and a 403 that really says "rate limit" are the rate answer', async () => {
    expect(await mk(404).check(G)).toEqual({ status: 'gone' });
    expect(await mk(410).check(G)).toEqual({ status: 'gone' });
    expect(await mk(429).check(G)).toEqual({ status: 'rate' });
    expect(await mk(403, { 'x-ratelimit-remaining': '0' }).check(G)).toEqual({ status: 'rate' });
    expect(await mk(403, {}, {}, '{"message":"API rate limit exceeded for 1.2.3.4."}').check(G)).toEqual({ status: 'rate' });
  });
  it('a 403 that is not a rate limit (a blocked gist) is an error for that page only, not a pause for every page', async () => {
    await expect(mk(403, { 'x-ratelimit-remaining': '57' }, {}, '{"message":"Repository access blocked"}').check(G)).rejects.toThrow();
    await expect(mk(403).check(G)).rejects.toThrow();
  });
  it('the question gives up on its own if GitHub never answers', async () => {
    const h = mk(304);
    await h.check(G, 'W/"x"');
    expect(h.calls[0].init.signal).toBeInstanceOf(AbortSignal);
  });
  it('an id that is not a gist id is never requested', async () => {
    const h = mk(200);
    expect(await h.check('../../user')).toEqual({ status: 'gone' });
    expect(h.calls).toEqual([]);
  });
  it('a server error is thrown (the checker skips that page), not mistaken for "gone"', async () => {
    await expect(mk(500).check(G)).rejects.toThrow();
  });
  it('a 200 reads the package from one revision and returns the new ETag with the bytes', async () => {
    const payload = Buffer.from('package bytes');
    const gistApi = { status: 200, json: { history: [{ version: 'r1' }], owner: { login: 'sam' }, files: { 'package.000': { raw_url: 'https://gist.githubusercontent.com/sam/x/raw/r1/package.000' } } } };
    const h = mk(200, { etag: 'W/"new"' }, { client: { api: async () => gistApi } as any, fetchRaw: async () => ({ status: 200, text: payload.toString('base64') }) });
    const r = await h.check(G);
    expect(r).toMatchObject({ status: 'ok', etag: 'W/"new"' });
    expect(Buffer.from((r as any).bytes).toString()).toBe('package bytes');
  });
  it('a failure while reading the package is thrown (the checker skips the page), never taken for "gone"', async () => {
    const h = mk(200, {}, { client: { api: async () => { throw new Error('offline'); } } as any });
    await expect(h.check(G)).rejects.toThrow();
  });
});
