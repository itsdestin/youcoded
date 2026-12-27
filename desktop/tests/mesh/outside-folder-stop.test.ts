// A folder outside YouCoded Projects that is kept in step between devices: "Remove" and "Stop syncing" both end it, end to end with two real devices.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { meshStoppedPaths, setMeshStopped } from '../../src/main/mesh/files/mesh-roots';
import { addFolder, listPickerFolders, listSharedFolder, removeFolder, removeListedFolder } from '../../src/main/folders-service';
import { setDeviceSyncProjects, startSyncSpaces, stopSyncSpaces, syncSpacesImportProject } from '../../src/main/sync-spaces/service';
import os from 'node:os';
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
  // each device keeps a real project list, in its own temporary file
  const list: Record<string, string> = { A: path.join(tmp('lists-'), 'a.json'), B: path.join(tmp('lists-'), 'b.json') };
  // `inProjects`: what a device's own YouCoded Projects folder holds
  const inProjects: Record<string, string[]> = { A: [], B: [] };
  const extra = (n: string) => ({ oldSyncTwoWay: () => false, syncedProjects: async () => ({ on: inProjects[n], off: [], all: inProjects[n] }), listProject: (f: string) => listSharedFolder(f, list[n]) });
  const listed = (n: string): number => listPickerFolders(list[n]).filter((e) => fs.realpathSync(e.path) === fs.realpathSync(folder[n])).length;
  const A = await W.boot('A', extra('A')); const B = await W.boot('B', extra('B'));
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
  await (B.svc.projectOwner as unknown as { joinExisting(id: string, folder: string): Promise<unknown> }).joinExisting(ID, folder.B); await B.svc.shareFolder(folder.B);
  const together = async (cond: () => boolean): Promise<void> => {
    await W.until(async () => { await A.svc.sharedProject(folder.A)?.pump(); await B.svc.sharedProject(folder.B)?.pump(); return cond(); }, 'the two copies combine', 120_000, 500);
  };
  fs.writeFileSync(path.join(folder.A, 'first.txt'), 'from A\n'); await together(() => fs.existsSync(path.join(folder.B, 'first.txt')));
  const svcJoin = (d: SDev, f: string): Promise<unknown> => (d.svc.projectOwner as unknown as { joinExisting(id: string, folder: string): Promise<unknown> }).joinExisting(ID, f);
  return { A, B, folder, svcJoin, list, listed, inProjects, restartA: async () => W.boot('A', extra('A')) };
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

  it('after "Remove" nothing brings it back by itself: it counts as not on this device until a person enables sync, which lists it', async () => {
    const t = await pair();
    expect(await t.A.svc.projectIsHereFor(t.folder.A)).toBe(true);
    await t.A.svc.stopFolder(t.folder.A, false); removeFolder(t.folder.A, t.list.A);   // "Remove"
    // added again it is a plain folder: not "Sync stopped", and Turn on sync may take it
    expect(meshStoppedPaths()).not.toContain(fs.realpathSync(t.folder.A));
    expect(await t.A.svc.removedProjectAt(t.folder.A)).toBe(true);
    // so a chat moved back asks "Enable sync for this project?"
    expect(await t.A.svc.projectIsHereFor(t.folder.A)).toBe(false);
    W.clock.jump(5_000);
    await expect(t.A.svc.shareFolder(t.folder.A)).rejects.toThrow('project-stopped-here');
    await t.A.svc.reconcileSyncedProjects();
    expect([t.A.svc.projectShared(t.folder.A), t.listed('A')]).toEqual([false, 0]);
    await t.svcJoin(t.A, t.folder.A);   // what pressing it ends in
    expect([t.A.svc.projectShared(t.folder.A), t.listed('A')]).toEqual([true, 1]);
    expect(await t.A.svc.projectIsHereFor(t.folder.A)).toBe(true);
    await t.A.svc.reconcileSyncedProjects();
    expect(t.A.svc.projectShared(t.folder.A)).toBe(true);
  }, 400_000);

  it('stopped, then moved by hand into YouCoded Projects: it stays stopped and its history is set aside once', async () => {
    const t = await pair();
    await t.A.svc.stopFolder(t.folder.A, true);
    const moved = path.join(tmp('projects-'), 'notes'); fs.renameSync(t.folder.A, moved); t.inProjects.A = [moved];
    const aside = () => fs.readdirSync(path.join(moved, '.youcoded')).filter((n) => n.startsWith('sync-stopped-')).length;
    for (let i = 0; i < 3; i++) { W.clock.jump(5_000); await t.A.svc.reconcileSyncedProjects(); }
    expect([t.A.svc.projectShared(moved), aside()]).toEqual([false, 1]);
    expect(meshStoppedPaths()).toContain(fs.realpathSync(moved));
  }, 400_000);

  it('after "Remove", Add a project can bring the folder into YouCoded Projects and switch sync on', async () => {
    const t = await pair();
    await t.A.svc.stopFolder(t.folder.A, false);
    const h = tmp('home-'); vi.spyOn(os, 'homedir').mockReturnValue(h);
    await startSyncSpaces(async () => [], () => undefined);
    setDeviceSyncProjects({ turnOn: (f) => t.A.svc.shareFolder(f, { chosen: true }), reconcile: async () => {}, removed: (f) => t.A.svc.removedProjectAt(f) });
    try {
      expect(await syncSpacesImportProject(t.folder.A, 'notes', [])).toMatchObject({ ok: true });
      const moved = path.join(h, 'YouCoded', 'Projects', 'notes');
      W.clock.jump(5_000);
      await t.A.svc.shareFolder(moved, { chosen: true });   // the switch
      expect(t.A.svc.projectShared(moved)).toBe(true);
    } finally { setDeviceSyncProjects(null); await stopSyncSpaces(); }
  }, 400_000);

  it('a stop note that cannot be opened stops only its own project', async () => {
    const t = await pair();
    const other = marked(); fs.writeFileSync(path.join(other, '.youcoded/mesh-files/owner'), 'mesh-files\nproject: proj-other\n');
    await t.A.svc.unshareFolder(t.folder.A);
    fs.mkdirSync(path.join(t.A.dir, 'mesh', 'files', 'stopped', ID), { recursive: true });   // (a folder where the note should be: it cannot be opened)
    t.inProjects.A = [t.folder.A, other];
    await t.A.svc.reconcileSyncedProjects();
    expect([t.A.svc.projectShared(t.folder.A), t.A.svc.projectShared(other)]).toEqual([false, true]);
  }, 400_000);

  it('removing a shortcut to a synced folder only drops the shortcut', async () => {
    const file = path.join(tmp('lists-'), 'd.json'); const real = marked(); const link = path.join(tmp('link-'), 'notes');
    fs.symlinkSync(real, link); addFolder(link, 'mine', file);
    const stopped: string[] = [];
    expect(await removeListedFolder(link, { stop: async (f) => { stopped.push(f); }, shared: () => true }, file)).toBe(true);
    expect(stopped).toEqual([]);
    // it still syncs, so it stays on the list under its own name
    expect(listPickerFolders(file).map((e) => e.path)).toContain(fs.realpathSync(real));
    expect(await removeListedFolder(fs.realpathSync(real), { stop: async (f) => { stopped.push(f); }, shared: () => true }, file)).toBe(true);
    expect(stopped).toEqual([fs.realpathSync(real)]);
  });

  it('a folder already listed under another spelling is not listed twice', async () => {
    const file = path.join(tmp('lists-'), 'c.json'); const real = marked(); const link = path.join(tmp('link-'), 'notes');
    fs.symlinkSync(real, link); addFolder(link, 'mine', file);
    expect(await listSharedFolder(real, file)).toBeNull();
    expect(listPickerFolders(file).filter((e) => fs.realpathSync(e.path) === fs.realpathSync(real))).toHaveLength(1);
  });

  it('"Stop syncing" stops it on every device, keeps both folders, and a later re-share is undone', async () => {
    const t = await pair();
    expect(await t.A.svc.stopFolder(t.folder.A, true)).toBe(true);
    await W.until(() => !t.B.svc.projectShared(t.folder.B), 'B stops too', 120_000, 500);
    expect(t.A.svc.projectShared(t.folder.A)).toBe(false);
    // both go on showing it, as stopped; also after a restart
    await W.until(() => meshStoppedPaths().filter((f) => [t.folder.A, t.folder.B].map((x) => fs.realpathSync(x)).includes(f)).length === 2, 'both say stopped', 60_000, 500);
    expect([t.listed('A'), t.listed('B')]).toEqual([1, 1]);
    expect(await t.B.svc.projectIsHereFor(t.folder.B)).toBe(true);
    setMeshStopped(fs.realpathSync(t.folder.A), false);
    await W.stop('A'); const A2 = await t.restartA();
    await A2.svc.reconcileSyncedProjects();
    expect(meshStoppedPaths()).toContain(fs.realpathSync(t.folder.A));
    expect(fs.existsSync(path.join(t.folder.B, 'first.txt'))).toBe(true);
    await t.B.svc.shareFolder(t.folder.B, { chosen: true });
    W.clock.jump(5_000);
    await t.B.svc.reconcileSyncedProjects();
    expect(t.B.svc.projectShared(t.folder.B)).toBe(false);
  }, 400_000);
});
