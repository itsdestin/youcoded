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
  it('a shipped build gets no direct option at all (the fence is unchanged)', async () => {
    const d = tmp('profile-'); const fs = await import('fs'); fs.writeFileSync(`${d}/mesh-switch.json`, '{"enabled":true}');
    const seen = watchDirectOption();
    const h = await startMeshIfEnabled({ userData: d, safeStorage: fakeSafeStorage('gnome_libsecret'), packaged: true });
    try { expect(seen.every((x) => x === undefined)).toBe(true); } finally { await h?.stop(); }
  });
});
