// The same-wifi on/off setting: on by default (DECISIONS section 9), switchable live, remembered across restarts, and "off" means no listener, no discovery and no connection at all.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { serviceWorld } from './service-world';
import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';
import { meshChannels } from '../../src/main/ipc/mesh';
import { IPC } from '../../src/shared/backend-contract';
import type { Discovery } from '../../src/main/mesh/direct/discovery';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });
const reachable = (port: number): Promise<boolean> => new Promise((r) => { const s = net.connect({ host: '127.0.0.1', port }); s.on('connect', () => { s.destroy(); r(true); }); s.on('error', () => r(false)); });
/** A discovery that only counts how often it is started and stopped, and how many are running now. */
function counting() { const c = { starts: 0, stops: 0, running: 0 }; const d: Discovery = { start: () => { c.starts++; c.running++; }, stop: () => { c.stops++; c.running = Math.max(0, c.running - 1); } }; return { c, d }; }
const withDiscovery = (d: Discovery) => ({ direct: { env: { YOUCODED_MESH_DIRECT: '1' }, allowLoopback: true, bindHosts: ['127.0.0.1'], discovery: d } });

/** A set of two: a lone device never listens (there is nobody to connect to). */
async function pairOf(A: Awaited<ReturnType<typeof W.boot>>): Promise<void> {
  const B = await W.boot('B'); await A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
}

describe('same-wifi setting', () => {
  it('the network window is not asked for until there is a second device', async () => {
    W = serviceWorld(['A', 'B'], { direct: true });
    const A = await W.boot('A', { platform: 'darwin' }); await A.svc.createSet();
    expect(A.svc.directSetting().needsAsk).toBeUndefined();
    const B = await W.boot('B'); await W.pair('A', 'B');
    await W.until(() => A.svc.directSetting().needsAsk === true, 'asked once paired', 60_000);
    expect(B.svc.directSetting().needsAsk).toBeUndefined();   // (linux never asks)
  }, 120_000);
  it('a device with no other device listens and announces nothing', async () => {
    const { c, d } = counting();
    W = serviceWorld(['A'], { direct: true });
    const A = await W.boot('A', withDiscovery(d)); await A.svc.createSet();
    expect(c.starts).toBe(0);
    expect(await reachable(A.svc.directPort() as number)).toBe(false);
  });
  it('is on by default and available in test mode; the state carries it', async () => {
    W = serviceWorld(['A', 'B'], { direct: true });
    const A = await W.boot('A'); await pairOf(A);
    expect(A.svc.directSetting()).toEqual({ enabled: true, available: true });
    expect((await new MeshDevicesUi(A.svc).state()).direct).toEqual({ enabled: true, available: true });
    expect(await reachable(A.svc.directPort() as number)).toBe(true);
  });
  it('off: the listener closes, discovery stops, a live connection is dropped, and no socket is left; on: all of it comes back, no restart', async () => {
    const { c, d } = counting();
    W = serviceWorld(['A', 'B'], { direct: true });
    const A = await W.boot('A', withDiscovery(d)); const B = await W.boot('B');
    await A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
    B.svc.directDial('127.0.0.1', A.svc.directPort() as number);
    await W.until(() => A.svc.status().directPeers.length === 1, 'linked', 5_000);
    const port = A.svc.directPort() as number;
    expect(c.running).toBe(1);

    expect(await A.svc.setDirectEnabled(false)).toEqual({ enabled: false, available: true });
    expect(c.running).toBe(0);                                             // discovery stopped
    expect(A.svc.status().directPeers).toEqual([]);                        // the link was dropped
    expect(await reachable(port)).toBe(false);                             // nothing listens
    B.svc.directDial('127.0.0.1', port);                                   // and a dial from the other device finds nobody home
    await new Promise((r) => setTimeout(r, 300));                          // settle: nothing may connect
    expect(A.svc.status().directPeers).toEqual([]);

    expect(await A.svc.setDirectEnabled(true)).toEqual({ enabled: true, available: true });
    expect(c.running).toBe(1);                                             // discovery runs again
    await W.until(async () => (await reachable(A.svc.directPort() as number)), 'listening again', 5_000);
    B.svc.directDial('127.0.0.1', A.svc.directPort() as number);
    await W.until(() => A.svc.status().directPeers.length === 1, 'linked again', 15_000);
  }, 120_000);
  it('a damaged settings file keeps off off, and with both copies damaged nothing listens', async () => {
    W = serviceWorld(['A', 'B'], { direct: true });
    const A = await W.boot('A'); await pairOf(A);
    await A.svc.setDirectEnabled(false);
    const file = path.join(A.dir, 'mesh', 'mesh-settings.json');
    for (const bad of [[file], [file, `${file}.good`]]) {
      await W.stop('A');
      for (const f of bad) fs.writeFileSync(f, '{"directEn');
      expect((await W.boot('A')).svc.directSetting().enabled).toBe(false);
    }
  }, 120_000);
  it('the choice survives a restart: off stays off (nothing listens, discovery never starts); on stays on', async () => {
    const first = counting();
    W = serviceWorld(['A', 'B'], { direct: true });
    const A = await W.boot('A', withDiscovery(first.d)); await pairOf(A);
    await A.svc.setDirectEnabled(false);
    await W.stop('A');
    const second = counting();
    const A2 = await W.boot('A', withDiscovery(second.d));
    expect(A2.svc.directSetting()).toEqual({ enabled: false, available: true });
    expect(second.c.starts).toBe(0);
    expect(await reachable(A2.svc.directPort() as number)).toBe(false);
    await A2.svc.setDirectEnabled(true);
    await W.stop('A');
    const third = counting();
    const A3 = await W.boot('A', withDiscovery(third.d));
    expect(A3.svc.directSetting().enabled).toBe(true); expect(third.c.running).toBe(1);
  }, 60_000);
  it('with no same-wifi path in this build (the test-mode fence), the choice is saved and `available` says false', async () => {
    W = serviceWorld(['A']);
    const A = await W.boot('A'); await A.svc.createSet();
    expect(A.svc.directSetting()).toEqual({ enabled: true, available: false });
    expect(await A.svc.setDirectEnabled(false)).toEqual({ enabled: false, available: false });
    expect(A.svc.directPort()).toBeNull();
  });
  it('the two channels exist, are window-only, and answer off/off while the Mesh is not running', async () => {
    for (const n of [IPC.MESH_DIRECT_GET, IPC.MESH_DIRECT_SET]) expect(meshChannels.find((x) => x.name === n)?.remoteAllowed, n).toBe(false);
    const get = meshChannels.find((x) => x.name === IPC.MESH_DIRECT_GET)!; const set = meshChannels.find((x) => x.name === IPC.MESH_DIRECT_SET)!;
    expect(await (get.handler as (p: unknown, c: unknown) => unknown)({}, {})).toEqual({ enabled: false, available: false });
    expect(await (set.handler as (p: unknown, c: unknown) => unknown)({ enabled: true }, {})).toEqual({ enabled: false, available: false });
  });

  it.each(['darwin', 'win32'])('%s: nothing listens or announces until the network-access window was answered; `needsAsk` says so; answering starts it at once and is remembered', async (platform) => {
    const { c, d } = counting();
    W = serviceWorld(['A', 'B'], { direct: true });
    const A = await W.boot('A', { platform, ...withDiscovery(d) }); await pairOf(A);
    expect(A.svc.directSetting()).toEqual({ enabled: true, available: true, needsAsk: true });
    expect((await new MeshDevicesUi(A.svc).state()).direct?.needsAsk).toBe(true);
    expect(c.starts).toBe(0);                                              // no announcement
    expect(await reachable(A.svc.directPort() as number)).toBe(false);     // no listener
    // the person turning it off and on in the meantime changes nothing about the wait
    await A.svc.setDirectEnabled(false); await A.svc.setDirectEnabled(true);
    expect(c.running).toBe(0);
    expect(await new MeshDevicesUi(A.svc).directAskShown()).toEqual({ shown: false });

    expect(await A.svc.setDirectAskShown(true)).toBe(true);
    expect(A.svc.directSetting()).toEqual({ enabled: true, available: true });
    expect(c.running).toBe(1);
    await W.until(async () => (await reachable(A.svc.directPort() as number)), 'listening right after the answer', 5_000);
    // remembered: a restart listens at once, with no second ask
    await W.stop('A');
    const second = counting();
    const A2 = await W.boot('A', { platform, ...withDiscovery(second.d) });
    expect(A2.svc.directSetting()).toEqual({ enabled: true, available: true }); expect(second.c.running).toBe(1);
  }, 60_000);
  it.each(['linux', 'android'])('%s: no ask at all, listening from the start', async (platform) => {
    const { c, d } = counting();
    W = serviceWorld(['A', 'B'], { direct: true });
    const A = await W.boot('A', { platform, ...withDiscovery(d) }); await pairOf(A);
    expect(A.svc.directSetting()).toEqual({ enabled: true, available: true });
    expect(c.running).toBe(1);
  });
  it('the ask channels exist, are window-only and answer shown:false while the Mesh is not running', async () => {
    for (const n of [IPC.MESH_DIRECT_ASK_SHOWN, IPC.MESH_DIRECT_ASK_SHOWN_SET]) expect(meshChannels.find((x) => x.name === n)?.remoteAllowed, n).toBe(false);
    const get = meshChannels.find((x) => x.name === IPC.MESH_DIRECT_ASK_SHOWN)!; const set = meshChannels.find((x) => x.name === IPC.MESH_DIRECT_ASK_SHOWN_SET)!;
    expect(await (get.handler as (p: unknown, c: unknown) => unknown)({}, {})).toEqual({ shown: false });
    expect(await (set.handler as (p: unknown, c: unknown) => unknown)({ shown: true }, {})).toEqual({ shown: false });
  });
});
