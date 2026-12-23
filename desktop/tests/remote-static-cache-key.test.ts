import { describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { EventEmitter } from 'events';

// WHY: query strings must not create new compressed-copy cache keys (unauthenticated flood).
describe('static asset cache key', () => {
  it('serves /assets/x.js?1 and ?2 from one cache key', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'static-key-'));
    fs.mkdirSync(path.join(dir, 'assets'));
    fs.writeFileSync(path.join(dir, 'assets', 'x.js'), 'console.log(1);'.repeat(2000));
    const { RemoteServer } = await import('../src/main/remote-server');
    const sm: any = Object.assign(new EventEmitter(), {});
    const hr: any = Object.assign(new EventEmitter(), {});
    const server: any = new RemoteServer(sm, hr, { enabled: true, port: 0 } as any);
    const spy = vi.spyOn(server.assets, 'get');
    for (const q of ['', '?1', '?2', '?a=b']) {
      await new Promise<void>((resolve) => {
        const res: any = { writeHead: vi.fn(), end: () => resolve() };
        server.handleHttpRequest({ url: '/assets/x.js' + q, headers: { 'accept-encoding': 'br' } }, res, dir);
      });
    }
    const keys = new Set(spy.mock.calls.map((c) => c[0]));
    expect(keys).toEqual(new Set(['/assets/x.js']));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Answering a gone script with the page itself (200, text/html) hides that the computer updated.
  it('answers a missing /assets/ file with 404, not the page', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'static-gone-'));
    fs.writeFileSync(path.join(dir, 'index.html'), '<html></html>');
    const { RemoteServer } = await import('../src/main/remote-server');
    const server: any = new RemoteServer(Object.assign(new EventEmitter(), {}) as any, Object.assign(new EventEmitter(), {}) as any, { enabled: true, port: 0 } as any);
    const status = async (url: string) => {
      const res: any = { writeHead: vi.fn(), end: () => {} };
      await new Promise<void>((resolve) => { res.end = () => resolve(); server.handleHttpRequest({ url, headers: {} }, res, dir); });
      return res.writeHead.mock.calls[0][0];
    };
    expect(await status('/assets/gone-123.js')).toBe(404);
    expect(await status('/some/app/address')).toBe(200);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
