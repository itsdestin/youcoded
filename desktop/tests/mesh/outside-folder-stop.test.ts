// A folder outside YouCoded Projects that is kept in step between devices: "Remove" and "Stop syncing" both end it, end to end with two real devices.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { startRecordsBridge, type RecordsMesh } from '../../src/main/mesh-records-bridge';
import { createConversationStore } from '../../src/main/conversations/conversation-store';
import { createNamingStore } from '../../src/main/conversations/naming-store';
import { createTagRegistry } from '../../src/main/conversations/tag-registry';
import { serviceWorld, type SDev } from './service-world';
import { tmp } from './helpers';

let W: ReturnType<typeof serviceWorld>;
const bridges: Array<() => void> = [];
afterEach(async () => { for (const stop of bridges.splice(0)) stop(); await W?.stopAll(); vi.restoreAllMocks(); });

const ID = 'proj-outside';
const marked = (): string => {
  const d = path.join(tmp('outside-'), 'notes'); fs.mkdirSync(path.join(d, '.youcoded', 'mesh-files'), { recursive: true });
  fs.writeFileSync(path.join(d, '.youcoded/mesh-files/owner'), `mesh-files\nproject: ${ID}\n`); fs.writeFileSync(path.join(d, 'app.py'), 'start\n');
  return d;
};

async function pair() {
  W = serviceWorld(['A', 'B'], { files: true });
  const folder: Record<string, string> = { A: marked(), B: marked() };
  // nothing lists an outside folder: the reconcile is given no projects at all
  const extra = { oldSyncTwoWay: () => false, syncedProjects: async () => ({ on: [], off: [], all: [] }) };
  const A = await W.boot('A', extra); const B = await W.boot('B', extra);
  await A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
  for (const [n, d] of [['A', A], ['B', B]] as Array<[string, SDev]>) {
    const root = tmp(`p${n}-`); createTagRegistry(path.join(root, 'Tags'));
    const b = startRecordsBridge(d.svc as unknown as RecordsMesh, {
      refreshed: (what) => { if (what === 'projects') void d.svc.reconcileSyncedProjects(); },
      personalRoot: () => root, store: () => createConversationStore(path.join(root, 'Conversations')), naming: createNamingStore(path.join(root, 'Names')), shown: () => undefined,
      localChanges: () => () => undefined,
    } as Parameters<typeof startRecordsBridge>[1]);
    bridges.push(b.stop); await b.ready;
  }
  await A.svc.shareFolder(folder.A);
  await (B.svc as unknown as { joinExisting(id: string, folder: string): Promise<unknown> }).joinExisting(ID, folder.B); await B.svc.shareFolder(folder.B);
  const together = async (cond: () => boolean): Promise<void> => {
    await W.until(async () => { await A.svc.sharedProject(folder.A)?.pump(); await B.svc.sharedProject(folder.B)?.pump(); return cond(); }, 'the two copies combine', 120_000, 500);
  };
  fs.writeFileSync(path.join(folder.A, 'first.txt'), 'from A\n'); await together(() => fs.existsSync(path.join(folder.B, 'first.txt')));
  return { A, B, folder };
}

describe('a synced folder outside YouCoded Projects', () => {
  it('taking it off the saved list alone leaves it syncing; "Remove" stops it on this device for good', async () => {
    const t = await pair();
    await t.A.svc.reconcileSyncedProjects();
    expect(t.A.svc.projectShared(t.folder.A)).toBe(true);
    expect(await t.A.svc.stopFolder(t.folder.A, false)).toBe(true);
    await t.A.svc.reconcileSyncedProjects();
    expect(t.A.svc.projectShared(t.folder.A)).toBe(false);
    expect(t.B.svc.projectShared(t.folder.B)).toBe(true);
    expect(fs.existsSync(path.join(t.folder.A, 'app.py'))).toBe(true);
  }, 400_000);

  it('"Stop syncing" stops it on every device, keeps both folders, and a later re-share is undone', async () => {
    const t = await pair();
    expect(await t.A.svc.stopFolder(t.folder.A, true)).toBe(true);
    await W.until(() => !t.B.svc.projectShared(t.folder.B), 'B stops too', 120_000, 500);
    expect(t.A.svc.projectShared(t.folder.A)).toBe(false);
    expect(fs.existsSync(path.join(t.folder.B, 'first.txt'))).toBe(true);
    await t.B.svc.shareFolder(t.folder.B);
    W.clock.jump(5_000);
    await t.B.svc.reconcileSyncedProjects();
    expect(t.B.svc.projectShared(t.folder.B)).toBe(false);
  }, 400_000);
});
