// Pins the app side of the sign-in binding: a loopback-only one-shot listener and the poll body.
import { describe, it, expect, vi, afterEach } from 'vitest';
import http from 'http';
import { startSigninListener, type SigninListener } from '../src/main/signin-loopback';
import { createMarketplaceApiClient } from '../src/renderer/state/marketplace-api-client';

const SECRET = 'a1'.repeat(32);
const get = (port: number, path: string, method = 'GET') => new Promise<{ status: number; body: string }>((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port, path, method }, (res) => {
    let body = ''; res.on('data', (c) => { body += c; }); res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
  });
  req.on('error', reject); req.end();
});
// WHY "is it OUR listener" and not "does anything answer" (a flaky port conflict under load): once a listener has closed, its port number is free, and another process on a busy machine (another test file's server, a dev
// server) can take that very port within milliseconds; connecting then succeeds and the old check said "still open". Only this listener answers a well-formed sign-in request with the 200 'return to YouCoded' page, so
// "closed" means: refused, reset, or answered by something that is not that page.
const FRESH = 'c3'.repeat(32);
const isOurs = (port: number): Promise<boolean> => get(port, '/youcoded-signin?secret=' + FRESH).then((r) => r.status === 200 && r.body.includes('return to YouCoded'), () => false);
const refused = async (port: number): Promise<boolean> => !(await isOurs(port));

// WHY: polling with the real secret would hand the secret to a still-open listener; probe with a made-up well-formed one (the listener only queues it).
const gone = refused;

let open: SigninListener | null = null;
afterEach(() => { open?.close(); open = null; vi.useRealTimers(); });

describe('sign-in loopback listener', () => {
  // The browser reaching the listener brings YouCoded back on the phone: once per sign-in, never for a refused
  // request.
  it('tells the app the browser arrived once, and not for refused requests', async () => {
    const arrived = vi.fn();
    open = await startSigninListener(undefined, arrived);
    await get(open.port, '/youcoded-signin?secret=abc');
    await get(open.port, '/other?secret=' + SECRET);
    expect(arrived).not.toHaveBeenCalled();
    await get(open.port, '/youcoded-signin?secret=' + SECRET);
    await get(open.port, '/youcoded-signin?secret=' + 'b2'.repeat(32));
    expect(arrived).toHaveBeenCalledTimes(1);
  });

  // A listen on a port Windows keeps reserved fails with EACCES; the listener must try another port.
  it.each(['EACCES', 'EADDRINUSE'])('retries on another port when the first listen fails with %s', async (code) => {
    const real = http.Server.prototype.listen;
    const spy = vi.spyOn(http.Server.prototype, 'listen').mockImplementationOnce(function (this: http.Server) {
      process.nextTick(() => this.emit('error', Object.assign(new Error(`listen ${code} 127.0.0.1:49831`), { code })));
      return this;
    });
    try {
      open = await startSigninListener();
      // Not exactly 2: the next random port can also be taken, and it rightly tries a third.
      expect(spy.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect((await get(open.port, '/')).status).toBe(404); // really listening
    } finally { spy.mockRestore(); expect(http.Server.prototype.listen).toBe(real); }
  });

  it('still fails straight away on any other listen error', async () => {
    const spy = vi.spyOn(http.Server.prototype, 'listen').mockImplementationOnce(function (this: http.Server) {
      process.nextTick(() => this.emit('error', Object.assign(new Error('boom'), { code: 'EMFILE' })));
      return this;
    });
    try { await expect(startSigninListener()).rejects.toThrow('boom'); expect(spy).toHaveBeenCalledTimes(1); } finally { spy.mockRestore(); }
  });

  it('binds 127.0.0.1 only, on a high port', async () => {
    open = await startSigninListener();
    expect(open.port).toBeGreaterThanOrEqual(1024);
    const addr = (open as any).port;
    expect(addr).toBeGreaterThan(0);
    // Not reachable through the machine's other addresses.
    const { networkInterfaces } = await import('os');
    const other = Object.values(networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal);
    if (other) expect(await new Promise<boolean>((r) => { const q = http.get({ host: other.address, port: open!.port, path: '/' }, () => r(false)); q.on('error', () => r(true)); })).toBe(true);
  });

  it('rejects bad secrets, wrong paths and wrong methods, and stays open', async () => {
    open = await startSigninListener();
    for (const p of ['/youcoded-signin', '/youcoded-signin?secret=abc', '/youcoded-signin?secret=' + 'g'.repeat(64), '/youcoded-signin?secret=' + SECRET + '00', '/other?secret=' + SECRET, '/']) {
      expect((await get(open.port, p)).status, p).toBe(404);
    }
    expect((await get(open.port, '/youcoded-signin?secret=' + SECRET, 'POST')).status).toBe(404);
    expect(open.take()).toBeNull();
  });

  it('queues every well-formed secret and keeps waiting (junk cannot block the real one)', async () => {
    open = await startSigninListener();
    const port = open.port;
    const junk = 'b2'.repeat(32);
    const r = await get(port, '/youcoded-signin?secret=' + junk);
    expect(r.status).toBe(200);
    expect(r.body).toContain('return to YouCoded');
    expect(r.body).not.toMatch(/https?:\/\/|<script|<img|<link/i);
    expect((await get(port, '/youcoded-signin?secret=' + SECRET)).status).toBe(200);
    expect(open.take()).toBe(junk);
    expect(open.take()).toBe(SECRET);
    expect(open.take()).toBeNull();
    expect(open.isClosed()).toBe(false);
    open.close();
    expect(open.isClosed()).toBe(true);
    // WHY waitFor: a fixed pause outruns a busy machine; wait until the listener has actually closed.
    await vi.waitFor(async () => expect(await refused(port)).toBe(true));
  });

  it('a closed listener counts as closed even when another process has taken its port number (what a busy machine does)', async () => {
    open = await startSigninListener(); const port = open.port; open.close();
    await vi.waitFor(async () => expect(await isOurs(port)).toBe(false));
    const stranger = http.createServer((_q, res) => { res.writeHead(200); res.end('something else'); });
    await new Promise<void>((r, j) => { stranger.once('error', j); stranger.listen(port, '127.0.0.1', r); });
    try { expect(await refused(port)).toBe(true); } finally { stranger.close(); stranger.closeAllConnections?.(); }
  });
  it('closes by itself after its time limit with no secret', async () => {
    open = await startSigninListener(150);
    const port = open.port;
    // (the listener's own state first: probing a still-open listener would hand it a secret to queue, and the nothing-was-taken check below would then fail)
    await vi.waitFor(() => expect(open!.isClosed()).toBe(true), { timeout: 3000 });
    expect(open.take()).toBeNull();
    await vi.waitFor(async () => expect(await gone(port)).toBe(true), { timeout: 3000 });
  });
});

describe('sign-in requests carry the binding', () => {
  const mk = () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ device_code: 'd', user_code: 'U', auth_url: 'x', expires_in: 9 })));
    vi.stubGlobal('fetch', fetchMock);
    return { fetchMock, client: createMarketplaceApiClient({ host: 'https://h.example', getToken: () => null }) };
  };
  afterEach(() => vi.unstubAllGlobals());

  it('start sends the loopback port; poll sends the secret once known', async () => {
    const { fetchMock, client } = mk();
    await client.authStart(43210);
    expect(JSON.parse((fetchMock.mock.calls[0] as any)[1].body)).toEqual({ loopback_port: 43210 });
    await client.authPoll('d', SECRET);
    expect(JSON.parse((fetchMock.mock.calls[1] as any)[1].body)).toEqual({ device_code: 'd', loopback_secret: SECRET });
  });

  it('without a secret the poll body is the old one', async () => {
    const { fetchMock, client } = mk();
    await client.authPoll('d');
    expect(JSON.parse((fetchMock.mock.calls[0] as any)[1].body)).toEqual({ device_code: 'd' });
  });
});
