// On Android the system refuses the backend its own addresses, so the host app is asked. A stand-in for the app here.
import os from 'node:os';
import { describe, expect, it, vi } from 'vitest';

const host = vi.hoisted(() => ({ answer: null as unknown }));
vi.mock('../../src/main/headless/host-bridge', () => ({
  hasHost: () => true, hostNotify: () => undefined,
  hostCall: async () => { if (host.answer === null) throw new Error('The app did not answer networkInterfaces.'); return host.answer; },
}));

import { privateInterfaceAddresses } from '../../src/main/mesh/direct/discovery';
import { deviceInterfaces, learnDeviceInterfaces } from '../../src/main/mesh/direct/interfaces';
import { networkMark, sameNetworkPair } from '../../src/main/mesh/direct/where';

describe('addresses told by the host app', () => {
  it('are none when it does not answer, then read like the system\'s own, by the same rules', async () => {
    vi.spyOn(os, 'networkInterfaces').mockImplementation(() => { throw new Error('uv_interface_addresses returned Unknown system error 13'); });
    await learnDeviceInterfaces();
    expect(deviceInterfaces()).toEqual({});
    const row = (name: string, address: string, prefix: number, family = 4) => ({ name, address, prefix, family });
    host.answer = [row('wlan0', '192.168.4.46', 22), row('wlan0', 'fe80::1', 64, 6), row('wlan0', '2001:db8:1:2::9', 64, 6), row('tun0', '10.8.0.2', 24), row('wlan1', '100.101.1.2', 10), { junk: 1 }];
    await learnDeviceInterfaces();
    expect(privateInterfaceAddresses()).toEqual(['192.168.4.46']);                      // no tunnel, nothing outside the private ranges
    expect(sameNetworkPair(['192.168.4.46'], ['192.168.7.9'], false)?.remote).toBe('192.168.7.9');
    expect(networkMark('192.168.4.46')).toEqual({ v4: '192.168.4.46/255.255.252.0', v6: ['2001:db8:1:2'] });
    host.answer = null;
    await learnDeviceInterfaces();
    expect(privateInterfaceAddresses()).toEqual(['192.168.4.46']);                      // one unanswered question keeps the last answer
  });
});
