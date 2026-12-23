// Task 18: the ycwall: request handler (token = host name, the document is the whole site at "/").
import { describe, it, expect } from 'vitest';
import { wallRequestHandler, WALL_SCHEME_PRIVILEGES } from '../../src/main/wall/wall-protocol';
import { createWallRegistry } from '../../src/main/wall/wall-registry';

describe('wallRequestHandler', () => {
  const setup = () => {
    const r = createWallRegistry();
    const o = r.open({ kind: 'page', document: '<p>hello</p>', ownerKey: 'window:1' });
    if (!o.ok) throw new Error('open failed');
    return { r, token: o.token, handle: wallRequestHandler(r) };
  };
  it('serves the document with its headers at ycwall://<token>/', async () => {
    const { token, handle } = setup();
    const res = handle(new Request(`ycwall://${token}/`));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('<p>hello</p>');
    expect(res.headers.get('content-security-policy')).toMatch(/^sandbox /);
  });
  it('answers anything else with the same 404: another path, a query, another method, an unknown token', async () => {
    const { token, handle } = setup();
    const miss = handle(new Request('ycwall://deadbeefdeadbeefdeadbeefdeadbeef/'));
    const headersOf = (res: Response) => JSON.stringify([...res.headers.entries()].sort());
    for (const res of [handle(new Request(`ycwall://${token}/other`)), handle(new Request(`ycwall://${token}/?x=1`)), handle(new Request(`ycwall://${token}/`, { method: 'POST', body: 'x' })), miss]) {
      expect(res.status).toBe(404);
      expect(headersOf(res)).toBe(headersOf(miss));
    }
  });
  it('is registered like office: standard and secure (its own origin per document), with no CSP bypass', () => {
    expect(WALL_SCHEME_PRIVILEGES).toEqual({ scheme: 'ycwall', privileges: { standard: true, secure: true, supportFetchAPI: true } });
  });
});
