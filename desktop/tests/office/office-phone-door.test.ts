import http from 'node:http';
import net from 'node:net';
import vm from 'node:vm';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPhoneDoors, setPhoneDoorHandler, PHONE_DOOR_COUNT, type PhoneDoors } from '../../src/main/office/office-phone-door';
import { PHONE_SCRIPT } from '../../src/main/office/office-phone-page';

const PEER = '127.0.0.1';
const freeRange = () => new Promise<number>((r) => { const s = net.createServer().listen(0, PEER, () => { const p = (s.address() as net.AddressInfo).port; s.close(() => r(p)); }); });

function get(port: number, path: string, opts: { headers?: Record<string, string>; from?: string } = {}): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    http.get({ host: PEER, port, path, headers: opts.headers, localAddress: opts.from ?? PEER, agent: false }, (res) => {
      let body = ''; res.on('data', (c) => { body += c; }); res.on('end', () => resolve({ status: res.statusCode!, body, headers: res.headers }));
    }).on('error', reject);
  });
}

describe('the phone door', () => {
  let doors: PhoneDoors;
  let live: Set<string>;
  beforeEach(async () => {
    live = new Set(['a', 'b']);
    setPhoneDoorHandler(async (req) => {
      const u = new URL(req.url);
      return new Response(u.pathname === '/index.html' ? '<head></head>' : `${u.hostname}:${u.pathname}`, { headers: { 'content-type': u.pathname === '/index.html' ? 'text/html' : 'text/plain' } });
    }, '/nowhere');
    doors = createPhoneDoors({ bind: PEER, firstPort: await freeRange(), live: (t) => live.has(t) });
  });
  afterEach(() => doors.stop());
  const open = async (token: string, device = 'phone') => (await doors.open({ token, file: '/x/Plan.docx', device, peer: PEER }))!;
  const media = '/asc/docmedia/media/image1.png';

  it('serves the page only with its key, and puts the phone script first', async () => {
    const { port, key } = await open('a');
    expect((await get(port, '/index.html')).status).toBe(404);
    expect((await get(port, '/index.html?k=wrong')).status).toBe(404);
    const page = await get(port, `/index.html?k=${key}`);
    expect(page.body).toBe(`<head><script src="/yc-key.js"></script><script src="yc-phone.js"></script></head>`);
    expect(page.headers['cache-control']).toBe('no-store');
  });

  it('starts the editor’s numbering past any recovered content, so typing cannot replace a recovered picture', async () => {
    const { port } = await open('a');
    const script = (await get(port, '/yc-key.js')).body;
    const ticks: (() => void)[] = [];
    const counter = { m_nIdCounterEdit: 0, Clear() { this.m_nIdCounterEdit = 0; } };
    const win: Record<string, unknown> = { location: { search: '' }, setInterval: (f: () => void) => ticks.push(f), clearInterval: () => {}, URLSearchParams, Date, Math };
    win.window = win; win.parent = win;
    vm.runInNewContext(script, win);
    ticks[0]();
    win.AscCommon = { g_oIdCounter: counter };
    ticks[0]();
    expect(counter.m_nIdCounterEdit).toBeGreaterThan(1e10);
    counter.Clear(); // the editor does this as it opens
    expect(counter.m_nIdCounterEdit).toBeGreaterThan(1e10);
  });

  it('puts the key script in the inner editor page too, even with its program files zipped ahead of time', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'door-'));
    const main = 'web-apps/apps/documenteditor/main';
    mkdirSync(path.join(root, main), { recursive: true });
    const raw = `<head></head>${'x'.repeat(4000)}`;
    writeFileSync(path.join(root, main, 'index.html'), raw);
    // A later folder: once one of its files arrives as zipped ahead of time, the page before it has had its turn. An early
    // ask keeps that one file's late answer, so every try asks for another.
    const later = 'web-apps/apps/spreadsheeteditor/main';
    mkdirSync(path.join(root, later), { recursive: true });
    for (let i = 0; i < 100; i++) writeFileSync(path.join(root, later, `${i}.js`), 'y'.repeat(4000));
    vi.resetModules(); // the zipping happens once per run of the app
    const fresh = await import('../../src/main/office/office-phone-door');
    fresh.setPhoneDoorHandler(async (req) => new Response(req.url.endsWith('.js') ? 'late'.repeat(1000) : raw, { headers: { 'content-type': req.url.endsWith('.js') ? 'text/javascript' : 'text/html' } }), root);
    const own = fresh.createPhoneDoors({ bind: PEER, firstPort: await freeRange(), live: () => true });
    await own.ready();
    const { port } = (await own.open({ token: 'a', file: '/x/Plan.docx', device: 'phone', peer: PEER }))!;
    const zipped = (at: string) => new Promise<string>((done) => http.get({ host: PEER, port, path: at, headers: { 'accept-encoding': 'gzip' }, agent: false }, (res) => {
      const parts: Buffer[] = []; res.on('data', (c) => parts.push(c)); res.on('end', () => done((res.headers['content-encoding'] ? gunzipSync(Buffer.concat(parts)) : Buffer.concat(parts)).toString()));
    }));
    let next = 0;
    await vi.waitFor(async () => expect(await zipped(`/${later}/${next++}.js`)).toContain('yyy'));
    expect(await zipped(`/${main}/index.html`)).toContain('<head><script src="/yc-key.js"></script>');
    own.stop();
    rmSync(root, { recursive: true, force: true });
  });

  it('gives a document’s pictures only for its key or cookie: a page or app on the phone can forge the rest', async () => {
    const { port, key } = await open('a');
    for (const headers of [{}, { referer: `http://${PEER}:${port}/` }, { host: 'evil.example', referer: 'http://evil.example/' }] as Record<string, string>[]) {
      for (const at of [media, '/%61sc/docmedia/media/image1.png', '/asc%2Fdocmedia/media/image1.png', '/sdkjs/..%2Fasc/docmedia/media/image1.png', '/e1/asc/docmedia/media/image1.png', '/upload/drop'])
        expect((await get(port, at, { headers })).status, at).toBe(404);
    }
    expect((await get(port, media, { headers: { cookie: `yco${port}=${key}` } })).body).toBe(`a:${media}`);
    expect((await get(port, `${media}?k=${key}`)).body).toBe(`a:${media}`);
  });

  it('never keeps a document’s picture for anyone else, however its address was written', async () => {
    const { port, key } = await open('a');
    for (const at of [media, '/%61sc/docmedia/media/image1.png', '/asc%2Fdocmedia/media/image1.png']) expect((await get(port, `${at}?k=${key}`)).status).toBe(200);
    await get(port, `/sdkjs/word/sdk-all.js?k=${key}`);
    expect((await get(port, '/yc-preload.json?word')).body).not.toMatch(/image1|k=/);
    live.delete('a');
    expect((await get(port, '/%61sc/docmedia/media/image1.png')).status).toBe(404);
  });

  it.runIf(process.platform === 'linux')('answers no other device, even with the key', async () => {
    const { port, key } = await open('a');
    expect((await get(port, `/index.html?k=${key}`, { from: '127.0.0.2' })).status).toBe(404);
    doors.moved('phone', '127.0.0.2');
    expect((await get(port, `/index.html?k=${key}`, { from: '127.0.0.2' })).status).toBe(200);
    expect((await get(port, `/index.html?k=${key}`)).status).toBe(404);
  });

  it('gives each document its own port and key, and reuses a port once its document closed', async () => {
    const [a, b] = await Promise.all([open('a'), open('b')]);
    expect(a.port).not.toBe(b.port);
    expect((await get(b.port, `/index.html?k=${a.key}`)).status).toBe(404);
    expect(await open('a')).toEqual(a);
    live.delete('a'); live.add('c');
    const c = await open('c');
    expect(c.port).toBe(a.port);
    expect((await get(c.port, `/index.html?k=${a.key}`)).status).toBe(404);
  });

  it('says so when every port is taken', async () => {
    for (let i = 0; i < PHONE_DOOR_COUNT; i++) { live.add(`t${i}`); await open(`t${i}`); }
    live.add('more');
    expect(await doors.open({ token: 'more', file: '/x/Plan.docx', device: 'phone', peer: PEER })).toBeNull();
  });

  it('answers nothing for a device that was unpaired, and nothing at all once stopped', async () => {
    const a = await open('a'), b = await open('b', 'other');
    doors.dropDevice('phone');
    expect((await get(a.port, `/index.html?k=${a.key}`)).status).toBe(404);
    expect((await get(b.port, `/index.html?k=${b.key}`)).status).toBe(200);
    doors.stop();
    await expect(get(b.port, `/index.html?k=${b.key}`)).rejects.toThrow();
  });

  it('hands out program files ahead of an open, never a document’s', async () => {
    const { port, base, key } = await open('a');
    await get(port, `${base}/sdkjs/word/sdk-all.js`); await get(port, `${media}?k=${key}`);
    const list = JSON.parse((await get(port, '/yc-preload.json?word')).body);
    expect(list).toContain(`${base}/sdkjs/word/sdk-all.js`);
    expect(list).not.toContain(media);
    expect((await get(port, '/sdkjs/word/sdk-all.js')).status).toBe(200);
  });
});

it('PHONE_SCRIPT is valid JavaScript', () => { expect(() => new Function(PHONE_SCRIPT)).not.toThrow(); });
