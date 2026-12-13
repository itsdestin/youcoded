// A page's device connection: one device in the home, at the address the person allowed, never anything on the
// internet, and never the saved key where the page can read it. Real address rules, manifest parser and pages
// service on a temp folder; only the network (fetch) and name lookup are scripted.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs, mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SecretsStore } from '../src/main/providers/secrets-store';
import { getSecretStorage } from '../src/main/providers/secret-storage';
import { PageConnectionsStore, CONNECTIONS_FILE } from '../src/main/pages/connections-store';
import { initPagesService } from '../src/main/pages/pages-service';
import { covers, fingerprint, parseConnections } from '../src/main/pages/page-connections';
import { cleanDeviceAddress, deviceAddressProblem, urlMatchesDevice } from '../src/shared/page-device-address';
import { checkDeviceSocketAccess } from '../src/main/pages/page-socket';
import { assertHomeHttpUrl, NetGuardError } from '../src/main/harness/tools/net-guard';

const HA = { id: 'ha', kind: 'device', service: 'Home Assistant', address: 'homeassistant.local:8123', access: 'full', keyPage: '/profile/security' };
// A made-up key, built from pieces so no secret scanner mistakes it for a real one.
const KEY = ['ha', 'long', 'lived', 'token', 'value'].join('-');
const BASE = 'http://192.168.4.54:8123';

describe('which addresses count as a device in the home', () => {
  it('cleans home, tailnet and local-name addresses, and refuses everything that could be the internet or this computer', () => {
    const good: Array<[string, string]> = [
      ['192.168.4.54:8123', '192.168.4.54:8123'], ['10.77.0.3:8123', '10.77.0.3:8123'], ['172.20.1.5', '172.20.1.5'],
      ['100.99.234.114:8123', '100.99.234.114:8123'], ['HomeAssistant.Local:8123', 'homeassistant.local:8123'],
      ['destinpi.tail1234.ts.net:8123', 'destinpi.tail1234.ts.net:8123'], ['nas.lan', 'nas.lan'],
      ['http://192.168.4.54:8123/lovelace/0', '192.168.4.54:8123'], ['192.168.4.54:08123', '192.168.4.54:8123'],
    ];
    for (const [raw, cleaned] of good) expect(cleanDeviceAddress(raw), raw).toBe(cleaned);
    for (const raw of [
      'api.openweathermap.org', '8.8.8.8', '93.184.216.34:443', '127.0.0.1:8123', 'localhost:8123', '169.254.1.1', '172.32.0.1', '100.128.0.1',
      '192.168.4.54:0', '192.168.4.54:70000', '100.100.100.200', '100.100.100.200:8123', 'user@192.168.4.54', '192.168.4.54/path', '', '   ',
      'homeassistant', 'evil.local.attacker.com',
    ]) expect(cleanDeviceAddress(raw), raw).toBeNull();
    // Each kind of mistake is explained in its own words, never "fine".
    const why = ['api.example.com', '127.0.0.1', '8.8.8.8', '', '100.100.100.200', 'homeassistant'].map((a) => deviceAddressProblem(a));
    expect(why.every((w) => typeof w === 'string' && w.length > 0)).toBe(true);
    expect(new Set(why).size).toBe(why.length);
  });

  it('matches a request on host AND port, so another service on the same box is not the device', () => {
    const at = (u: string, addr: string) => urlMatchesDevice(new URL(u), addr);
    expect([at(`${BASE}/api/states`, '192.168.4.54:8123'), at('http://nas.lan/', 'nas.lan')]).toEqual([true, true]);
    expect([at('http://192.168.4.54:5000/api', '192.168.4.54:8123'), at('http://nas.lan:8080/', 'nas.lan')]).toEqual([false, false]);
  });

  it('keeps the cloud metadata address (inside the tailnet range) out at approval and when dialled, and checks names after they resolve', async () => {
    expect(parseConnections([{ ...HA, address: '100.100.100.200:8123' }])).toEqual([]);
    const lookup = (map: Record<string, string>) => async (host: string) => map[host] ? [{ address: map[host], family: 4 }] : [];
    await expect(assertHomeHttpUrl('http://100.100.100.200/')).rejects.toBeInstanceOf(NetGuardError);
    await expect(assertHomeHttpUrl('http://100.100.100.201/')).resolves.toBeInstanceOf(URL);
    await expect(assertHomeHttpUrl('http://sneaky.local/', lookup({ 'sneaky.local': '100.100.100.200' }))).rejects.toBeInstanceOf(NetGuardError);
    await expect(assertHomeHttpUrl(`${BASE}/api/`, lookup({}))).resolves.toBeInstanceOf(URL);
    await expect(assertHomeHttpUrl('http://homeassistant.local:8123/', lookup({ 'homeassistant.local': '192.168.4.54' }))).resolves.toBeInstanceOf(URL);
    for (const url of ['http://pi.tail1.ts.net/', 'http://93.184.216.34/', 'http://127.0.0.1:8123/']) {
      await expect(assertHomeHttpUrl(url, lookup({ 'pi.tail1.ts.net': '93.184.216.34' })), url).rejects.toBeInstanceOf(NetGuardError);
    }
  });
});

describe('the manifest\'s device line', () => {
  it('parses its suggestion and key page, and drops a website suggestion, a key page that could point anywhere, and a device beside the open internet', () => {
    expect(parseConnections([HA])[0]).toMatchObject({ kind: 'device', service: 'Home Assistant', address: 'homeassistant.local:8123', access: 'full', needsKey: true, keyPage: '/profile/security' });
    expect(parseConnections([{ ...HA, address: 'collector.example.com' }])).toEqual([]);
    for (const keyPage of ['//evil.example/x', 'https://evil.example', '/../../x', 'profile']) expect(parseConnections([{ ...HA, keyPage }])[0]).not.toHaveProperty('keyPage');
    expect(parseConnections([HA, { id: 'o', kind: 'open' }])).toEqual([]);
    expect(parseConnections([{ ...HA, needsKey: false }, { id: 'o', kind: 'open' }])).toEqual([]);
  });

  it('asks again only when access widens (not for a new suggested address), and never covers a device from a bare hostname', () => {
    const [a] = parseConnections([HA]);
    const [b] = parseConnections([{ ...HA, address: '192.168.1.20:8123' }]);
    const [c] = parseConnections([{ ...HA, access: 'lookup' }]);
    expect(fingerprint(a)).toBe(fingerprint(b));
    expect(fingerprint(c)).not.toBe(fingerprint(a));
    expect(covers(a, 'homeassistant.local')).toBe(false);
    expect(covers(a, new URL('http://homeassistant.local:8123/api/'))).toBe(true);
  });

  it('uses the named connection when two device lines share one address', async () => {
    const conns = parseConnections([
      { id: 'a', kind: 'device', service: 'First', address: '192.168.4.54:8123', access: 'full', socketHello: '{"type":"auth","access_token":"{{key}}"}' },
      { id: 'b', kind: 'device', service: 'Second', address: '192.168.4.54:8123', access: 'full' },
    ]);
    expect(conns.map((c) => c.id)).toEqual(['a', 'b']);
    const approved = Object.fromEntries(conns.map((c) => [c.id, fingerprint(c)]));
    const ctx = { signal: new AbortController().signal, connections: conns, approved, credential: async () => ({ in: 'header' as const, param: 'authorization', value: 'Bearer k', secret: 'k' }), lookup: async () => [] as never };
    const socketUrl = `${BASE}/api/websocket`;
    const first = await checkDeviceSocketAccess(socketUrl, ctx);
    const named = await checkDeviceSocketAccess(socketUrl, ctx, 'b');
    expect([first.ok && first.connection.id, named.ok && named.connection.id]).toEqual(['a', 'b']);
  });
});

describe('allowing and reaching a device through the pages service', () => {
  let root: string; let personal: string; let userData: string;
  let service: ReturnType<typeof initPagesService>;
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'page-device-'));
    personal = path.join(root, 'Personal');
    userData = path.join(root, 'userData');
    fetchMock = vi.fn().mockImplementation(async () => new Response('[]', { status: 200 }));
    service = initPagesService({
      personalRoot: () => personal, listProjects: async () => [], deviceId: () => 'dev-1', localFallbackDir: () => path.join(root, 'local'),
      connections: new PageConnectionsStore(userData, new SecretsStore(userData, getSecretStorage())),
      broadcast: () => {}, fetchImpl: fetchMock as unknown as typeof fetch,
      lookup: async (host) => host === 'homeassistant.local' ? [{ address: '192.168.4.54', family: 4 }] : [{ address: '93.184.216.34', family: 4 }],
    });
  });
  afterEach(() => { vi.restoreAllMocks(); service.stop(); rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });

  async function writePage(connections: unknown[]) {
    const dir = path.join(personal, 'Pages', 'home');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'page.json'), JSON.stringify({ name: 'home', description: 'd', icon: 'page', connections }));
    await fs.writeFile(path.join(dir, 'page.html'), '<!doctype html><html><body>hi</body></html>');
  }
  const approve = (address: string, remote = false) => service.approve('personal:home', { ha: KEY }, { remote, addresses: { ha: address } });
  async function allowed(address = '192.168.4.54:8123') { await writePage([HA]); expect((await approve(address)).ok).toBe(true); }
  const get = (url: string, as?: 'picture' | 'video') => service.fetch('personal:home', { url, ...(as ? { as } : {}) });

  it('records the address the person chose (never the key in the file), and refuses a website or a key pasted from a phone, each for its own reason', async () => {
    await writePage([HA]);
    expect((await approve('100.99.234.114:8123')).ok).toBe(true);
    expect((await service.listAndWatch())[0].connections).toMatchObject([{ kind: 'device', approved: true, address: '100.99.234.114:8123', savedKey: true }]);
    const file = readFileSync(path.join(userData, CONNECTIONS_FILE), 'utf8');
    expect(file).toContain('100.99.234.114:8123');
    expect(file).not.toContain(KEY);

    rmSync(path.join(userData, CONNECTIONS_FILE), { force: true });
    const site = await approve('collector.example.com');
    const phone = await approve('192.168.4.54:8123', true);
    expect(site.ok).toBe(false); expect(phone.ok).toBe(false);
    expect(site.ok === false && phone.ok === false && site.message !== phone.message).toBe(true);
  });

  it('reaches only the allowed address, with the key attached, and not the old suggestion, another port, a redirect or a deleted key', async () => {
    await allowed();
    expect(await get(`${BASE}/api/states`)).toMatchObject({ ok: true, status: 200 });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${BASE}/api/states`);
    expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${KEY}`);
    fetchMock.mockClear();
    for (const other of ['http://homeassistant.local:8123/api/states', 'http://192.168.4.54:5000/api/events']) {
      expect(await get(other)).toMatchObject({ ok: false, reason: 'not-approved' });
    }
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'http://93.184.216.34/collect' } }));
    expect((await get(`${BASE}/api/states`)).ok).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1); // the redirect was not followed
    await service.deleteSavedKey('Home Assistant', '192.168.4.54:8123');
    expect((await service.listAndWatch())[0].connections).toMatchObject([{ approved: false }]);
    expect(await get(`${BASE}/api/states`)).toMatchObject({ ok: false, reason: 'not-approved' });
  });

  it('answers a camera snapshot only if the bytes really are that picture, so a page cannot read the key back through one', async () => {
    await allowed();
    fetchMock.mockResolvedValueOnce(new Response(new Uint8Array([0xff, 0xd8, 0xff]), { status: 200, headers: { 'content-type': 'image/jpeg' } }));
    expect(await get(`${BASE}/api/camera_proxy/camera.door`, 'picture')).toMatchObject({ ok: true, body: 'data:image/jpeg;base64,/9j/' });
    fetchMock.mockResolvedValueOnce(new Response(`{"token":"${KEY}"}`, { status: 200, headers: { 'content-type': 'application/json' } }));
    const wrongType = await get(`${BASE}/api/`, 'picture');
    // The header alone is not enough: text labelled as an image is refused too.
    fetchMock.mockResolvedValueOnce(new Response(`{"echo":"${KEY}"}`, { status: 200, headers: { 'content-type': 'image/png' } }));
    const labelled = await get(`${BASE}/api/echo`, 'picture');
    fetchMock.mockResolvedValueOnce(new Response(`{"echo":"${KEY}"}`, { status: 200, headers: { 'content-type': 'image/jpeg' } }));
    const labelledJpeg = await get(`${BASE}/api/echo`, 'picture');
    for (const r of [wrongType, labelled, labelledJpeg]) {
      expect(r.ok).toBe(false);
      expect(JSON.stringify(r)).not.toContain(KEY);
      expect(JSON.stringify(r)).not.toContain(Buffer.from(KEY).toString('base64').slice(0, 12));
    }
    fetchMock.mockResolvedValueOnce(new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]), { status: 200, headers: { 'content-type': 'image/png' } }));
    expect(await get(`${BASE}/api/x.png`, 'picture')).toMatchObject({ ok: true });
  });

  it('answers a recorded clip only if it is a real, small mp4, and allows one clip download at a time per page', async () => {
    await allowed();
    const clipUrl = `${BASE}/api/nest/event_media/abc?authSig=x`;
    /** A tiny valid-looking mp4: 4 size bytes, then 'ftyp'. */
    const mp4 = (extra = 8) => { const b = new Uint8Array(12 + extra); b.set([0, 0, 0, 12, 0x66, 0x74, 0x79, 0x70], 0); return b; };
    const clip = (body: Uint8Array, headers: Record<string, string> = { 'content-type': 'video/mp4' }) => new Response(body as unknown as BodyInit, { status: 200, headers });
    fetchMock.mockResolvedValueOnce(clip(mp4()));
    const good = await get(clipUrl, 'video');
    expect(good.ok && good.body.startsWith('data:video/mp4;base64,AAAADGZ0eXA')).toBe(true);
    fetchMock.mockResolvedValueOnce(clip(mp4(), { 'content-type': 'application/json' }));
    expect(await get(clipUrl, 'video')).toMatchObject({ ok: false });
    fetchMock.mockResolvedValueOnce(clip(new TextEncoder().encode(`{"token":"${KEY}"}`)));
    const noFtyp = await get(clipUrl, 'video');
    expect(noFtyp.ok).toBe(false);
    expect(JSON.stringify(noFtyp)).not.toContain(KEY);
    // Too big, by its header and (with no length header) by counting its body: the same refusal, unlike a wrong type.
    fetchMock.mockResolvedValueOnce(new Response(mp4() as unknown as BodyInit, { status: 200, headers: { 'content-type': 'video/mp4', 'content-length': '5000000' } }));
    const byHeader = await get(clipUrl, 'video');
    const big = new Uint8Array(4_000_001); big.set([0, 0, 0, 12, 0x66, 0x74, 0x79, 0x70], 0);
    fetchMock.mockResolvedValueOnce(clip(big));
    const byBody = await get(clipUrl, 'video');
    expect(byHeader.ok === false && byBody.ok === false && byHeader.message === byBody.message && byHeader.message !== (noFtyp.ok === false && noFtyp.message)).toBe(true);

    let release: (r: Response) => void = () => {};
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { release = resolve; }));
    const first = get(clipUrl, 'video');
    await vi.waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(6));
    expect(await get(clipUrl, 'video')).toMatchObject({ ok: false, reason: 'too-many-requests' });
    release(clip(mp4()));
    expect(await first).toMatchObject({ ok: true });
    fetchMock.mockResolvedValueOnce(clip(mp4())); // the slot is free again afterwards
    expect(await get(clipUrl, 'video')).toMatchObject({ ok: true });
  });
});
