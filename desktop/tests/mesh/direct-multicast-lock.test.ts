// The phone's multicast lock is held exactly while same-wifi discovery runs (A7/C3): taken at start, given back at stop, never twice, never when stop comes without start.
import { describe, expect, it } from 'vitest';
import { UdpDiscovery, type PacketSocket } from '../../src/main/mesh/direct/discovery';

const sock = (): PacketSocket => ({ send: () => undefined, onPacket: () => undefined, close: () => undefined });
const start = (d: UdpDiscovery): void => d.start({ port: () => 0, secrets: () => [], now: () => 0, found: () => undefined });

describe('UdpDiscovery multicast lock', () => {
  it('is taken at start and released at stop, once each', () => {
    const calls: string[] = [];
    const d = new UdpDiscovery({ socket: sock, interfaces: () => [], everyMs: 1_000_000, multicastLock: { acquire: () => calls.push('on'), release: () => calls.push('off') } });
    d.stop(); expect(calls).toEqual([]);
    start(d); start(d); expect(calls).toEqual(['on']);
    d.stop(); d.stop(); expect(calls).toEqual(['on', 'off']);
  });
  it('an injected socket with no lock asks the phone for nothing', () => {
    const d = new UdpDiscovery({ socket: sock, interfaces: () => [], everyMs: 1_000_000 });
    expect(() => { start(d); d.stop(); }).not.toThrow();
  });
});

// Two-computer run 8: the real multicast socket must really LISTEN on the discovery port. A send before the bind finished gave it a random port instead (and hid the bind error).
import dgram from 'node:dgram';
import { vi } from 'vitest';
const DISCOVERY_PORT = 47653;
/** Is the discovery port free to bind WITHOUT sharing? If not (another program holds it) or the environment forbids it, the test cannot say anything, and says why. */
function portFree(): Promise<string | null> {
  return new Promise((r) => { const s = dgram.createSocket('udp4'); s.once('error', (e) => r(`cannot probe port ${DISCOVERY_PORT}: ${(e as NodeJS.ErrnoException).code}`)); s.bind(DISCOVERY_PORT, () => s.close(() => r(null))); });
}
describe('the real discovery socket listens on the discovery port (review, run 8)', () => {
  it('after start() the port is held (a probe that does not share it is refused), and a close lets go', async () => {
    const why = await portFree();
    if (why) { console.warn(`skipped: ${why}`); return; }   // WHY a visible skip reason: a silent pass here would hide exactly the failure this test exists for
    const { UdpDiscovery } = await import('../../src/main/mesh/direct/discovery');
    const d = new UdpDiscovery({ interfaces: () => ['127.0.0.1'], multicastLock: { acquire: () => undefined, release: () => undefined }, log: () => undefined });
    d.start({ port: () => 4242, secrets: () => [Buffer.alloc(32, 1)], now: Date.now, found: () => undefined });   // the first announcement is asked for at once, before the bind can have finished
    try {
      await vi.waitFor(async () => { expect(await portFree()).not.toBeNull(); }, { timeout: 5_000, interval: 50 });
    } finally { d.stop(); }
    await vi.waitFor(async () => { expect(await portFree()).toBeNull(); }, { timeout: 5_000, interval: 50 });
  });
});
