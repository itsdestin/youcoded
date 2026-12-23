import { describe, it, expect } from 'vitest';
import { completeAddress, normalizeEndpoint, sameEndpoint } from '../src/shared/endpoint-address';

describe('normalizeEndpoint', () => {
  it('ignores case of the host, a trailing slash and a trailing /v1', () => {
    expect(normalizeEndpoint('https://API.InceptionLabs.ai/v1/')).toBe('https://api.inceptionlabs.ai');
    expect(normalizeEndpoint('https://api.inceptionlabs.ai')).toBe('https://api.inceptionlabs.ai');
  });
  it('keeps a meaningful path (a provider served below the root)', () => {
    expect(normalizeEndpoint('https://api.z.ai/api/paas/v4')).toBe('https://api.z.ai/api/paas/v4');
    expect(normalizeEndpoint('https://api.fireworks.ai/inference/v1/')).toBe('https://api.fireworks.ai/inference');
  });
  it('keeps the port and the scheme, so http and https are different services', () => {
    expect(normalizeEndpoint('http://127.0.0.1:1234/v1')).toBe('http://127.0.0.1:1234');
    expect(sameEndpoint('http://api.example.com', 'https://api.example.com')).toBe(false);
  });
  it('drops a query string and fragment', () => {
    expect(normalizeEndpoint('https://api.example.com/v1?x=1#y')).toBe('https://api.example.com');
  });
  it('answers null for something that is not an http(s) address', () => {
    expect(normalizeEndpoint('')).toBeNull();
    expect(normalizeEndpoint('not a url')).toBeNull();
    expect(normalizeEndpoint('ftp://example.com')).toBeNull();
  });
  it('sameEndpoint is false when either side is not an address', () => {
    expect(sameEndpoint('not a url', 'not a url')).toBe(false);
    expect(sameEndpoint('https://a.com/v1', 'https://A.com/')).toBe(true);
  });
});

describe('completeAddress', () => {
  it('assumes http only for this computer and private networks', () => {
    for (const t of ['localhost:11434/v1', '127.0.0.1:1234', '10.0.0.5', '192.168.1.20:8080', '172.16.0.2', '100.101.102.103', 'gpu.local', 'nas:1234', '[::1]:8080']) {
      expect(completeAddress(t)).toBe(`http://${t}`);
    }
  });
  it('assumes https for a public name that only starts like a private range, so a key is not sent in the clear', () => {
    for (const t of ['10.example.com', '192.168.example.com', '127.example.com', '172.16.example.com', '100.64.example.com/v1']) {
      expect(completeAddress(t)).toBe(`https://${t}`);
    }
  });
  it('gives an IPv6 address http only when it is this computer or a private one', () => {
    for (const t of ['[fd7a:115c:a1e0::1]:11434', '[fe80::1]:8080', '[::]:1234']) expect(completeAddress(t)).toBe(`http://${t}`);
    for (const t of ['[2606:4700::1111]', '[2001:db8::1]:8443/v1']) expect(completeAddress(t)).toBe(`https://${t}`);
  });
});
