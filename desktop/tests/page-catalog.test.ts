// The marketplace's list of public pages (task 22): hostile rows are dropped, the list is cached like the skills catalog,
// offline shows the last saved copy, and only the Worker's host is ever asked.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PageCatalog, parseCatalogPages, MAX_LIST_BYTES, MAX_ROWS, ROW_BYTES_BUDGET, OFFLINE_MEMORY_MS } from '../src/main/pages/sharing/page-catalog';

const good = (over: Record<string, unknown> = {}, page: Record<string, unknown> = {}) => ({
  id: 'money-3f9a2c', type: 'page', displayName: 'Money', description: 'Bills.', author: 'sam',
  catalog: { itemType: 'page', sourceCommit: 'c'.repeat(40), page: { contentId: 'sha256:' + 'a'.repeat(64), displayVersion: 3, minApp: '1.3.0', icon: 'money', programs: true, connections: [{ id: 'p', kind: 'open' }], fileHashes: { 'package.page': 'b'.repeat(64) }, ...page } },
  ...over,
});

describe('parseCatalogPages', () => {
  it('reads a good row', () => {
    const [p] = parseCatalogPages([good()]);
    expect(p).toMatchObject({ id: 'money-3f9a2c', name: 'Money', owner: 'sam', version: 3, icon: 'money', programs: true });
    expect(p!.connections).toEqual([{ id: 'p', kind: 'open' }]);
  });
  it('drops every hostile or broken row and keeps the good one beside them', () => {
    const rows = [
      good({ id: '../x-aaaaaa' }), good({ id: 'UPPER-aaaaaa' }), good({ id: 'money-3f9a2c', author: 'a b' }), good({ id: 'a-bbbbbb', author: '<script>' }),
      good({ id: 'c-cccccc' }, { contentId: 'sha256:short' }), good({ id: 'd-dddddd' }, { displayVersion: 0 }), good({ id: 'e-eeeeee' }, { displayVersion: '3' }),
      good({ id: 'f-ffffff' }, { minApp: 'newest' }), good({ id: 'g-gggggg' }, { fileHashes: {} }),
      good({ id: 'h-hhhhhh', displayName: 'x'.repeat(500) }), good({ id: 'i-iiiiii', description: 'y'.repeat(5000) }),
      { id: 'j-jjjjjj', catalog: { itemType: 'plugin' } }, null, 'text', 7, { id: 'k-kkkkkk' },
      good({ id: 'l-llllll', catalog: { itemType: 'page', sourceCommit: 'main', page: {} } }),
      good({ id: 'money-3f9a2c' }),
    ];
    const out = parseCatalogPages(rows);
    expect(out.map((p) => p.id)).toEqual(['money-3f9a2c']);
    expect(out[0]!.owner).toBe('sam');
  });
  it('a duplicate id keeps the first; a list that is not a list is empty; an unknown icon is the plain one; a bad connection line is dropped by the app\'s own parser', () => {
    expect(parseCatalogPages([good(), good({ displayName: 'Other' })])).toHaveLength(1);
    expect(parseCatalogPages({ entries: [] })).toEqual([]);
    expect(parseCatalogPages([good({}, { icon: 'skull' })])[0]!.icon).toBe('page');
    expect(parseCatalogPages([good({}, { connections: [{ id: 'z', kind: 'nonsense' }, 'x'] })])[0]!.connections).toEqual([]);
  });
});

describe('PageCatalog', () => {
  let dir: string; let urls: string[]; let respond: (url: string, init: any) => Response | Promise<Response>;
  const fetchFn = (async (url: string, init: any) => { urls.push(`${url}`); return respond(url, init); }) as unknown as typeof fetch;
  let clock: number;
  const make = () => new PageCatalog({ fetchFn, cacheDir: dir, now: () => clock });
  const list = (entries: unknown[], etag = '"pages-1"') => new Response(JSON.stringify({ entries }), { status: 200, headers: { etag } });
  beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), 'page-catalog-')); urls = []; clock = 1_000_000; respond = () => list([good()]); });
  afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

  it('fetches from the Worker\'s pages list only, saves it beside the skills catalog cache, and uses it for an hour', async () => {
    const c = make();
    expect(await c.read()).toMatchObject({ ok: true, offline: false, pages: [{ id: 'money-3f9a2c' }] });
    expect(urls).toEqual(['https://api.youcoded.ai/catalog/pages']);
    expect(JSON.parse(readFileSync(path.join(dir, 'pages-catalog.json'), 'utf8'))).toMatchObject({ etag: '"pages-1"', fetchedAt: clock });
    clock += 30 * 60_000;
    await make().read();
    expect(urls).toHaveLength(1);
  });
  it('asks again after an hour with If-None-Match and treats 304 as "unchanged"', async () => {
    await make().read();
    clock += 2 * 60 * 60_000;
    let sent: any; respond = (_u, init) => { sent = init; return new Response(null, { status: 304 }); };
    expect(await make().read()).toMatchObject({ ok: true, offline: false, pages: [{ id: 'money-3f9a2c' }] });
    expect(sent.headers['If-None-Match']).toBe('"pages-1"');
    expect(sent.redirect).toBe('error');
  });
  it('offline shows the last saved copy (marked offline), or says nothing is known when nothing was ever saved', async () => {
    expect(await make().read()).toMatchObject({ ok: true }); // saved
    clock += 5 * 60 * 60_000;
    respond = () => { throw new TypeError('fetch failed'); };
    expect(await make().read()).toMatchObject({ ok: true, offline: true, pages: [{ id: 'money-3f9a2c' }] });
    rmSync(path.join(dir, 'pages-catalog.json'));
    expect(await make().read()).toEqual({ ok: false });
  });
  it('a 503 (the Worker\'s kill switch), a non-JSON answer and a too-large answer all read as unavailable', async () => {
    respond = () => new Response('off', { status: 503 });
    expect(await make().read()).toEqual({ ok: false });
    respond = () => new Response('<html>', { status: 200 });
    expect(await make().read()).toEqual({ ok: false });
    respond = () => new Response('x'.repeat(MAX_LIST_BYTES + 1024), { status: 200 });
    expect(await make().read()).toEqual({ ok: false });
    expect(existsSync(path.join(dir, 'pages-catalog.json'))).toBe(false); // nothing bad was saved
  });
  it('lookup finds a listing by id, refuses an id that is not a page id without any request, and a damaged saved copy reads as nothing', async () => {
    const c = make();
    expect((await c.lookup('money-3f9a2c'))?.name).toBe('Money');
    expect(await c.lookup('nope-aaaaaa')).toBeNull();
    urls.length = 0;
    expect(await c.lookup('../../etc')).toBeNull();
    expect(urls).toEqual([]);
    writeFileSync(path.join(dir, 'pages-catalog.json'), '{not json'); clock += 9e9; respond = () => { throw new Error('down'); };
    expect(await make().read()).toEqual({ ok: false });
  });
  it('install counts come from the Worker\'s public counts; a page nobody added is 0; unreadable is null (never invented)', async () => {
    respond = () => new Response(JSON.stringify({ plugins: { 'money-3f9a2c': { installs: 128 }, 'bad-aaaaaa': { installs: -4 } } }), { status: 200 });
    const c = make();
    expect(await c.installs('money-3f9a2c')).toBe(128);
    expect(await c.installs('other-bbbbbb')).toBe(0);
    expect(await c.installs('bad-aaaaaa')).toBe(0);
    expect(urls).toEqual(['https://api.youcoded.ai/stats']);
    respond = () => { throw new Error('offline'); };
    expect(await make().installs('money-3f9a2c')).toBeNull();
    expect(await make().installs('not a page id')).toBeNull();
  });
  it('review 3 #11: after a failure the app does not wait on the network again for a minute (listing page makes several calls)', async () => {
    await make().read();                       // saved copy exists
    clock += 5 * 60 * 60_000;                  // stale
    let calls = 0; respond = () => { calls++; throw new TypeError('fetch failed'); };
    const c = make();
    expect(await c.read()).toMatchObject({ ok: true, offline: true });
    expect(calls).toBe(1);
    expect(await c.lookup('money-3f9a2c')).toMatchObject({ id: 'money-3f9a2c' });
    expect(await c.read()).toMatchObject({ ok: true, offline: true });
    expect(calls).toBe(1);                     // no second wait
    clock += OFFLINE_MEMORY_MS + 1;
    await c.read();
    expect(calls).toBe(2);                     // asks again once the minute is up
    // and a success clears the memory
    respond = () => list([good()]);
    clock += OFFLINE_MEMORY_MS + 1;
    expect(await c.read()).toMatchObject({ ok: true, offline: false });
  });
  it('review 3 #11: with nothing saved an offline answer is also remembered for the minute', async () => {
    let calls = 0; respond = () => { calls++; throw new TypeError('fetch failed'); };
    const c = make();
    expect(await c.read()).toEqual({ ok: false });
    expect(await c.read()).toEqual({ ok: false });
    expect(calls).toBe(1);
  });
  it('review 3 #11: a failed install count is remembered for the minute too', async () => {
    let calls = 0; respond = () => { calls++; throw new Error('offline'); };
    const c = make();
    expect(await c.installs('money-3f9a2c')).toBeNull();
    expect(await c.installs('money-3f9a2c')).toBeNull();
    expect(await c.installs('other-bbbbbb')).toBeNull();
    expect(calls).toBe(1);
    clock += OFFLINE_MEMORY_MS + 1;
    await c.installs('money-3f9a2c');
    expect(calls).toBe(2);
  });
  it('review 3 #11: the byte cap fits the row cap (a full list of ordinary rows is not refused for size)', () => {
    expect(MAX_LIST_BYTES).toBeGreaterThanOrEqual(MAX_ROWS * ROW_BYTES_BUDGET);
    const row = JSON.stringify(good({}, { connections: Array.from({ length: 20 }, (_, i) => ({ id: `p${i}`, kind: 'open' })) }));
    expect(row.length).toBeLessThanOrEqual(ROW_BYTES_BUDGET);
  });
});
