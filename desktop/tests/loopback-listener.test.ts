// The sign-in listener must answer on "localhost" however the device looks that name up, and must come back after
// its sockets were taken away (what iOS does to a suspended app). See src/main/providers/loopback-listener.ts.
import { describe, it, expect } from 'vitest';
import http from 'node:http';
import net from 'node:net';
import { listenLoopback, listenLoopbackSockets, reviveSignInListeners } from '../src/main/providers/loopback-listener';

const get = (host: string, port: number) => new Promise<string>((resolve, reject) => {
  http.get({ host, port, path: '/', agent: false }, (res) => { let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve(b)); }).on('error', reject);
});
const ipv6 = await new Promise<boolean>((resolve) => {
  const s = net.createServer(); s.once('error', () => resolve(false)); s.listen(0, '::1', () => s.close(() => resolve(true)));
});

describe('sign-in loopback listener', () => {
  it('answers on the IPv4 loopback, and on the IPv6 one at the same port where the machine has it', async () => {
    const l = await listenLoopback(0, (_req, res) => { res.setHeader('connection', 'close'); res.end('hi'); });
    const { port } = l.address() as { port: number };
    expect(await get('127.0.0.1', port)).toBe('hi');
    if (ipv6) expect(await get('::1', port)).toBe('hi');
    await new Promise<void>((r) => l.close(() => r()));
    await expect(get('127.0.0.1', port)).rejects.toThrow();
  });

  it('leaves a healthy listener alone and reopens one whose sockets were taken away, on the same port', async () => {
    const created: http.Server[] = [];
    const real = http.createServer;
    (http as { createServer: unknown }).createServer = (...a: unknown[]) => { const s = (real as (...x: unknown[]) => http.Server)(...a); created.push(s); return s; };
    try {
      const l = await listenLoopback(0, (_req, res) => { res.setHeader('connection', 'close'); res.end('hi'); });
      const { port } = l.address() as { port: number };
      expect(await l.revive()).toBe(false);
      // Stand-in for iOS reclaiming the sockets: the listener object knows nothing, but nobody is listening.
      await Promise.all(created.map((s) => new Promise<void>((r) => s.close(() => r()))));
      await expect(get('127.0.0.1', port)).rejects.toThrow();
      await reviveSignInListeners();
      expect(await get('127.0.0.1', port)).toBe('hi');
      await new Promise<void>((r) => l.close(() => r()));
      expect(await l.revive()).toBe(false);
      await expect(get('127.0.0.1', port)).rejects.toThrow();
    } finally { (http as { createServer: unknown }).createServer = real; }
  });

  it('passes raw connections on for the iPhone\'s Claude Code sign-in, on both loopback addresses', async () => {
    const l = await listenLoopbackSockets(0, (socket) => { socket.on('error', () => {}); socket.once('data', () => socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nhi')); });
    const { port } = l.address() as { port: number };
    expect(await get('127.0.0.1', port)).toBe('hi');
    if (ipv6) expect(await get('::1', port)).toBe('hi');
    expect(await l.revive()).toBe(false);
    await new Promise<void>((r) => l.close(() => r()));
  });

  it('can drop a raw connection that never ended, which would otherwise hold the port for good', async () => {
    const l = await listenLoopbackSockets(0, (socket) => { socket.on('error', () => {}); });
    const { port } = l.address() as { port: number };
    const stale = net.connect({ host: '127.0.0.1', port }); stale.on('error', () => {});
    await new Promise<void>((r) => stale.once('connect', () => r()));
    const gone = new Promise<void>((r) => stale.once('close', () => r()));
    await new Promise((r) => setTimeout(r, 50)); // settle: the listener's side accepts a moment after the client connects
    l.closeAllConnections();
    await gone;
    await new Promise<void>((r) => l.close(() => r()));
  });
});
