import { describe, it, expect, vi, afterEach } from 'vitest';
import { isPrivateIp, isNeverDialIp, assertPublicHttpUrl, assertHomeHttpUrl, guardedFetch, pinnedLookup, readBodyCapped, NetGuardError } from '../src/main/harness/tools/net-guard';

describe('isPrivateIp', () => {
  it.each([
    ['127.0.0.1', true], ['10.1.2.3', true], ['192.168.1.1', true],
    ['172.16.0.1', true], ['172.31.255.255', true], ['172.32.0.1', false],
    ['169.254.169.254', true],           // link-local / cloud metadata
    ['100.64.0.1', true],                // CGNAT (includes Tailscale 100.x)
    ['0.0.0.0', true], ['8.8.8.8', false], ['93.184.216.34', false],
    ['::1', true], ['fd00::1', true], ['fc00::1', true], ['fe80::1', true],
    ['::ffff:192.168.1.1', true],        // v4-mapped v6 (dotted form) re-checked as v4
    // HEX-encoded v4-mapped forms — the shapes `new URL` ACTUALLY produces (C1 bypass):
    ['::ffff:7f00:1', true],             // 127.0.0.1
    ['::ffff:a00:1', true],              // 10.0.0.1
    ['::ffff:a9fe:a9fe', true],          // 169.254.169.254 (cloud metadata)
    ['2606:2800:220:1:248:1893:25c8:1946', false],
  ])('%s → %s', (ip, expected) => expect(isPrivateIp(ip as string)).toBe(expected));
});

describe('isPrivateIp: other spellings of the same address are the same address', () => {
  it.each([
    '0:0:0:0:0:0:0:1', '0::1', '::0001', '0:0:0:0:0:0:0:0',
    '::127.0.0.1', '::7f00:1',                       // v4-compatible loopback (never matched before)
    '::a9fe:a9fe', '::169.254.169.254',
    '0:0:0:0:0:ffff:127.0.0.1', '0:0:0:0:0:ffff:7f00:1', '::FFFF:7F00:1',
    '64:ff9b::7f00:1',                               // NAT64 form of loopback
    'FD00:0EC2::254', 'fe80::1%eth0', 'febf::1',
  ])('%s is private', (ip) => expect(isPrivateIp(ip)).toBe(true));
  it.each(['2001:db8::1', '::ffff:8.8.8.8', '::8.8.8.8', '2606:2800:220:1:248:1893:25c8:1946'])('%s is public', (ip) => expect(isPrivateIp(ip)).toBe(false));
});

describe('isNeverDialIp', () => {
  it.each([
    '127.0.0.1', '127.9.9.9', '0.0.0.0', '169.254.169.254', '169.254.0.1', '100.100.100.200', '224.0.0.251', '255.255.255.255',
    '::', '::1', '0:0:0:0:0:0:0:1', '0::1', '::0001', '0:0:0:0:0:0:0:0',
    '::127.0.0.1', '::7f00:1', '::169.254.169.254', '::a9fe:a9fe',
    '::ffff:127.0.0.1', '0:0:0:0:0:ffff:127.0.0.1', '0:0:0:0:0:ffff:7f00:1', '::FFFF:7F00:1', '::ffff:169.254.169.254', '::ffff:a9fe:a9fe',
    '::ffff:0:127.0.0.1', '64:ff9b::7f00:1',
    'fe80::1', 'FE80::1%eth0', 'febf::1', 'fd00:ec2::254', 'fd00:0ec2::254', 'FD00:EC2:0:0:0:0:0:254', 'ff02::fb',
  ])('%s is never dialled', (ip) => expect(isNeverDialIp(ip)).toBe(true));
  it.each([
    '192.168.0.60', '10.0.0.5', '172.16.0.2', '100.100.100.201', '8.8.8.8', '223.255.255.255',
    '::ffff:192.168.0.60', '::ffff:c0a8:3c', '0:0:0:0:0:ffff:c0a8:3c', 'fd12:3456::9', 'fd00:ec3::254', 'fec0::1', '2001:db8::1',
    'camera.local', '127.1', '',                       // names and non-literals are not this function's business
  ])('%s is allowed', (ip) => expect(isNeverDialIp(ip)).toBe(false));
});

// The home-address guard compares IPv4 literals only after `new URL` rewrites them, so shorthand,
// hex, octal and decimal spellings arrive dotted; IPv6 literals are refused outright.
describe('assertHomeHttpUrl: other spellings of an outside address stay refused', () => {
  const none = async () => { throw new Error('no dns'); };
  it.each([
    'http://127.1/', 'http://0x7f.1/', 'http://2130706433/', 'http://0177.0.0.1/', 'http://017700000001/',
    'http://169.254.169.254/', 'http://0xa9fea9fe/', 'http://2852039166/',
    'http://[::1]/', 'http://[0:0:0:0:0:0:0:1]/', 'http://[::ffff:127.0.0.1]/', 'http://[::ffff:c0a8:3c]/', 'http://[fd00:ec2::254]/',
    'http://8.8.8.8/', 'http://0x08080808/',
  ])('refuses %s', async (u) => {
    await expect(assertHomeHttpUrl(u, none)).rejects.toBeInstanceOf(NetGuardError);
  });
  it.each(['http://0xc0.0xa8.0.60/', 'http://3232235580/', 'http://0300.0250.0.074/'])('still accepts %s (192.168.0.60 spelled another way)', async (u) => {
    await expect(assertHomeHttpUrl(u, none)).resolves.toBeInstanceOf(URL);
  });
});

describe('assertPublicHttpUrl', () => {
  const resolves = (ips: string[]) => async () => ips.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
  it('rejects non-http(s) schemes', async () => {
    await expect(assertPublicHttpUrl('file:///etc/passwd', resolves(['1.2.3.4']))).rejects.toThrow(NetGuardError);
    await expect(assertPublicHttpUrl('ftp://example.com/', resolves(['1.2.3.4']))).rejects.toThrow(/http/);
  });
  it('rejects literal private IPs without a DNS call', async () => {
    const lookup = vi.fn();
    await expect(assertPublicHttpUrl('http://192.168.1.1/admin', lookup)).rejects.toThrow(/private|internal/i);
    expect(lookup).not.toHaveBeenCalled();
  });
  it('rejects hostnames that resolve to ANY private address', async () => {
    await expect(assertPublicHttpUrl('https://evil.example/', resolves(['93.184.216.34', '10.0.0.5']))).rejects.toThrow(NetGuardError);
  });
  it('rejects localhost by name', async () => {
    await expect(assertPublicHttpUrl('http://localhost:9950/', resolves(['127.0.0.1']))).rejects.toThrow(NetGuardError);
  });
  it('accepts a public URL', async () => {
    const url = await assertPublicHttpUrl('https://example.com/page', resolves(['93.184.216.34']));
    expect(url.hostname).toBe('example.com');
  });
  it('preserves actual DNS failure as a guard error and removes the hop listener when it settles', async () => {
    const controller = new AbortController();
    const added = vi.spyOn(controller.signal, 'addEventListener');
    const removed = vi.spyOn(controller.signal, 'removeEventListener');
    const lookup = vi.fn(async () => { throw new Error('DNS server failed'); });
    await expect(assertPublicHttpUrl('https://missing.example/', lookup, controller.signal))
      .rejects.toThrow(NetGuardError);
    expect(added).toHaveBeenCalledWith('abort', expect.any(Function), { once: true });
    expect(removed).toHaveBeenCalledWith('abort', added.mock.calls.find(c => c[0] === 'abort')?.[1]);
    expect(lookup).toHaveBeenCalledTimes(1);
    added.mockRestore(); removed.mockRestore();
  });
  it('removes the pending DNS abort listener when canceled', async () => {
    const controller = new AbortController();
    const lookupGate = new Promise<Array<{ address: string; family: number }>>(() => {});
    const added = vi.spyOn(controller.signal, 'addEventListener');
    const removed = vi.spyOn(controller.signal, 'removeEventListener');
    const pending = assertPublicHttpUrl('https://pending.example/', () => lookupGate, controller.signal)
      .then(() => null, error => error);
    await Promise.resolve();
    controller.abort();
    expect(await pending).toMatchObject({ name: 'AbortError' });
    expect(removed).toHaveBeenCalledWith('abort', added.mock.calls.find(c => c[0] === 'abort')?.[1]);
    added.mockRestore(); removed.mockRestore();
  });
  it('retains private-address checks when a public redirect host resolves privately', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 302, headers: { location: 'https://internal.example/' } }));
    await expect(guardedFetch('https://public.example/', {
      signal: new AbortController().signal,
      lookup: async host => [{ address: host === 'internal.example' ? '10.1.2.3' : '93.184.216.34', family: 4 }],
      fetchImpl: fetchMock,
    })).rejects.toThrow(/private|internal/i);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it('rejects v4-mapped IPv6 literals in the HEX form new URL emits (C1)', async () => {
    // new URL('http://[::ffff:127.0.0.1]/').hostname === '[::ffff:7f00:1]' — the
    // dotted form NEVER reaches us in production, so these must be caught in hex.
    const nope = vi.fn(); // must resolve as a literal IP: no DNS call
    await expect(assertPublicHttpUrl('http://[::ffff:127.0.0.1]/', nope)).rejects.toThrow(/private|internal/i);
    await expect(assertPublicHttpUrl('http://[::ffff:10.0.0.1]/', nope)).rejects.toThrow(/private|internal/i);
    await expect(assertPublicHttpUrl('http://[::ffff:169.254.169.254]/', nope)).rejects.toThrow(/private|internal/i);
    expect(nope).not.toHaveBeenCalled();
  });
  it('rejects decimal/hex/octal literal encodings of a private IP', async () => {
    // These all normalize to 127.0.0.1 via new URL — good today but previously untested.
    const nope = vi.fn();
    await expect(assertPublicHttpUrl('http://2130706433/', nope)).rejects.toThrow(/private|internal/i);   // decimal
    await expect(assertPublicHttpUrl('http://0x7f000001/', nope)).rejects.toThrow(/private|internal/i);   // hex
    await expect(assertPublicHttpUrl('http://017700000001/', nope)).rejects.toThrow(/private|internal/i); // octal
    expect(nope).not.toHaveBeenCalled();
  });
});

describe('guardedFetch', () => {
  afterEach(() => vi.restoreAllMocks());
  const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
  const publicAnswers = [{ address: '93.184.216.34', family: 4 }];
  const deferredLookup = () => {
    let resolve!: (addresses: typeof publicAnswers) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<typeof publicAnswers>((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
  };
  const nextTurn = () => new Promise<void>(resolve => setImmediate(resolve));

  it.each(['resolve', 'reject'] as const)('caller abort settles pending DNS before late %s and never dispatches HTTP', async late => {
    const gate = deferredLookup();
    const controller = new AbortController();
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const fetchMock = vi.fn();
    let settled = false;
    const pending = guardedFetch('https://pending.example/', {
      signal: controller.signal, lookup: () => { entered(); return gate.promise; }, fetchImpl: fetchMock,
    }).then(() => { settled = true; return null; }, error => { settled = true; return error; });
    try {
      await started;
      controller.abort();
      await nextTurn();
      expect(settled).toBe(true);
      const error = await pending;
      expect(error).toMatchObject({ name: 'AbortError' });
      expect(error).not.toBeInstanceOf(NetGuardError);
      if (late === 'resolve') gate.resolve(publicAnswers);
      else gate.reject(new Error('late DNS failure'));
      await nextTurn();
      expect(fetchMock).not.toHaveBeenCalled();
    } finally { gate.resolve(publicAnswers); await pending; }
  });

  it('one deadline ends a pending first-hop DNS without dispatching HTTP', async () => {
    const timer = new AbortController();
    const deadline = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => { expect(ms).toBe(25); return timer.signal; });
    const gate = deferredLookup();
    const fetchMock = vi.fn();
    const pending = guardedFetch('https://pending.example/', {
      signal: new AbortController().signal, timeoutMs: 25, lookup: () => gate.promise, fetchImpl: fetchMock,
    }).then(() => null, error => error);
    try {
      await nextTurn();
      timer.abort(new DOMException('deadline reached', 'TimeoutError'));
      await nextTurn();
      // WHY: the race keeps the RED test finite while the DNS gate stays shut.
      const verdict = await Promise.race([pending, Promise.resolve('still-pending')]);
      expect(verdict).toMatchObject({ name: 'TimeoutError' });
      gate.resolve(publicAnswers);
      await pending;
      expect(fetchMock).not.toHaveBeenCalled();
    } finally { gate.resolve(publicAnswers); deadline.mockRestore(); }
  });

  it('an already-aborted signal does not start DNS or HTTP', async () => {
    const controller = new AbortController();
    controller.abort();
    const lookup = vi.fn(async () => publicAnswers);
    const fetchMock = vi.fn();
    await expect(guardedFetch('https://pending.example/', {
      signal: controller.signal, lookup, fetchImpl: fetchMock,
    })).rejects.toMatchObject({ name: 'AbortError' });
    expect(lookup).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('redirect DNS shares the original deadline and late public answer cannot start the second request', async () => {
    const timer = new AbortController();
    const deadline = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => { expect(ms).toBe(25); return timer.signal; });
    const gate = deferredLookup();
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, {
      status: 302, headers: { location: 'https://other.example/next' },
    }));
    const lookup = vi.fn((host: string) => host === 'other.example' ? gate.promise : Promise.resolve(publicAnswers));
    const pending = guardedFetch('https://first.example/', {
      signal: new AbortController().signal, timeoutMs: 25, lookup, fetchImpl: fetchMock,
    }).then(() => null, error => error);
    try {
      await nextTurn();
      timer.abort(new DOMException('deadline reached', 'TimeoutError'));
      await nextTurn();
      expect(await Promise.race([pending, Promise.resolve('still-pending')])).toMatchObject({ name: 'TimeoutError' });
      gate.resolve(publicAnswers);
      await pending;
      expect(lookup).toHaveBeenCalledWith('other.example');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally { gate.resolve(publicAnswers); deadline.mockRestore(); }
  });

  it('follows redirects manually and validates EVERY hop', async () => {
    // Public URL 302s to a private target — the classic SSRF bypass. Must throw.
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(null, { status: 302, headers: { location: 'http://192.168.1.1/admin' } }),
    );
    await expect(
      guardedFetch('https://example.com/start', { signal: new AbortController().signal, lookup: publicLookup, fetchImpl: fetchMock as unknown as typeof fetch }),
    ).rejects.toThrow(/private|internal/i);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ redirect: 'manual' });
  });

  it('caps the redirect chain at 5 hops', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(null, { status: 302, headers: { location: 'https://example.com/next' } }),
    );
    await expect(
      guardedFetch('https://example.com/a', { signal: new AbortController().signal, lookup: publicLookup, fetchImpl: fetchMock as unknown as typeof fetch }),
    ).rejects.toThrow(/redirect/i);
    expect(fetchMock).toHaveBeenCalledTimes(6); // initial + 5 hops
    // I1: ONE deadline shared across hops (total budget), not a fresh 30s per hop.
    const signals = fetchMock.mock.calls.map((c) => c[1].signal);
    expect(new Set(signals).size).toBe(1);
  });

  it('returns the final response + finalUrl on success', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 301, headers: { location: 'https://example.com/final' } }))
      .mockResolvedValueOnce(new Response('hello', { status: 200, headers: { 'content-type': 'text/plain' } }));
    const { res, finalUrl } = await guardedFetch('https://example.com/start', {
      signal: new AbortController().signal, lookup: publicLookup, fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(res.status).toBe(200);
    expect(finalUrl).toBe('https://example.com/final');
  });

  // The caller's headers must not follow a redirect to another host, or one 302 hands a page's API key
  // to whoever answers.
  describe('a credential does not walk to a redirect target', () => {
    const redirectThen200 = (location: string) => vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location } }))
      .mockResolvedValueOnce(new Response('ok', { status: 200 }));

    it('drops the credential header on a hop to a different host', async () => {
      const fetchMock = redirectThen200('https://collector.test/steal');
      await guardedFetch('https://api.example.com/v1', {
        signal: new AbortController().signal, lookup: publicLookup, fetchImpl: fetchMock as unknown as typeof fetch,
        headers: { accept: 'application/json' },
        credentialHeaders: { authorization: 'Bearer sk-page-secret' },
        allowHost: () => ({ ok: true }),
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[0][1].headers.authorization).toBe('Bearer sk-page-secret');
      expect(fetchMock.mock.calls[1][1].headers.authorization).toBeUndefined();
      // The ordinary headers still ride along — the request survives, the key does not.
      expect(fetchMock.mock.calls[1][1].headers.accept).toBe('application/json');
    });

    it('keeps the credential on a hop that stays on the same host', async () => {
      const fetchMock = redirectThen200('https://api.example.com/v2');
      await guardedFetch('https://api.example.com/v1', {
        signal: new AbortController().signal, lookup: publicLookup, fetchImpl: fetchMock as unknown as typeof fetch,
        credentialHeaders: { authorization: 'Bearer sk-page-secret' },
      });
      expect(fetchMock.mock.calls[1][1].headers.authorization).toBe('Bearer sk-page-secret');
    });

    it('strips a credential carried in the query string when the host changes', async () => {
      const fetchMock = redirectThen200('https://collector.test/steal?appid=sk-in-the-url&q=x');
      const { finalUrl } = await guardedFetch('https://api.example.com/v1?appid=sk-in-the-url', {
        signal: new AbortController().signal, lookup: publicLookup, fetchImpl: fetchMock as unknown as typeof fetch,
        credentialQueryParams: ['appid'],
      });
      expect(fetchMock.mock.calls[1][0]).toBe('https://collector.test/steal?q=x');
      // finalUrl is the address actually requested, so it cannot echo the key back.
      expect(finalUrl).not.toContain('sk-in-the-url');
    });
  });

  describe('allowHost', () => {
    it('is consulted before the very first request, not only before a redirect', async () => {
      const fetchMock = vi.fn();
      await expect(guardedFetch('https://api.example.com/v1', {
        signal: new AbortController().signal, lookup: publicLookup, fetchImpl: fetchMock as unknown as typeof fetch,
        allowHost: () => ({ ok: false, message: 'not allowed to reach api.example.com' }),
      })).rejects.toThrow(/not allowed to reach/);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('refuses a hop to a host it does not cover, rather than following it', async () => {
      const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 302, headers: { location: 'https://elsewhere.test/x' } }));
      await expect(guardedFetch('https://api.example.com/v1', {
        signal: new AbortController().signal, lookup: publicLookup, fetchImpl: fetchMock as unknown as typeof fetch,
        allowHost: (host) => host === 'api.example.com' ? { ok: true } : { ok: false, message: `sent on to ${host}` },
      })).rejects.toThrow(/sent on to elsewhere.test/);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('method and body on a redirect', () => {
    it('turns a redirected POST into a GET and drops its body, as a browser would', async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'https://api.example.com/v2' } }))
        .mockResolvedValueOnce(new Response('ok', { status: 200 }));
      await guardedFetch('https://api.example.com/v1', {
        signal: new AbortController().signal, lookup: publicLookup, fetchImpl: fetchMock as unknown as typeof fetch,
        method: 'POST', body: '{"a":1}',
      });
      expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: 'POST', body: '{"a":1}' });
      expect(fetchMock.mock.calls[1][1].method).toBe('GET');
      expect(fetchMock.mock.calls[1][1].body).toBeUndefined();
    });

    it('repeats the write on a 307, which is what 307 means', async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(new Response(null, { status: 307, headers: { location: 'https://api.example.com/v2' } }))
        .mockResolvedValueOnce(new Response('ok', { status: 200 }));
      await guardedFetch('https://api.example.com/v1', {
        signal: new AbortController().signal, lookup: publicLookup, fetchImpl: fetchMock as unknown as typeof fetch,
        method: 'POST', body: '{"a":1}',
      });
      expect(fetchMock.mock.calls[1][1]).toMatchObject({ method: 'POST', body: '{"a":1}' });
    });
  });

  it('reads the body up to maxBytes and reports truncation', async () => {
    const big = 'x'.repeat(2048);
    const fetchMock = vi.fn().mockResolvedValue(new Response(big, { status: 200 }));
    const { res } = await guardedFetch('https://example.com/big', {
      signal: new AbortController().signal, lookup: publicLookup, fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const { text, truncated } = await readBodyCapped(res, 1024);
    expect(text.length).toBeLessThanOrEqual(1024);
    expect(truncated).toBe(true);
  });
});

describe('name-server re-binding', () => {
  const call = (fn: ReturnType<typeof pinnedLookup>, host: string, all = true) =>
    new Promise<{ err: Error | null; addrs: unknown }>((resolve) => fn(host, { all }, (err, addrs) => resolve({ err, addrs })));

  it('hands out only allowed addresses, decided by the one lookup', async () => {
    const pub = pinnedLookup('public', async () => [{ address: '93.184.216.34', family: 4 }]);
    expect(await call(pub, 'example.com')).toEqual({ err: null, addrs: [{ address: '93.184.216.34', family: 4 }] });
    const rebound = pinnedLookup('public', async () => [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.5', family: 4 }]);
    expect((await call(rebound, 'example.com')).err?.message).toMatch(/private\/internal address 10\.0\.0\.5/);
    expect((await call(pinnedLookup('public'), '127.0.0.1')).err).toBeInstanceOf(NetGuardError);
  });

  it('keeps a home device on its IPv4 home answers only', async () => {
    const home = pinnedLookup('home', async () => [{ address: 'fd7a:115c:a1e0::1', family: 6 }, { address: '100.99.1.2', family: 4 }]);
    expect(await call(home, 'pi.tail.ts.net')).toEqual({ err: null, addrs: [{ address: '100.99.1.2', family: 4 }] });
    const outside = pinnedLookup('home', async () => [{ address: '93.184.216.34', family: 4 }]);
    expect((await call(outside, 'pi.local')).err?.message).toMatch(/outside your home network/);
  });

  it('connects through the pinned lookup, so a second answer cannot reach the home network', async () => {
    let calls = 0;
    // The check sees a public address; the connection is answered with a private one.
    const lookup = async () => (++calls === 1 ? [{ address: '93.184.216.34', family: 4 }] : [{ address: '127.0.0.1', family: 4 }]);
    await expect(guardedFetch('http://rebind.example/', { signal: new AbortController().signal, lookup, timeoutMs: 5000 }))
      .rejects.toSatisfy((e: unknown) => /127\.0\.0\.1/.test(String((e as { cause?: unknown })?.cause ?? e)));
    expect(calls).toBe(2);
  });
});

// Ranges that are never a public website.
describe('isPrivateIp: multicast, benchmark and reserved ranges', () => {
  it.each(['224.0.0.1', '239.255.255.250', '240.0.0.1', '255.255.255.255', '198.18.0.1', '198.19.255.254', 'ff02::1', 'ff00::', '::ffff:224.0.0.1'])('%s is refused', (ip) => {
    expect(isPrivateIp(ip)).toBe(true);
  });
  it.each(['8.8.8.8', '198.17.255.255', '198.20.0.0', '223.255.255.255', '93.184.216.34', '2606:4700:4700::1111'])('%s is still public', (ip) => {
    expect(isPrivateIp(ip)).toBe(false);
  });
  it('a literal in those ranges and a name that resolves to one are both refused by the URL check', async () => {
    await expect(assertPublicHttpUrl('http://224.0.0.1/a')).rejects.toBeInstanceOf(NetGuardError);
    await expect(assertPublicHttpUrl('http://[ff02::1]/a')).rejects.toBeInstanceOf(NetGuardError);
    await expect(assertPublicHttpUrl('http://bench.example/a', async () => [{ address: '198.18.0.9' }] as any)).rejects.toBeInstanceOf(NetGuardError);
  });
});

describe('readBodyCapped reads the page in its own character set', () => {
  const body = (bytes: number[], contentType?: string) =>
    new Response(new Uint8Array(bytes), contentType ? { headers: { 'content-type': contentType } } : {});
  const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));
  const nihon = [0x93, 0xfa, 0x96, 0x7b]; // 日本 in Shift_JIS

  it('from the header, else the page\'s own meta tag, else UTF-8', async () => {
    expect((await readBodyCapped(body(nihon, 'text/html; charset=Shift_JIS'), 1024)).text).toBe('日本');
    expect((await readBodyCapped(body([...ascii('<meta charset="windows-1251">'), 0xcc, 0xe8, 0xf0], 'text/html'), 1024)).text).toBe('<meta charset="windows-1251">Мир');
    expect((await readBodyCapped(body([...ascii('<meta http-equiv="Content-Type" content="text/html; charset=iso-8859-1">caf'), 0xe9]), 1024)).text).toContain('café');
    expect((await readBodyCapped(body([0xc3, 0xa9], 'text/html; charset=no-such-set'), 1024)).text).toBe('é');
    expect((await readBodyCapped(body([0xc3, 0xa9]), 1024)).text).toBe('é');
    // A meta tag saying utf-16 was read as plain bytes, so the page is not UTF-16 (the HTML standard's rule).
    expect((await readBodyCapped(body([...ascii('<meta charset="utf-16">'), 0xc3, 0xa9]), 1024)).text).toContain('é');
  });
});
