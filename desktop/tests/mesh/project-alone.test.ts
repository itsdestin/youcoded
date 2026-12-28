// A project on a device with no other device left says so, on the one that stays and on the one removed. It follows from the device list.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { serviceWorld } from './service-world';
import { tmp } from './helpers';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { vi.restoreAllMocks(); await W?.stopAll(); });
const ID = 'proj-L';
const write = (root: string, f: string, text: string): void => { fs.writeFileSync(path.join(root, f), text); };
const marked = (): string => {
  const d = path.join(tmp('again-'), 'projL'); fs.mkdirSync(path.join(d, '.youcoded', 'mesh-files'), { recursive: true });
  write(d, '.youcoded/mesh-files/owner', `mesh-files\nproject: ${ID}\n`); write(d, 'app.py', 'start\n');
  return d;
};
async function pair() {
  W = serviceWorld(['A', 'B'], { files: true });
  const lists: Record<string, { on: string[]; off: string[]; all: string[] }> = { A: { on: [], off: [], all: [] }, B: { on: [], off: [], all: [] } };
  const extra = (n: string) => ({ oldSyncTwoWay: () => false, syncedProjects: async () => lists[n] });
  const A = await W.boot('A', extra('A')); const B = await W.boot('B', extra('B'));
  await A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
  const ra = marked(); const rb = marked();
  await A.svc.shareFolder(ra);
  await (B.svc.projectOwner as unknown as { joinExisting(id: string, folder: string): Promise<unknown> }).joinExisting(ID, rb); await B.svc.shareFolder(rb);
  write(ra, 'first.txt', 'from A\n');
  await W.until(async () => { await A.svc.sharedProject(ra)?.pump(); await B.svc.sharedProject(rb)?.pump(); return fs.existsSync(path.join(rb, 'first.txt')); }, 'combined', 120_000, 500);
  const reboot = async (n: 'A' | 'B') => { const d = await W.boot(n, extra(n)); await d.svc.reconcileSyncedProjects(); return d; };
  return { A, B, ra, rb, lists, reboot };
}

describe('after a device is removed', () => {
  it('neither side has another device, and each screen is told', async () => {
    const { A, B } = await pair();
    const told = { A: false, B: false };
    for (const [n, d] of [['A', A], ['B', B]] as const) {
      expect(d.svc.deviceOwner.noOtherDevice()).toBe(false);
      d.svc.lookAtProjects();
      d.svc.onFailingSaves = () => { told[n] ||= d.svc.deviceOwner.noOtherDevice(); d.svc.lookAtProjects(); };
    }
    await A.svc.removeDevice(B.svc.status().deviceId);
    const seen = () => ({ A: A.svc.deviceOwner.noOtherDevice(), B: B.svc.deviceOwner.noOtherDevice(), bSet: B.svc.inSet(), bActive: B.svc.roster.activeDevices().length });
    await W.until(() => seen().A && seen().B, 'both are alone', 120_000).catch(() => { throw new Error(JSON.stringify(seen())); });
    // (the harness does not wire the app's device-list listener, which calls this)
    A.svc.lookAtProjects(); B.svc.lookAtProjects();
    expect(told).toEqual({ A: true, B: true });
  }, 240_000);
});
