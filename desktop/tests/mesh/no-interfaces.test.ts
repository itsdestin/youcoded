// Android refuses an app the list of its own network addresses (os.networkInterfaces() throws). The Mesh must still start, pair and restart,
// through the server: the same-wifi path is never the condition for starting.
import os from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ManualPeers } from '../../src/main/mesh/direct/discovery';
import { deviceInterfaces } from '../../src/main/mesh/direct/interfaces';
import { JoinWorld } from './join-world';

const refused = (): never => { throw Object.assign(new Error('A system error occurred: uv_interface_addresses returned Unknown system error 13 (Unknown system error 13)'), { code: 'ERR_SYSTEM_ERROR' }); };
let W: JoinWorld | null = null;
afterEach(async () => { await W?.close(); W = null; vi.restoreAllMocks(); });

describe('a device that may not ask for its addresses', () => {
  it('starts, pairs and restarts, with no addresses known', async () => {
    const asked = vi.spyOn(os, 'networkInterfaces').mockImplementation(refused);
    W = await new JoinWorld().init();
    const direct = () => ({ platform: 'android', direct: { env: { YOUCODED_MESH_DIRECT: '1' }, discovery: new ManualPeers([]), tell: true } });
    await W.boot('A', direct()); await W.boot('B', direct());
    await W.makeSet('A', 'B');
    await W.stop('B'); await W.boot('B', direct());
    await W.settle(['A', 'B']);
    expect(asked).toHaveBeenCalled();
    expect(W.get('B').status().directPeers).toEqual([]);
  }, 120_000);
  it('only that refusal means "none known"; any other failure stays a failure', () => {
    vi.spyOn(os, 'networkInterfaces').mockImplementation(refused);
    expect(deviceInterfaces()).toEqual({});
    vi.spyOn(os, 'networkInterfaces').mockImplementation(() => { throw new Error('something else'); });
    expect(() => deviceInterfaces()).toThrow('something else');
  });
});
