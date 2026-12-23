// Theme pictures over remote access: only a paired device's own link, only pictures, only inside the theme's folder.
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import type { AddressInfo } from 'net';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ycd-theme-files-'));
vi.spyOn(os, 'homedir').mockReturnValue(home);
const { serveThemeFile, themeFilesBase } = await import('../src/main/remote-theme-files');
const { RemoteDeviceStore } = await import('../src/main/remote-devices');
const { setThemeFilesBase } = await import('../src/renderer/themes/theme-file-address');
const { resolveAllAssetPaths } = await import('../src/renderer/themes/theme-asset-resolver');

const theme = path.join(home, '.claude', 'wecoded-themes', 'meadow');
const store = new RemoteDeviceStore(path.join(home, 'devices.json'));
const { deviceId } = store.pair('phone');
let server: http.Server;
let origin = '';
const get = (p: string, headers: Record<string, string> = {}) => fetch(origin + p, { headers });

beforeAll(async () => {
  fs.mkdirSync(path.join(theme, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(theme, 'assets', 'wall paper.png'), 'PNG');
  fs.writeFileSync(path.join(theme, 'rig.svg'), '<svg/>');
  fs.writeFileSync(path.join(theme, 'manifest.json'), '{}');
  fs.writeFileSync(path.join(home, 'private.png'), 'PRIVATE');
  fs.symlinkSync(path.join(home, 'private.png'), path.join(theme, 'link.png'));
  server = http.createServer((req, res) => { if (!serveThemeFile(req, res, (t) => store.isThemeToken(t))) { res.writeHead(418); res.end(); } });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await new Promise((r) => server.close(r)); await store.flush(); fs.rmSync(home, { recursive: true, force: true }); });
afterEach(() => setThemeFilesBase(null));

describe('theme pictures over remote access', () => {
  const base = () => themeFilesBase(store.themeToken(deviceId)!);

  it('serves a picture, and answers 304 to a copy that is still current', async () => {
    const r = await get(`${base()}meadow/assets/wall%20paper.png`);
    expect([r.status, r.headers.get('content-type'), await r.text()]).toEqual([200, 'image/png', 'PNG']);
    expect((await get(`${base()}meadow/assets/wall%20paper.png`, { 'If-None-Match': r.headers.get('etag')! })).status).toBe(304);
  });

  it('runs nothing in an SVG opened by itself', async () => {
    const r = await get(`${base()}meadow/rig.svg`);
    expect(r.headers.get('content-security-policy')).toMatch(/default-src 'none'.*sandbox/);
  });

  it('refuses a link out of the folder, a climb out of it, a file that is not a picture, and a bad link', async () => {
    for (const p of ['meadow/link.png', 'meadow/..%2f..%2f..%2fprivate.png', 'meadow/manifest.json', '..%2f/private.png', 'meadow/none.png'])
      expect((await get(base() + p)).status, p).toBe(404);
    expect((await get(`${themeFilesBase('x'.repeat(43))}meadow/rig.svg`)).status).toBe(403);
    expect((await get('/theme-files/')).status).toBe(404);
  });

  it('leaves every other address alone', async () => { expect((await get('/index.html')).status).toBe(418); });

  it('stops working when the device is unpaired', async () => {
    const other = store.pair('tablet');
    const link = `${themeFilesBase(store.themeToken(other.deviceId)!)}meadow/rig.svg`;
    expect((await get(link)).status).toBe(200);
    store.revoke(other.deviceId);
    expect((await get(link)).status).toBe(403);
  });
});

describe('a theme loaded on a paired screen', () => {
  const load = () => resolveAllAssetPaths({ slug: 'meadow', source: 'user', background: { type: 'image', value: 'a.png' }, mascot: { idle: 'i.svg', rig: 'https://evil.example/r.svg' } } as any) as any;

  it('points at the computer, and still drops a mascot from an outside address', () => {
    setThemeFilesBase('http://10.0.0.1:9900/theme-files/t/');
    expect(load().background.value).toBe('http://10.0.0.1:9900/theme-files/t/meadow/a.png');
    expect(load().mascot).toEqual({ idle: 'http://10.0.0.1:9900/theme-files/t/meadow/i.svg' });
  });

  it('is unchanged in the computer\'s own window', () => { expect(load().background.value).toBe('theme-asset://meadow/a.png'); });
});
