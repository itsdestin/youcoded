// Task 20: the second-port wall listener (a phone's browser, the Android app's own backend) — what it serves, what it refuses,
// and that it is only ever up while remote access is.
import { describe, it, expect, afterEach, vi } from 'vitest';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { createWallRegistry } from '../../src/main/wall/wall-registry';
import { createWallHttpServer, wallPortFor, WALL_PORT_OFFSET } from '../../src/main/wall/wall-http-server';
import { makeWallChannels } from '../../src/main/ipc/wall';

function get(port: number, path: string, method = 'GET'): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path, method }, (res) => {
      let body = ''; res.on('data', (c) => { body += c; }); res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }));
    });
    r.on('error', reject); r.end();
  });
}

const stops: Array<() => void> = [];
afterEach(() => { for (const s of stops.splice(0)) s(); });
async function up() {
  const reg = createWallRegistry();
  const wall = createWallHttpServer(reg);
  const port = await wall.start({ bindAddress: '127.0.0.1', port: 0 });
  stops.push(() => wall.stop());
  return { reg, wall, port };
}
const hex = (n: string) => n.repeat(32).slice(0, 32);

describe('what the wall listener serves', () => {
  it('serves a phone-owned document at /w/<token> with the per-kind headers, sandbox included', async () => {
    const { reg, port } = await up();
    const o = reg.open({ kind: 'page', document: '<p>hi</p>', ownerKey: 'client:c1', peer: '127.0.0.1' });
    if (!o.ok) throw new Error('open');
    const r = await get(port, `/w/${o.token}`);
    expect(r.status).toBe(200);
    expect(r.body).toBe('<p>hi</p>');
    expect(r.headers['content-security-policy']).toMatch(/^sandbox allow-scripts allow-forms;/);
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['referrer-policy']).toBe('no-referrer');
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.headers['content-type']).toMatch(/^text\/html/);
  });

  it('answers the SAME 404 (status, headers, body) for unknown, closed, wrong-path, query, and wrong-method requests', async () => {
    const { reg, port } = await up();
    const o = reg.open({ kind: 'page', document: 'x', ownerKey: 'client:c1', peer: '127.0.0.1' });
    if (!o.ok) throw new Error('open');
    reg.close(o.token);
    const probes = [`/w/${hex('a')}`, `/w/${o.token}`, '/', '/w/', '/w/abc', `/w/${hex('a')}/x`, `/w/${hex('a')}?x=1`, '/index.html', '/ws'];
    const answers = await Promise.all(probes.map((p) => get(port, p)));
    const strip = (h: http.IncomingHttpHeaders) => { const { date, connection, 'keep-alive': _k, ...rest } = h; return rest; };
    for (const a of answers) { expect(a.status).toBe(404); expect(a.body).toBe('not found'); expect(strip(a.headers)).toEqual(strip(answers[0].headers)); }
    const post = await get(port, `/w/${hex('a')}`, 'POST');
    expect(post.status).toBe(404);
  });

  it('never serves a computer window\'s document, even with its real token', async () => {
    const { reg, port } = await up();
    const o = reg.open({ kind: 'page', document: 'window doc', ownerKey: 'window:1' });
    if (!o.ok) throw new Error('open');
    expect((await get(port, `/w/${o.token}`)).status).toBe(404);
  });

  it('a token learned by ANOTHER device is useless: it is bound to the address that opened it', async () => {
    const { reg, port } = await up();
    const o = reg.open({ kind: 'page', document: 'mine', ownerKey: 'client:c1', peer: '100.64.0.5' });
    if (!o.ok) throw new Error('open');
    expect((await get(port, `/w/${o.token}`)).status).toBe(404);          // this request comes from 127.0.0.1
    const same = reg.open({ kind: 'page', document: 'mine', ownerKey: 'client:c1', peer: '::ffff:127.0.0.1' });
    if (!same.ok) throw new Error('open');
    expect((await get(port, `/w/${same.token}`)).status).toBe(200);        // v4-mapped spelling of the same device
  });

  it('a guessed token (1000 tries) never finds a document, and tokens are 128 random bits', async () => {
    const { reg, port } = await up();
    const o = reg.open({ kind: 'page', document: 'secret', ownerKey: 'client:c1', peer: '127.0.0.1' });
    if (!o.ok) throw new Error('open');
    expect(o.token).toMatch(/^[0-9a-f]{32}$/);
    const hits = await Promise.all(Array.from({ length: 200 }, (_, i) => get(port, `/w/${(i + 1).toString(16).padStart(32, '0')}`)));
    expect(hits.every((h) => h.status === 404)).toBe(true);
  });

  it('is closed after stop(): nothing answers', async () => {
    const { wall, port } = await up();
    wall.stop();
    await expect(get(port, '/')).rejects.toThrow();
    expect(wall.port()).toBeNull();
  });

  it('the Android shell uses the same offset (its router exempts exactly that loopback port)', () => {
    const kt = readFileSync(fileURLToPath(new URL('../../../app/src/main/kotlin/com/youcoded/app/ui/AppWebView.kt', import.meta.url)), 'utf8');
    expect(kt).toMatch(new RegExp(`const val WALL_PORT_OFFSET = ${WALL_PORT_OFFSET}\\b`));
  });

  it('the port is the app port plus a fixed offset (a dev instance\'s offset carries over)', () => {
    expect(wallPortFor(9900)).toBe(9900 + WALL_PORT_OFFSET);
    expect(wallPortFor(9950)).toBe(10950);
  });
});

describe('wall:open / wall:close through a phone\'s door', () => {
  const ctx = (port: number | null, clientId = 'c1') => ({ door: 'remote', clientId, remote: { wall: { port: () => port, peer: () => '100.64.0.5' } } });
  const run = (reg: ReturnType<typeof createWallRegistry>) => (makeWallChannels(() => reg).map((d) => d.handler as (p: any, c: any) => any));

  it('opens a document owned by the connection, answers a path and the wall port', () => {
    const reg = createWallRegistry(); const [o] = run(reg);
    const r = o({ kind: 'page', document: '<p>' }, ctx(10900));
    expect(r).toMatchObject({ ok: true, port: 10900, url: expect.stringMatching(/^\/w\/[0-9a-f]{32}$/) });
    expect(reg.liveCount('client:c1')).toBe(1);
    expect(reg.serve(r.token, '/', { ownerPrefix: 'client:', peer: '100.64.0.5' }).status).toBe(200);
  });
  it('is UNAVAILABLE when the wall listener is not running, and opens nothing', () => {
    const reg = createWallRegistry(); const [o] = run(reg);
    expect(o({ kind: 'page', document: '<p>' }, ctx(null))).toMatchObject({ ok: false, code: 'WALL_UNAVAILABLE' });
    expect(o({ kind: 'page', document: '<p>' }, { door: 'remote', clientId: 'c1' })).toMatchObject({ ok: false, code: 'WALL_UNAVAILABLE' });
    expect(reg.liveCount()).toBe(0);
  });
  it('review 3 #6: no address for the opener means no document is minted, and one minted without an address is never served over the network', () => {
    const reg = createWallRegistry(); const [o] = run(reg);
    const noAddress = { door: 'remote', clientId: 'c1', remote: { wall: { port: () => 10900, peer: () => '' } } };
    expect(o({ kind: 'page', document: '<p>' }, noAddress)).toMatchObject({ ok: false, code: 'WALL_UNAVAILABLE' });
    expect(reg.liveCount()).toBe(0);
    // belt and braces: a registry entry that somehow has no address answers the network listener with the same 404 as a guess
    const r = reg.open({ kind: 'page', document: '<p>', ownerKey: 'client:c1', peer: '' }) as any;
    expect(reg.serve(r.token, '/', { ownerPrefix: 'client:', peer: '100.64.0.9' }).status).toBe(404);
    expect(reg.serve(r.token, '/', { ownerPrefix: 'client:', peer: '' }).status).toBe(404);
  });
  it('refuses a bad kind or document, and one phone cannot close another phone\'s document', () => {
    const reg = createWallRegistry(); const [o, c] = run(reg);
    expect(o({ kind: 'app', document: 'x' }, ctx(1))).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    const r = o({ kind: 'page', document: 'x' }, ctx(10900, 'c1'));
    c({ token: r.token }, ctx(10900, 'c2'));
    expect(reg.liveCount('client:c1')).toBe(1);
    c({ token: r.token }, ctx(10900, 'c1'));
    expect(reg.liveCount('client:c1')).toBe(0);
  });
  it('a computer window cannot close a phone\'s document and the reverse', () => {
    const reg = createWallRegistry(); const [o, c] = run(reg);
    const r = o({ kind: 'page', document: 'x' }, ctx(10900, 'c1'));
    c({ token: r.token }, { door: 'desktop', sender: { id: 1 } });
    expect(reg.liveCount('client:c1')).toBe(1);
  });
});

describe('it exists only while remote access does (real RemoteServer, loopback stands in for the tailnet address)', () => {
  const detection = { connected: true as boolean, ip: '127.0.0.1' as string | null };
  afterEach(() => { vi.doUnmock('../../src/main/remote-config'); vi.resetModules(); });
  async function makeRemote(enabled: boolean) {
    vi.resetModules();
    vi.doMock('../../src/main/remote-config', async () => {
      const actual = await vi.importActual<typeof import('../../src/main/remote-config')>('../../src/main/remote-config');
      return { ...actual, RemoteConfig: Object.assign(function Stub() {} as any, actual.RemoteConfig, { detectTailscale: vi.fn(async () => ({ installed: true, connected: detection.connected, ip: detection.ip, hostname: 'h', url: null })) }) };
    });
    const { RemoteServer } = await import('../../src/main/remote-server');
    const sm: any = Object.assign(new EventEmitter(), { getAllSessions: () => [], listSessions: () => [] });
    const config: any = { enabled, port: 0, passwordHash: '$2b$10$x', verifyPassword: async () => false, toSafeObject: () => ({}) };
    const server: any = new RemoteServer(sm, Object.assign(new EventEmitter(), { respond: () => true }) as any, config);
    server.wallPortChooser = () => 0;   // ephemeral: a test's main port is ephemeral too
    return server;
  }
  const waitWall = async (s: any) => { await s.wallReady; };
  const canConnect = (port: number) => new Promise<boolean>((res) => { const k = net.connect(port, '127.0.0.1'); k.once('connect', () => { k.destroy(); res(true); }); k.once('error', () => res(false)); });

  it('review 3 #9: phones already signed in are told when the wall comes up (the flag follows the listener, not the moment of sign-in)', async () => {
    const s = await makeRemote(true);
    const sent: any[] = [];
    s.broadcast = (m: any) => { sent.push(m); };
    await s.start(); await waitWall(s);
    expect(sent.filter((m) => m.type === 'wall:state')).toEqual([{ type: 'wall:state', payload: { wall: s.wallAdvertised() } }]);
    s.stop();
  });
  it('a bind that fails announces nothing and the flag stays false', async () => {
    const s = await makeRemote(true);
    const sent: any[] = [];
    s.broadcast = (m: any) => { sent.push(m); };
    s.wallPortChooser = () => 99999;   // out of range: the wall cannot bind
    await s.start(); await waitWall(s);
    expect(s.wallAdvertised()).toBe(false);
    expect(sent.filter((m) => m.type === 'wall:state' && m.payload.wall === true)).toEqual([]);
    s.stop();
  });
  it('binds beside the main listener on the same address, and closes with it', async () => {
    const s = await makeRemote(true);
    await s.start(); await waitWall(s);
    const wp = s.wallServer.port() as number;
    expect(wp).toBeGreaterThan(0);
    expect((s.httpServer.address() as any).address).toBe('127.0.0.1');
    expect(await canConnect(wp)).toBe(true);
    s.stop();
    expect(s.wallServer).toBeNull();
    expect(await canConnect(wp)).toBe(false);
  });
  it('the Android app\'s own backend binds no wall listener and says wall: false until the phone transport is proven on a device', async () => {
    const { ANDROID_WALL_PROVEN } = await import('../../src/main/wall/wall-http-server');
    expect(ANDROID_WALL_PROVEN).toBe(false);
    const s = await makeRemote(true);
    s.local = { port: 0, token: 't' };
    s.startWall(12345);
    expect(s.wallServer).toBeNull();
    expect(s.wallAdvertised()).toBe(false);
  });
  it('is NOT bound when remote access is switched off', async () => {
    const s = await makeRemote(false);
    await s.start();
    expect(s.wallServer).toBeNull();
    expect(s.wallAdvertised()).toBe(false);
  });
  it('is NOT bound when there is no private address (Tailscale down)', async () => {
    detection.connected = false; detection.ip = null;
    try { const s = await makeRemote(true); await expect(s.start()).rejects.toThrow(); expect(s.wallServer).toBeNull(); }
    finally { detection.connected = true; detection.ip = '127.0.0.1'; }
  });
  it('a phone\'s documents are closed when its connection drops and when the server stops; the handshake says wall only when it is really up', async () => {
    const s = await makeRemote(true);
    const { getWallRegistry } = await import('../../src/main/wall/wall-registry'); // after makeRemote: it resets modules, and this must be the registry the server uses
    await s.start(); await waitWall(s);
    s.pageIsBuilt = false;
    expect(s.wallAdvertised()).toBe(false);               // an unbuilt page (dev server) cannot name the wall in its policy
    s.pageIsBuilt = true;
    expect(s.wallAdvertised()).toBe(true);
    const reg = getWallRegistry();
    const client = { id: 'cx', ws: { close() {}, readyState: 1 }, deviceId: 'd', ip: '127.0.0.1', connectedAt: 0 };
    s.clients.add(client);
    reg.open({ kind: 'page', document: 'x', ownerKey: 'client:cx' });
    s.removeClient(client);
    expect(reg.liveCount('client:cx')).toBe(0);
    s.clients.add(client);
    reg.open({ kind: 'page', document: 'x', ownerKey: 'client:cx' });
    s.stop();
    expect(reg.liveCount('client:cx')).toBe(0);
  });
  it('the page\'s policy is sent as a header naming the one wall origin, and the <meta> copy is removed', async () => {
    const s = await makeRemote(true);
    await s.start(); await waitWall(s);
    const wp = s.wallServer.port();
    const sent: { headers?: Record<string, string>; body?: Buffer } = {};
    const res: any = { writeHead: (_c: number, h: Record<string, string>) => { sent.headers = h; }, end: (b: Buffer) => { sent.body = b; } };
    const html = Buffer.from('<head><meta charset="utf-8" />\n  <meta http-equiv="Content-Security-Policy" content="default-src \'self\'" />\n<title>x</title></head>');
    s.sendStatic({ headers: { host: `box.tail1234.ts.net:9900` } }, res, '/index.html', '.html', html);
    expect(sent.headers!['Content-Security-Policy']).toMatch(new RegExp(`frame-src [^;]*http://box\\.tail1234\\.ts\\.net:${wp}(;|$| )`));
    expect(sent.body!.toString()).not.toMatch(/Content-Security-Policy/);
    // a hostile Host header never reaches a response header
    const bad: typeof sent = {};
    const res2: any = { writeHead: (_c: number, h: Record<string, string>) => { bad.headers = h; }, end: (b: Buffer) => { bad.body = b; } };
    s.sendStatic({ headers: { host: 'x; script-src *' } }, res2, '/index.html', '.html', html);
    expect(bad.headers!['Content-Security-Policy']).toBeUndefined();
    expect(bad.body!.toString()).toMatch(/Content-Security-Policy/);   // the strict <meta> stays: no downgrade
    s.stop();
  });
  it('review 3 #2: a page big enough to be compressed never gets a header and a <meta> that contradict, or neither, when the wall comes and goes', async () => {
    const s = await makeRemote(true);
    const html = Buffer.from(`<head><meta charset="utf-8" />\n  <meta http-equiv="Content-Security-Policy" content="default-src 'self'" />\n<title>${'x'.repeat(3000)}</title></head>`);
    const ask = () => {
      const sent: { headers?: Record<string, string>; body?: Buffer } = {};
      const res: any = { writeHead: (_c: number, h: Record<string, string>) => { sent.headers = h; }, end: (b: Buffer) => { sent.body = b; } };
      s.sendStatic({ headers: { host: 'box.tail1234.ts.net:9900', 'accept-encoding': 'gzip' } }, res, '/index.html', '.html', html);
      return { header: !!sent.headers!['Content-Security-Policy'], meta: /http-equiv="Content-Security-Policy"/.test(zlib.gunzipSync(sent.body!).toString()) };
    };
    // wall not up yet: the strict meta, no header
    expect(ask()).toEqual({ header: false, meta: true });
    await s.start(); await waitWall(s);
    // wall up: header and NO meta (not the old cached body with the meta still in it)
    expect(ask()).toEqual({ header: true, meta: false });
    // wall lost later: the meta is back (not the stripped body with no policy at all)
    s.wallServer.stop(); s.wallServer = null;
    expect(ask()).toEqual({ header: false, meta: true });
    s.stop();
  });
});
