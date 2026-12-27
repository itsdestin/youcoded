// Two devices that never hear each other's announcements connect because each is told, through the relay, where the other listens.
import { afterEach, describe, expect, it } from 'vitest';
import { serviceWorld } from './service-world';
import { sameNetworkPair, parseWhere } from '../../src/main/mesh/direct/where';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });

describe('devices told where each other are through the relay', () => {
  it('connect with no announcement heard, and the relay sees no address', async () => {
    W = serviceWorld(['A', 'B'], { direct: 'told' });
    const A = await W.boot('A'); const B = await W.boot('B');
    await A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => A.svc.status().directPeers.length === 1 && B.svc.status().directPeers.length === 1, 'connected directly', 30_000);
    for (const f of W.hub.stored) expect(f.includes(Buffer.from('127.0.0.1'))).toBe(false);
  }, 120_000);
  it('find each other again from the last told address when the server is gone, and a removed device is not called', async () => {
    W = serviceWorld(['A', 'B'], { direct: 'told' });
    const A = await W.boot('A'); const B = await W.boot('B');
    await A.svc.createSet(); await W.pair('A', 'B');
    const connected = () => A.svc.status().directPeers.length === 1 && B.svc.status().directPeers.length === 1;
    await W.until(connected, 'connected directly', 30_000);
    A.carrier.online = false; B.carrier.online = false;   // the server is unreachable for both
    A.svc.directCut(); B.svc.directCut();
    await W.until(() => A.svc.status().directPeers.length === 0, 'cut', 30_000);
    // (the world's clock passes a minute; the carrier looks at it on its own real 5 s tick)
    await W.elapse(65_000);
    await W.until(async () => { await new Promise((r) => setTimeout(r, 250)); return connected(); }, 'connected again with no server', 600_000, 1_000);
    expect(A.carrier.online || B.carrier.online).toBe(false);
    // a removed device stays out: the link goes and the minute's calls do not bring it back
    await A.svc.removeDevice(B.svc.status().deviceId);
    await W.until(() => A.svc.status().directPeers.length === 0, 'removed device dropped', 60_000);
    for (let i = 0; i < 2; i++) { await W.elapse(65_000); await new Promise((r) => setTimeout(r, 5_500)); }
    expect(A.svc.status().directPeers).toEqual([]);
  }, 120_000);
  it('only an address inside one of my own networks is ever called', () => {
    const ifaces = { lan0: [{ family: 'IPv4', address: '192.168.4.46', netmask: '255.255.252.0' }] } as never;
    const pair = (t: string) => sameNetworkPair(['192.168.4.46'], [t], false, ifaces)?.remote ?? null;
    expect(pair('192.168.7.9')).toBe('192.168.7.9');
    for (const t of ['192.168.8.1', '10.0.0.1', '8.8.8.8', '127.0.0.1', '100.111.147.124', 'example.com', '192.168.4.01x']) expect(pair(t), t).toBeNull();
    expect(parseWhere({ h: ['1.2.3.4'], p: 0, x: 1, a: true })).toBeNull();
  });
});
