// The trial build's relay: one exact address on the person's own Tailscale network, and nothing in an official build.
import { afterEach, describe, expect, it, vi } from 'vitest';

const official = vi.hoisted(() => ({ on: false }));
vi.mock('../src/main/official-build', () => ({ get OFFICIAL_BUILD() { return official.on; } }));
import { trialRelayUrl } from '../src/main/mesh/relay-url';
import { assertSafeRelayUrl } from '../src/main/mesh/relay-client';

const named = (url: string) => vi.stubEnv('YOUCODED_MESH_TRIAL_RELAY', url);
afterEach(() => { vi.unstubAllEnvs(); official.on = false; });

describe('the trial relay', () => {
  it('accepts the named address when Tailscale handed it out', () => {
    for (const url of ['ws://100.64.0.1:8987', 'ws://100.127.255.254:8987']) {
      named(url);
      expect(trialRelayUrl()).toBe(url);
      expect(() => assertSafeRelayUrl(url)).not.toThrow();
    }
  });
  it('refuses every other plain address, named or not', () => {
    for (const url of ['ws://100.63.0.1:8987', 'ws://100.128.0.1:8987', 'ws://192.168.1.20:8987', 'ws://100.64.example.com:8987', 'ws://example.com:8987']) {
      named(url);
      expect(() => assertSafeRelayUrl(url)).toThrow('insecure-relay-url');
    }
    named('ws://100.64.0.1:8987');
    expect(() => assertSafeRelayUrl('ws://100.64.0.2:8987')).toThrow('insecure-relay-url');
  });
  it('is nothing in an official build', () => {
    official.on = true;
    named('ws://100.64.0.1:8987');
    expect(trialRelayUrl()).toBeUndefined();
    expect(() => assertSafeRelayUrl('ws://100.64.0.1:8987')).toThrow('insecure-relay-url');
  });
});
