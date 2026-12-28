// Whether the real announcement socket can send AND hear on a Mac. WHY its own test: the other direct tests use loopback or a
// stand-in network, and an iPhone (same system family) refuses these sends. Runs in the Mac job only: a developer's Mac may be offline.
import { describe, expect, it, vi } from 'vitest';
import { UdpDiscovery, privateInterfaceAddresses } from '../../src/main/mesh/direct/discovery';

describe.runIf(process.platform === 'darwin' && !!process.env.CI)('home-wifi announcements on a real Mac network', () => {
  it('an announcement leaves and comes back through the multicast group, with no send or join problem', async () => {
    const problems: string[] = [];
    const heard: number[] = [];
    const d = new UdpDiscovery({ interfaces: () => privateInterfaceAddresses(), everyMs: 200, log: (e, f) => problems.push(`${e} ${f?.why ?? ''}`) });
    expect(privateInterfaceAddresses()).not.toEqual([]);
    d.start({ port: () => 4242, secrets: () => [Buffer.alloc(32, 7)], now: Date.now, found: (_host, port) => heard.push(port) });   // (the group loops our own packets back)
    try {
      await vi.waitFor(() => { expect(problems.length > 0 || heard.includes(4242)).toBe(true); }, { timeout: 8_000, interval: 100 });
    } finally { d.stop(); }
    expect(problems).toEqual([]);
    expect(heard).toContain(4242);
  });
});
