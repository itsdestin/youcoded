// Two devices that never hear each other's announcements connect because each is told, through the relay, where the other listens.
import { afterEach, describe, expect, it } from 'vitest';
import { serviceWorld } from './service-world';
import { sameNetworkPair, parseWhere, networkMark, sameNetworkMark, portsForMinute } from '../../src/main/mesh/direct/where';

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
    // settle: the wait below ends on the connection itself; the server staying away afterwards is what is checked
    await W.until(async () => { await new Promise((r) => setTimeout(r, 250)); return connected(); }, 'connected again with no server', 600_000, 1_000);
    expect(A.carrier.online || B.carrier.online).toBe(false);
    // a removed device stays out: the link goes and the minute's calls do not bring it back
    await A.svc.removeDevice(B.svc.status().deviceId);
    await W.until(() => A.svc.status().directPeers.length === 0, 'removed device dropped', 60_000);
    for (let i = 0; i < 2; i++) { await W.elapse(65_000); await new Promise((r) => setTimeout(r, 5_500)); }
    expect(A.svc.status().directPeers).toEqual([]);
  }, 120_000);
  it('keeps the last told address across a restart with the server gone', async () => {
    W = serviceWorld(['A', 'B'], { direct: 'told' });
    const A = await W.boot('A'); const B = await W.boot('B');
    await A.svc.createSet(); await W.pair('A', 'B');
    const connected = (x: typeof A, y: typeof B) => x.svc.status().directPeers.length === 1 && y.svc.status().directPeers.length === 1;
    await W.until(() => connected(A, B), 'connected directly', 30_000);
    // (loopback has no firewall to open, so the call that works here is the one to the listener: each comes back on its old port)
    const same = (d: typeof A) => ({ direct: { env: { YOUCODED_MESH_DIRECT: '1' }, allowLoopback: true, bindHosts: ['127.0.0.1'], tell: true, port: d.svc.directPort() as number } });
    const [a, b] = [same(A), same(B)];
    await W.stopAll();
    const A2 = await W.boot('A', a, false); const B2 = await W.boot('B', b, false);   // not signed in to the server
    await W.elapse(65_000);
    // settle: the wait below ends on the connection itself; the server staying away afterwards is what is checked
    await W.until(async () => { await new Promise((r) => setTimeout(r, 250)); return connected(A2, B2); }, 'connected after the restart', 100_000, 1_000);
    expect(A2.carrier.online || B2.carrier.online).toBe(false);
  }, 120_000);
  it('the remembered address is for the network it was told on', () => {
    const home = (v4: string, v6: string[] = []) => networkMark(v4, { lan0: [{ family: 'IPv4', address: v4, netmask: '255.255.255.0' }, ...v6.map((address) => ({ family: 'IPv6', address, internal: false }))] } as never)!;
    const a = home('192.168.1.20', ['2001:db8:1:2::5', 'fe80::1']);
    expect(a.v6).toEqual(['2001:db8:1:2']);
    expect(sameNetworkMark(a, home('192.168.1.20', ['2001:db8:1:2:aaaa::9']))).toBe(true);
    expect(sameNetworkMark(a, home('192.168.1.20'))).toBe(true);                              // the router stopped handing out its range
    expect(sameNetworkMark(a, home('192.168.1.21', ['2001:db8:1:2::5']))).toBe(false);
    expect(sameNetworkMark(a, home('192.168.1.20', ['2001:db8:9:9::5']))).toBe(false);       // same numbers, another router
    expect(networkMark('10.0.0.1', {})).toBeNull();
  });
  it('each minute has its own pair of call ports, which both sides work out alike', () => {
    for (let m = 29_800_000; m < 29_800_009; m++) {
      const mineSide = portsForMinute(50_000, 30_000, m); const theirSide = portsForMinute(30_000, 50_000, m);
      expect(mineSide).toEqual({ theirs: theirSide.mine, mine: theirSide.theirs });
    }
    const seen = new Set(Array.from({ length: 8 }, (_, i) => portsForMinute(50_000, 30_000, 29_800_000 + i).mine));
    expect(seen.size).toBe(8);                                                               // longer than a firewall's two minutes before one comes round
    expect(portsForMinute(65_535, 30_000, 7).theirs).toBe(65_535);
  });
  it('only an address inside one of my own networks is ever called', () => {
    const ifaces = { lan0: [{ family: 'IPv4', address: '192.168.4.46', netmask: '255.255.252.0' }] } as never;
    const pair = (t: string) => sameNetworkPair(['192.168.4.46'], [t], false, ifaces)?.remote ?? null;
    expect(pair('192.168.7.9')).toBe('192.168.7.9');
    for (const t of ['192.168.8.1', '10.0.0.1', '8.8.8.8', '127.0.0.1', '100.111.147.124', 'example.com', '192.168.4.01x']) expect(pair(t), t).toBeNull();
    expect(parseWhere({ h: ['1.2.3.4'], p: 0, x: 1, a: true })).toBeNull();
  });
});
