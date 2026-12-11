// pages sharing task 16: the real gist question of the update check, with a fake fetch (no network).
import { describe, it, expect } from 'vitest';
import { makeGistChecker } from '../src/main/pages/sharing/update-sources';

const G = 'a'.repeat(32);
const mk = (status: number, headers: Record<string, string> = {}, gist: any = {}) => {
  const calls: Array<{ url: string; init: any }> = [];
  const fetchFn = (async (url: string, init: any) => { calls.push({ url, init }); return new Response(status === 304 ? null : '{}', { status, headers }); }) as unknown as typeof fetch;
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
  it('404 and 410 are "gone"; 403 and 429 are the rate answer', async () => {
    expect(await mk(404).check(G)).toEqual({ status: 'gone' });
    expect(await mk(410).check(G)).toEqual({ status: 'gone' });
    expect(await mk(403).check(G)).toEqual({ status: 'rate' });
    expect(await mk(429).check(G)).toEqual({ status: 'rate' });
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
