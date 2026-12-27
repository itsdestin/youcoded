// The Devices state carries the clock-skew report with the device's name (engine state `clockSkew`).
import { describe, expect, it } from 'vitest';
import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';

describe('mesh:state clockSkew', () => {
  const ui = (skew: { peer: string; seconds: number } | null) => new MeshDevicesUi({ directClockSkew: () => skew, deviceOwner: { serverTime: () => null } } as never) as unknown as { skewView: (rows: Array<{ id: string; name: string }>) => unknown };
  it('names the device and carries the seconds', () => {
    expect(ui({ peer: 'ab', seconds: 300 }).skewView([{ id: 'ab', name: 'Laptop' }])).toEqual({ clockSkew: { peer: 'ab', peerName: 'Laptop', seconds: 300 } });
  });
  it('absent when there is none, and a device not on the list has no name', () => {
    expect(ui(null).skewView([])).toEqual({});
    expect(ui({ peer: 'zz', seconds: -200 }).skewView([{ id: 'ab', name: 'Laptop' }])).toEqual({ clockSkew: { peer: 'zz', peerName: null, seconds: -200 } });
  });
});
