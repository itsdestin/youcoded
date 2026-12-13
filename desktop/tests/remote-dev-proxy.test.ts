// Pins CodeQL #34: the dev proxy must never be steered to another host by a request path like '//host/x'.
import { describe, it, expect, afterEach } from 'vitest';
import http from 'http';
import net from 'net';
import type { AddressInfo } from 'net';
import { proxyHttpToVite } from '../src/main/remote-dev-proxy';

const servers: http.Server[] = [];
afterEach(() => { for (const s of servers.splice(0)) s.close(); });

function listen(handler: http.RequestListener): Promise<http.Server> {
  return new Promise((resolve) => {
    const s = http.createServer(handler);
    servers.push(s);
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
}

// Raw socket so the odd request line is sent byte for byte (http.request would normalise or refuse it).
function rawGet(port: number, path: string): Promise<string> {
  return new Promise((resolve) => {
    const c = net.connect(port, '127.0.0.1', () => c.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`));
    let out = '';
    c.on('data', (d) => { out += d; });
    c.on('close', () => resolve(out));
  });
}

describe('dev proxy request path', () => {
  it('passes a normal path to Vite', async () => {
    const vite = await listen((_q, r) => r.end('from-vite'));
    const door = await listen((q, r) => proxyHttpToVite(q, r, `http://127.0.0.1:${(vite.address() as AddressInfo).port}`));
    expect(await rawGet((door.address() as AddressInfo).port, '/index.html')).toContain('from-vite');
  });

  it.each([
    (p: number) => `//127.0.0.1:${p}/x`,
    (p: number) => `/\\127.0.0.1:${p}/x`,
    (p: number) => `http://127.0.0.1:${p}/x`,
  ])('refuses a host-overriding path and never reaches the other host (%#)', async (mk) => {
    let reached = 0;
    const other = await listen((_q, r) => { reached++; r.end('from-other-host'); });
    const vite = await listen((_q, r) => r.end('from-vite'));
    const door = await listen((q, r) => proxyHttpToVite(q, r, `http://127.0.0.1:${(vite.address() as AddressInfo).port}`));
    const reply = await rawGet((door.address() as AddressInfo).port, mk((other.address() as AddressInfo).port));
    expect(reply).toMatch(/^HTTP\/1\.1 400/);
    expect(reply).not.toContain('from-other-host');
    expect(reached).toBe(0);
  });
});
