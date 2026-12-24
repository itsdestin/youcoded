import http from 'node:http';
import net from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
