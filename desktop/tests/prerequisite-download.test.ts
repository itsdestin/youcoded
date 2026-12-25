import { describe, it, expect, vi, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import https from 'https';
import fs from 'fs';
import os from 'os';
import path from 'path';

vi.mock('../src/main/logger', () => ({ log: vi.fn() }));
import { downloadFile } from '../src/main/prerequisite-installer';

function fakeRes(status: number, headers: Record<string, string> = {}) {
  const res: any = new PassThrough();
  res.statusCode = status;
  res.headers = headers;
  return res;
}
function mockGet(handler: (url: string, cb: (res: any) => void, req: any) => void) {
  return vi.spyOn(https, 'get').mockImplementation(((url: any, _o: any, cb: any) => {
    const req: any = new EventEmitter();
    req.destroy = (e?: Error) => { if (e) req.emit('error', e); };
    setImmediate(() => handler(String(url), cb, req));
    return req;
  }) as any);
}
const dest = () => path.join(os.tmpdir(), `dl-test-${Date.now()}-${Math.random()}`);

afterEach(() => vi.restoreAllMocks());

describe('downloadFile', () => {
  it('rejects (no crash) when the response errors mid-body', async () => {
    mockGet((_u, cb) => { const r = fakeRes(200); cb(r); r.write('abc'); setImmediate(() => r.destroy(new Error('ECONNRESET'))); });
    // A slow disk (as on CI): the file is created only after the connection has already failed. The cleanup must still remove it.
    const realOpen = fs.open;
    let opened!: () => void; const fileCreated = new Promise<void>(r => { opened = r; });
    vi.spyOn(fs, 'open').mockImplementation(((...args: any[]) => {
      const cb = args.pop();
      setTimeout(() => (realOpen as any)(...args, (...res: any[]) => { cb(...res); opened(); }), 30);
    }) as any);
    const d = dest();
    await expect(downloadFile('https://x.test/a', d, [])).rejects.toThrow('ECONNRESET');
    // Wait for the file to have been created (the signal), else the check below passes before the late open.
    await fileCreated;
    // WHY waitFor: the partial file is removed asynchronously after the rejection; wait for that signal, not a guessed delay.
    await vi.waitFor(() => expect(fs.existsSync(d)).toBe(false));
  });

  it('rejects when the socket times out', async () => {
    mockGet((_u, _cb, req) => req.emit('timeout'));
    await expect(downloadFile('https://x.test/a', dest(), [])).rejects.toThrow(/stalled/);
  });

  it('resolves relative redirects and 307', async () => {
    const urls: string[] = [];
    mockGet((u, cb) => {
      urls.push(u);
      if (urls.length === 1) cb(fakeRes(307, { location: '/b' }));
      else { const r = fakeRes(200); cb(r); r.end('ok'); }
    });
    const d = dest();
    await downloadFile('https://x.test/a', d);
    expect(urls).toEqual(['https://x.test/a', 'https://x.test/b']);
    expect(fs.readFileSync(d, 'utf8')).toBe('ok');
    fs.unlinkSync(d);
  });

  it('gives up on redirect loops', async () => {
    mockGet((_u, cb) => cb(fakeRes(302, { location: '/a' })));
    await expect(downloadFile('https://x.test/a', dest())).rejects.toThrow(/redirects/);
  });

  it('tries a dropped connection again', async () => {
    let calls = 0;
    mockGet((_u, cb, req) => {
      if (++calls === 1) { req.emit('error', new Error('ECONNRESET')); return; }
      const r = fakeRes(200); cb(r); r.end('ok');
    });
    const d = dest();
    await downloadFile('https://x.test/a', d, [0]);
    expect(fs.readFileSync(d, 'utf8')).toBe('ok');
    fs.unlinkSync(d);
  });

  it('does not ask again for a file the server says is not there', async () => {
    let calls = 0;
    mockGet((_u, cb) => { calls++; cb(fakeRes(404)); });
    await expect(downloadFile('https://x.test/a', dest(), [0, 0])).rejects.toThrow('HTTP 404');
    expect(calls).toBe(1);
  });
});
