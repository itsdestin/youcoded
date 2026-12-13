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
