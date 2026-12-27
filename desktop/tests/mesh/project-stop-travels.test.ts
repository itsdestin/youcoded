// "Stop syncing" pressed on one device stops the others, one that was off at the time included: the real registry record, the real records bridge and the real reconcile, end to end.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { startRecordsBridge, type RecordsMesh } from '../../src/main/mesh-records-bridge';
import { createTagRegistry } from '../../src/main/conversations/tag-registry';
import { createConversationStore } from '../../src/main/conversations/conversation-store';
import { createNamingStore } from '../../src/main/conversations/naming-store';
import { onLocalRecordChange } from '../../src/main/conversations/record-changes';
import { ensureProjectEntry, readProjectRegistry, setProjectStopped } from '../../src/main/sync-spaces/project-registry';
import { serviceWorld, type SDev } from './service-world';
import { tmp } from './helpers';

let W: ReturnType<typeof serviceWorld>;
// two devices share one process: an edit is announced only to the bridge of the device making it, and a device that is off hears nothing
const bridges: Record<string, () => void> = {};
let pressing = '';
afterEach(async () => { for (const n of Object.keys(bridges)) { bridges[n](); delete bridges[n]; } await W?.stopAll(); vi.restoreAllMocks(); });

const ID = 'proj-L';
const marked = (): string => {
  const d = path.join(tmp('travels-'), 'projL'); fs.mkdirSync(path.join(d, '.youcoded', 'mesh-files'), { recursive: true });
  fs.writeFileSync(path.join(d, '.youcoded/mesh-files/owner'), `mesh-files\nproject: ${ID}\n`); fs.writeFileSync(path.join(d, 'app.py'), 'start\n');
  return d;
};

async function pair() {
  W = serviceWorld(['A', 'B'], { files: true });
  const folder: Record<string, string> = { A: marked(), B: marked() };
  const personal: Record<string, string> = { A: tmp('pa-'), B: tmp('pb-') };
  // the same answer sync-spaces/service.ts syncedProjectFolders gives, over this device's own records (that one is one per process)
  const extra = (n: string) => ({
    oldSyncTwoWay: () => false,
    syncedProjects: async () => {
      const off = (await readProjectRegistry(personal[n])).some((p) => p.name === 'projL' && p.state === 'stopped');
      return { on: [], off: off ? [folder[n]] : [], all: [folder[n]] };
    },
  });
  const bridge = async (n: string, d: SDev): Promise<void> => {
    const b = startRecordsBridge(d.svc as unknown as RecordsMesh, {
      // the app: a project record that arrived pokes device sync (notifyProjectsChanged -> reconcile)
      refreshed: (what) => { if (what === 'projects') void d.svc.reconcileSyncedProjects(); },
      personalRoot: () => personal[n], store: () => createConversationStore(path.join(personal[n], 'Conversations')), naming: createNamingStore(path.join(personal[n], 'Names')), shown: () => undefined,
      localChanges: (fn) => onLocalRecordChange((c) => { if (pressing === n) fn(c); }),
    } as Parameters<typeof startRecordsBridge>[1]);
    bridges[n] = b.stop; await b.ready;
  };
  const boot = async (n: string): Promise<SDev> => { const d = await W.boot(n, extra(n)); await bridge(n, d); return d; };
  const A = await W.boot('A', extra('A')); const B = await W.boot('B', extra('B'));
  await A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
  for (const n of ['A', 'B']) { ensureProjectEntry(personal[n], { name: 'projL', repoName: 'r-projl' }); createTagRegistry(path.join(personal[n], 'Tags')); }
  await bridge('A', A); await bridge('B', B);
  await A.svc.shareFolder(folder.A);
  await (B.svc.projectOwner as unknown as { joinExisting(id: string, folder: string): Promise<unknown> }).joinExisting(ID, folder.B); await B.svc.shareFolder(folder.B);
  const together = async (x: SDev, y: SDev, cond: () => boolean): Promise<void> => {
    await W.until(async () => { await x.svc.sharedProject(folder.A)?.pump(); await y.svc.sharedProject(folder.B)?.pump(); return cond(); }, 'the two copies combine', 120_000, 500);
  };
  fs.writeFileSync(path.join(folder.A, 'first.txt'), 'from A\n'); await together(A, B, () => fs.existsSync(path.join(folder.B, 'first.txt')));
  return { A, B, boot, folder, personal };
}

describe('"Stop syncing" on one device', () => {
  it('stops another device that was off then, keeps both folders, and a later re-share is undone', async () => {
    const t = await pair();
    await W.stop('B'); bridges.B(); delete bridges.B;
    pressing = 'A'; await setProjectStopped(t.personal.A, 'projL', 'r-projl'); pressing = '';   // the button
    await t.A.svc.reconcileSyncedProjects();
    expect(t.A.svc.projectShared(t.folder.A)).toBe(false);
    fs.writeFileSync(path.join(t.folder.A, 'after.txt'), 'written after the stop\n');
    const B = await t.boot('B');
    await W.until(async () => (await readProjectRegistry(t.personal.B)).some((p) => p.name === 'projL' && p.state === 'stopped') && !B.svc.projectShared(t.folder.B), 'B stops too', 120_000, 500);
    expect(fs.existsSync(path.join(t.folder.B, 'first.txt'))).toBe(true);
    expect(fs.existsSync(path.join(t.folder.B, 'after.txt'))).toBe(false);
    // what "Is this the same project?" ends in: shared again. The stopped record still stands, so the next look takes it off again.
    await B.svc.shareFolder(t.folder.B);
    W.clock.jump(5_000);
    await B.svc.reconcileSyncedProjects();
    expect(B.svc.projectShared(t.folder.B)).toBe(false);
  }, 400_000);
});
