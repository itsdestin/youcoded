// Coming back must connect at once, not at the next minute: a knock is answered by a call, the listening port stays the same after a restart, and Tailscale counts only where it really is Tailscale.
import os from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { tailnetAddresses } from '../../src/main/mesh/direct/discovery';
import { isKnock, knockPacket, type Knock } from '../../src/main/mesh/direct/knock';
import { tailnetPair } from '../../src/main/mesh/direct/where';
import { DirectCarrier, type Remembered } from '../../src/main/mesh/direct/peers';
import { generateIdentity } from '../../src/main/mesh/crypto/identity';
import { until } from './join-world';

const carriers: DirectCarrier[] = [];
afterEach(async () => { for (const c of carriers.splice(0)) await c.stop(); });

const A = generateIdentity(); const B = generateIdentity();
const secret = Buffer.alloc(32, 5);
const keys = new Map([[A.deviceId.toString('hex'), A.signKey], [B.deviceId.toString('hex'), B.signKey]]);
function make(id: typeof A, extra: Partial<ConstructorParameters<typeof DirectCarrier>[0]> = {}): DirectCarrier {
  const c = new DirectCarrier({ identity: id, secrets: () => new Map([[1, secret]]), currentLabel: () => 1, signKeyFor: (d) => keys.get(d.toString('hex')), bindHosts: ['127.0.0.1'], allowLoopback: true, ...extra });
  carriers.push(c); return c;
}

describe('the knock', () => {
  it('is an mDNS question that names one service and nothing about the device', () => {
    const p = knockPacket();
    expect(isKnock(p)).toBe(true);
    expect(p.length).toBeLessThan(40);
    expect(p.toString('latin1')).toContain('_ycmesh');
    expect(p.toString('latin1')).not.toContain(os.hostname());
    const answer = Buffer.from(p); answer[2] = 0x84;
    expect(isKnock(answer)).toBe(false);
    expect(isKnock(Buffer.from('not a question at all, _ycmesh'))).toBe(false);
  });

  it('is answered by a call at once', async () => {
    let heard!: (from: string) => void;
    const ear: Knock = { start: (h) => { heard = h; }, send: () => undefined, stop: () => undefined };
    const b = make(B); const port = await b.start();
    const remembered: Remembered = { where: { hosts: ['127.0.0.1'], port, punch: 40_000, ask: false }, mine: undefined, net: { v4: 'elsewhere', v6: [] }, at: Date.now() };
    // a recheck far longer than the test: only the knock can cause the call
    const a = make(A, { knock: ear, remembered: { list: [[B.deviceId.toString('hex'), remembered]], save: () => undefined }, limits: { recheckMs: 3_600_000 } });
    await a.start();
    expect(a.connected).toBe(false);
    heard('127.0.0.1');
    await until(() => a.connected && b.connected, 'connected', 3_000);
  });

  it('is sent at the start and when the device comes back', async () => {
    let sent = 0;
    const a = make(A, { knock: { start: () => undefined, send: () => { sent++; }, stop: () => undefined } });
    await a.start();
    expect(sent).toBe(1);
    await a.wake();
    expect(sent).toBe(2);
  });
});

describe('the listening port', () => {
  it('is the same after a restart, and another is taken when it is in use', async () => {
    const first = make(A); const port = await first.start();
    const clash = make(A); expect(await clash.start()).not.toBe(port);
    await first.stop();
    expect(await make(A).start()).toBe(port);
  });
});

describe('Tailscale', () => {
  const net = (address: string, family: 'IPv4' | 'IPv6') => ({ address, family, internal: false, netmask: '', mac: '', cidr: null }) as os.NetworkInterfaceInfo;
  const real = { utun4: [net('100.101.102.103', 'IPv4'), net('fd7a:115c:a1e0::1234', 'IPv6')] };
  const carrierNat = { rmnet0: [net('100.72.1.2', 'IPv4'), net('2001:db8::1', 'IPv6')] };
  it('counts only where the adapter also has Tailscale\'s own IPv6 range', () => {
    expect(tailnetAddresses(real)).toEqual(['100.101.102.103']);
    expect(tailnetAddresses(carrierNat)).toEqual([]);
    expect(tailnetPair(['100.101.102.103'], ['192.168.1.4', '100.64.0.9'], real)).toEqual({ local: '100.101.102.103', remote: '100.64.0.9' });
    expect(tailnetPair(['100.72.1.2'], ['100.64.0.9'], carrierNat)).toBeNull();
  });
});
