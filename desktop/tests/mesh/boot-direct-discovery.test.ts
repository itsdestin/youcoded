// Boot level (two-computer run 7): with the direct path switched on in test mode, boot-hook must hand the service a discovery, or no announcement is sent and nothing is ever dialled.
// The in-process direct tests inject their peers, so only a test through boot-hook can notice a missing hand-over.
import os from 'os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startMeshIfEnabled } from '../../src/main/mesh/boot-hook';
import { MeshService } from '../../src/main/mesh/service';
import { UdpDiscovery } from '../../src/main/mesh/direct/discovery';
import { setMeshStartFailed, setSwitchBlocked } from '../../src/main/mesh/active';
import { setOldChatSyncOff } from '../../src/main/conversations/old-sync-flag';
import { setOldSyncPullOff } from '../../src/main/sync-spaces/service';
import { fakeSafeStorage, tmp } from './helpers';

const VARS = ['YOUCODED_MESH', 'YOUCODED_MESH_TEST', 'YOUCODED_MESH_DIRECT', 'YOUCODED_MESH_DIRECT_PEERS', 'YOUCODED_MESH_REPLICATOR', 'YOUCODED_MESH_RELAY_URL'];
const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
beforeEach(() => { const h = tmp('home-'); process.env.HOME = h; process.env.USERPROFILE = h; expect(os.homedir()).toBe(h); });
afterEach(async () => {
  vi.restoreAllMocks(); for (const v of VARS) delete process.env[v]; setMeshStartFailed(false); setSwitchBlocked(null); setOldChatSyncOff(false); await setOldSyncPullOff(false);
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});
/** The `direct` option of every service the boot started (the trial start has none worth reading; the real one is last). */
function watchDirectOption(): Array<{ discovery?: unknown } | undefined> {
  const seen: Array<{ discovery?: unknown } | undefined> = [];
  const orig = MeshService.prototype.start;
  vi.spyOn(MeshService.prototype, 'start').mockImplementation(function (this: MeshService) { seen.push((this as unknown as { o: { direct?: { discovery?: unknown } } }).o.direct); return orig.call(this); });
  return seen;
}
describe('boot-hook hands the direct path a way to find the other device', () => {
  it('direct on in test mode: the real service gets a multicast discovery', async () => {
    process.env.YOUCODED_MESH = '1'; process.env.YOUCODED_MESH_TEST = '1'; process.env.YOUCODED_MESH_DIRECT = '1';
    const seen = watchDirectOption();
    const h = await startMeshIfEnabled({ userData: tmp('profile-'), safeStorage: fakeSafeStorage('gnome_libsecret'), packaged: false });
    try { expect(seen[seen.length - 1]?.discovery).toBeInstanceOf(UdpDiscovery); } finally { await h?.stop(); }
  });
  it('a rig can add a fixed peer list from the environment (test mode): the discovery then also dials those addresses', async () => {
    process.env.YOUCODED_MESH = '1'; process.env.YOUCODED_MESH_TEST = '1'; process.env.YOUCODED_MESH_DIRECT = '1'; process.env.YOUCODED_MESH_DIRECT_PEERS = '192.168.4.20:41000';
    const seen = watchDirectOption();
    const h = await startMeshIfEnabled({ userData: tmp('profile-'), safeStorage: fakeSafeStorage('gnome_libsecret'), packaged: false });
    try {
      const d = seen[seen.length - 1]?.discovery as { start: (o: unknown) => void; stop: () => void };
      expect(d).not.toBeInstanceOf(UdpDiscovery);   // the combined one
      const found: string[] = []; const udpStart = vi.spyOn(UdpDiscovery.prototype, 'start').mockImplementation(() => undefined);
      d.start({ port: () => 1, secrets: () => [], now: Date.now, found: (host: string, port: number) => found.push(`${host}:${port}`) }); d.stop();
      expect(found).toContain('192.168.4.20:41000'); expect(udpStart).toHaveBeenCalled();
    } finally { await h?.stop(); }
  });
  it('without the variable the discovery is the plain multicast one, and a shipped build ignores the variable', async () => {
    process.env.YOUCODED_MESH = '1'; process.env.YOUCODED_MESH_TEST = '1'; process.env.YOUCODED_MESH_DIRECT = '1';
    const seen = watchDirectOption();
    const h = await startMeshIfEnabled({ userData: tmp('profile-'), safeStorage: fakeSafeStorage('gnome_libsecret'), packaged: false });
    try { expect(seen[seen.length - 1]?.discovery).toBeInstanceOf(UdpDiscovery); } finally { await h?.stop(); }
  });
  it('a shipped build gets the direct path too, with nothing read from the environment', async () => {
    process.env.YOUCODED_MESH_DIRECT_PEERS = '192.168.1.9:4000';
    const d = tmp('profile-'); const fs = await import('fs'); fs.writeFileSync(`${d}/mesh-switch.json`, '{"enabled":true}');
    const seen = watchDirectOption();
    const h = await startMeshIfEnabled({ userData: d, safeStorage: fakeSafeStorage('gnome_libsecret'), packaged: true });
    try { const last = seen[seen.length - 1] as { env?: unknown; discovery?: unknown } | undefined; expect(last?.env).toEqual({}); expect(last?.discovery).toBeInstanceOf(UdpDiscovery); } finally { await h?.stop(); delete process.env.YOUCODED_MESH_DIRECT_PEERS; }
  });
});

describe('a device that cannot use multicast (iPhone)', () => {
  it('gets no announcer, and still listens: told and remembered addresses are the way there', async () => {
    process.env.YOUCODED_MESH = '1'; process.env.YOUCODED_MESH_TEST = '1'; process.env.YOUCODED_MESH_DIRECT = '1';
    const udpStart = vi.spyOn(UdpDiscovery.prototype, 'start');
    const seen = watchDirectOption();
    const h = await startMeshIfEnabled({ userData: tmp('profile-'), safeStorage: fakeSafeStorage('gnome_libsecret'), packaged: false, canMulticast: false });
    try {
      const d = seen[seen.length - 1]?.discovery as { start: (o: unknown) => void; stop: () => void };
      expect(d).toBeDefined(); expect(d).not.toBeInstanceOf(UdpDiscovery);
      d.start({ port: () => 1, secrets: () => [Buffer.alloc(32, 1)], now: Date.now, found: () => undefined }); d.stop();
      expect(udpStart).not.toHaveBeenCalled();
    } finally { await h?.stop(); }
  });
});
