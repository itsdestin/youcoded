// Only the person's own "Stop syncing" takes a project off this device's list. The real two-computer run (2026-12-23) lost one at an ordinary restart:
// the screens' list was read while the Mesh was still starting that project, and a project in that moment was counted as stopped.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { setMeshRoot } from '../../src/main/mesh/files/mesh-roots';
import { startSyncSpaces, stopSyncSpaces, syncedProjectFolders } from '../../src/main/sync-spaces/service';
import { setProjectStopped } from '../../src/main/sync-spaces/project-registry';
import { serviceWorld } from './service-world';
import { tmp } from './helpers';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); vi.restoreAllMocks(); });

describe('what the screens report as stopped', () => {
  it('a project the Mesh starts while the records are being read is not stopped; one with a "stopped" record is, held or not', async () => {
    const home = tmp('home-'); vi.spyOn(os, 'homedir').mockReturnValue(home);
    const folder = path.join(home, 'YouCoded', 'Projects', 'projL');
    fs.mkdirSync(folder, { recursive: true });
    await startSyncSpaces(async () => [], () => undefined);
    try {
      const reading = syncedProjectFolders();
      setMeshRoot(folder, true);   // the start-up shares it in exactly this gap
      expect((await reading).off).toEqual([]);
      await setProjectStopped(path.join(home, 'YouCoded', 'Personal'), 'projL', 'youcoded-project-projl');
      expect(await syncedProjectFolders()).toMatchObject({ off: [folder], unsure: false });
      const record = path.join(home, 'YouCoded', 'Personal', 'ProjectSync', 'projL.json');
      fs.writeFileSync(record, '{"half');
      expect(await syncedProjectFolders()).toMatchObject({ off: [folder], unsure: false, damaged: [] });   // put back from the second copy
      fs.writeFileSync(record, '{"half'); fs.rmSync(`${record}.good`);
      // no copy left: set aside and written fresh, so nothing is marked
      for (let i = 0; i < 2; i++) expect(await syncedProjectFolders()).toMatchObject({ off: [], unsure: false, damaged: [] });
    } finally { setMeshRoot(folder, false); await stopSyncSpaces(); }
  });
});

const read = (root: string, f: string): string => fs.readFileSync(path.join(root, f), 'utf8');
const write = (root: string, f: string, text: string): void => { fs.writeFileSync(path.join(root, f), text); };
const ID = 'proj-L';
/** A folder already marked as the project ID, so both devices share it as one project. */
const marked = (text: string): string => {
  const d = path.join(tmp('listed-'), 'projL'); fs.mkdirSync(path.join(d, '.youcoded', 'mesh-files'), { recursive: true });
  write(d, '.youcoded/mesh-files/owner', `mesh-files\nproject: ${ID}\n`); write(d, 'app.py', text);
  return d;
};
type Lists = { on: string[]; off: string[]; all: string[]; unsure?: boolean; damaged?: string[] };
async function pair() {
  W = serviceWorld(['A', 'B'], { files: true });
  const lists: Record<string, Lists> = { A: { on: [], off: [], all: [] }, B: { on: [], off: [], all: [] } };
  const extra = (n: string) => ({ oldSyncTwoWay: () => false, syncedProjects: async () => lists[n] });
  const A = await W.boot('A', extra('A')); const B = await W.boot('B', extra('B'));
  await A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
  const ra = marked('start\n'); const rb = marked('start\n'); lists.A.all = [ra]; lists.B.all = [rb];
  await A.svc.shareFolder(ra);
  // B joins A's project (two marked folders have no history in common, which only this join combines), then lists it
  await (B.svc.projectOwner as unknown as { joinExisting(id: string, folder: string): Promise<unknown> }).joinExisting(ID, rb); await B.svc.shareFolder(rb);
  const list = path.join(B.dir, 'mesh', 'files', 'project-ids.json');
  const combine = async (a: typeof A, b: typeof A, cond: () => boolean): Promise<void> => {
    await W.until(async () => { await a.svc.sharedProject(ra)?.pump(); await b.svc.sharedProject(rb)?.pump(); return cond(); }, 'the two copies combine', 120_000, 500);
  };
  write(ra, 'first.txt', 'from A\n'); await combine(A, B, () => fs.existsSync(path.join(rb, 'first.txt')));
  const restartB = async () => { const d = await W.boot('B', extra('B')); await d.svc.reconcileSyncedProjects(); return d; };
  return { A, B, ra, rb, list, lists, combine, restartB };
}
const listed = (list: string): Record<string, string> => JSON.parse(fs.readFileSync(list, 'utf8')).projects;

describe('a project folder renamed by hand', () => {
  // WHY: on the real PC the project page used the new name while sync went on saying the folder was missing
  it('is followed when the list only names it after the start, and never by name', async () => {
    const { B, rb, lists } = await pair();
    await W.stop('B'); const moved = `${rb} renamed`; fs.renameSync(rb, moved);
    lists.B = { on: [], off: [], all: [] }; const names: string[] = [];
    const again = await W.boot('B', { oldSyncTwoWay: () => false, syncedProjects: async () => lists.B, listedFolders: () => names });
    const look = () => (again.svc.projectOwner as unknown as { recheckAbsent(): Promise<void> }).recheckAbsent();
    const missing = async () => (await again.svc.projectAttention()).flatMap((p) => p.attention.map((a) => a.reason)).filter((r) => r === 'project-root-gone:missing').length;
    await W.until(async () => (await missing()) === 1, 'it is told as missing', 60_000);
    const other = marked('mine\n'); fs.writeFileSync(path.join(other, '.youcoded/mesh-files/owner'), 'mesh-files\nproject: another\n');
    names.push(other); await look();
    expect([again.svc.projectShared(other), await missing()]).toEqual([false, 1]);
    // two folders with the same mark (someone copied it): no guessing, it stays missing
    const copy = `${rb} copy`; fs.cpSync(moved, copy, { recursive: true }); names.push(moved, copy); await look();
    expect([again.svc.projectShared(moved), again.svc.projectShared(copy), await missing()]).toEqual([false, false, 1]);
    names.pop(); await look();
    expect([again.svc.projectShared(moved), await missing()]).toEqual([true, 0]);
    expect(await again.svc.localProjectFolder(rb)).toBe(moved);
  }, 400_000);
});

describe('a project whose own record cannot be read', () => {
  it('goes on syncing and says so until the record reads again', async () => {
    const { B, rb, lists } = await pair();
    const reasons = async () => (await B.svc.projectAttention()).flatMap((p) => p.attention.map((a) => a.reason));
    lists.B = { on: [rb], off: [], all: [rb], unsure: true, damaged: [rb] };
    await B.svc.reconcileSyncedProjects();
    expect([B.svc.projectShared(rb), (await reasons()).includes('record-damaged')]).toEqual([true, true]);
    lists.B = { on: [rb], off: [], all: [rb] };
    await B.svc.reconcileSyncedProjects();
    expect(await reasons()).not.toContain('record-damaged');
  }, 400_000);
});

describe('one record that can never be read again', () => {
  it('does not keep an unrelated new project from syncing', async () => {
    const home = tmp('home-'); vi.spyOn(os, 'homedir').mockReturnValue(home);
    const projects = path.join(home, 'YouCoded', 'Projects'); const fresh = path.join(projects, 'fresh');
    fs.mkdirSync(fresh, { recursive: true });
    await startSyncSpaces(async () => [], () => undefined);
    try {
      // a record with no second copy, of a project whose folder is long gone: nothing names it on any screen
      const records = path.join(home, 'YouCoded', 'Personal', 'ProjectSync');
      fs.mkdirSync(records, { recursive: true }); fs.writeFileSync(path.join(records, 'gone.json'), '{"half');
      W = serviceWorld(['A'], { files: true });
      // (`on` needs GitHub sync set up: every folder here is one that was on)
      const A = await W.boot('A', { oldSyncTwoWay: () => false, syncedProjects: async () => { const r = await syncedProjectFolders(); return { ...r, on: r.all.filter((f) => !r.off.includes(f)) }; } });
      await A.svc.createSet();
      await A.svc.reconcileSyncedProjects();
      expect(A.svc.projectShared(fresh)).toBe(true);
    } finally { setMeshRoot(fresh, false); await stopSyncSpaces(); }
  }, 120_000);
});

describe('a device whose list lost a project', () => {
  it('takes it up again by itself; what both sides changed meanwhile is all kept', async () => {
    const { A, ra, rb, list, combine, restartB } = await pair();
    await W.stop('B');
    fs.writeFileSync(list, '{"version":1,"projects":{},"aliases":{}}');   // as found on the laptop
    write(ra, 'app.py', 'changed on A\n'); write(rb, 'app.py', 'changed on B\n'); write(rb, 'only-b.txt', 'b\n');
    const B = await restartB();
    expect(listed(list)).toEqual({ [ID]: fs.realpathSync(rb) });
    const texts = (r: string): string[] => fs.readdirSync(r).filter((f) => f.startsWith('app')).map((f) => read(r, f)).sort();
    await combine(A, B, () => texts(ra).length === 2 && texts(rb).length === 2 && fs.existsSync(path.join(ra, 'only-b.txt')));
    expect(texts(ra)).toEqual(['changed on A\n', 'changed on B\n']); expect(texts(rb)).toEqual(texts(ra));
  }, 400_000);

  it('"Stop syncing" takes it off, also while the Mesh holds it, and it stays off', async () => {
    const { rb, list, lists, B, restartB } = await pair();
    lists.B.off = [rb];
    await B.svc.reconcileSyncedProjects();
    expect(listed(list)).toEqual({}); expect(B.svc.projectShared(rb)).toBe(false);
    await W.stop('B');
    const again = await restartB();
    expect(listed(list)).toEqual({}); expect(again.svc.projectShared(rb)).toBe(false);
  }, 400_000);

  it('a list that cannot be read is left as it is, and the project carries the "Sync problem" mark', async () => {
    const { rb, list } = await pair();
    await W.stop('B');
    fs.writeFileSync(list, '{"version":1,"proje');
    const B = await W.boot('B', { oldSyncTwoWay: () => false, syncedProjects: async () => ({ on: [], off: [], all: [rb] }) });
    await B.svc.reconcileSyncedProjects().catch(() => undefined);
    expect(fs.readFileSync(list, 'utf8')).toBe('{"version":1,"proje');
    const rows = await B.svc.projectAttention();
    expect(rows.map((r) => [r.folder, r.attention.map((a) => a.reason)])).toEqual([[fs.realpathSync(rb), ['not-started']]]);
  }, 400_000);

  it('stopped, then the folder renamed, then a restart: it stays off', async () => {
    const { B, rb, list, lists, restartB } = await pair();
    lists.B.off = [rb]; await B.svc.reconcileSyncedProjects();
    await W.stop('B'); fs.renameSync(rb, `${rb}-renamed`); lists.B = { on: [], off: [], all: [`${rb}-renamed`] };
    const again = await restartB();
    expect(listed(list)).toEqual({}); expect(again.svc.projectShared(`${rb}-renamed`)).toBe(false);
  }, 400_000);

  // WHY renamed: a stop is matched by folder NAME and its record is never cleared, so sharing the same-named folder again is switched off at the next look (project-stop-travels.test.ts).
  // A renamed folder is the one way a project really is switched on again today.
  it('switched on again after a stop, under another folder name, nothing either side removed meanwhile is removed from the other', async () => {
    const { A, B, ra: was, rb: wasB, lists } = await pair();
    const ra = `${was}-again`; const rb = `${wasB}-again`;
    const combine = async (cond: () => boolean): Promise<void> => {
      await W.until(async () => { await A.svc.sharedProject(ra)?.pump(); await B.svc.sharedProject(rb)?.pump(); return cond(); }, 'the two copies combine', 120_000, 500);
    };
    // what syncedProjectFolders answers: the folders whose name carries a stop. Nothing below ever takes a stop back.
    const stopped = new Set<string>();
    const look = async (): Promise<void> => {
      for (const [n, f] of [['A', [was, ra]], ['B', [wasB, rb]]] as const) { const here = f.filter((x) => fs.existsSync(x)); lists[n].all = here; lists[n].off = here.filter((x) => stopped.has(path.basename(x))); }
      await A.svc.reconcileSyncedProjects(); await B.svc.reconcileSyncedProjects();
    };
    write(was, 'second.txt', 'from A too\n');
    await W.until(async () => { await A.svc.sharedProject(was)?.pump(); await B.svc.sharedProject(wasB)?.pump(); return fs.existsSync(path.join(wasB, 'second.txt')); }, 'the two copies combine', 120_000, 500);
    stopped.add('projL'); await look();
    fs.renameSync(was, ra); fs.renameSync(wasB, rb);
    fs.rmSync(path.join(ra, 'first.txt')); fs.rmSync(path.join(rb, 'second.txt')); write(rb, 'only-b.txt', 'b\n');
    await B.svc.shareFolder(rb); await A.svc.shareFolder(ra);
    W.clock.jump(5_000); await look();
    expect([A.svc.projectShared(ra), B.svc.projectShared(rb)]).toEqual([true, true]);
    const all = ['app.py', 'first.txt', 'only-b.txt', 'second.txt'];
    const names = (r: string): string[] => fs.readdirSync(r).filter((f) => !f.startsWith('.')).sort();
    const asked = async () => (await Promise.all([A, B].map(async (d) => (await d.svc.projectAttention()).some((r) => r.attention.some((x) => x.reason === 'diverged')))));
    let who: boolean[] = [];
    await W.until(async () => { await A.svc.sharedProject(ra)?.pump(); await B.svc.sharedProject(rb)?.pump(); who = await asked(); return who.some(Boolean); }, 'a device asks whether these are the same project', 120_000, 500);
    // nothing has been removed or added by switching on
    expect([names(ra), names(rb)]).toEqual([['app.py', 'second.txt'], ['app.py', 'first.txt', 'only-b.txt']]);
    await (who[0] ? A : B).svc.resetupProject(ID);
    await combine(() => JSON.stringify(names(ra)) === JSON.stringify(all) && JSON.stringify(names(rb)) === JSON.stringify(all));
  }, 400_000);

  it('a stop record that cannot be read: nothing comes back by itself at that start', async () => {
    const { rb, list, lists, restartB } = await pair();
    await W.stop('B'); fs.writeFileSync(list, '{"version":1,"projects":{},"aliases":{}}');
    lists.B = { on: [], off: [], all: [rb], unsure: true };
    await restartB();
    expect(listed(list)).toEqual({});
  }, 400_000);

  it('a hand copy of the folder puts no "Sync problem" on the healthy original', async () => {
    const { B, rb, lists } = await pair();
    const copy = `${rb}-copy`; fs.cpSync(rb, copy, { recursive: true });
    lists.B = { on: [copy], off: [], all: [rb, copy] };
    await B.svc.reconcileSyncedProjects();
    expect((await B.svc.projectAttention()).flatMap((r) => r.attention.map((a) => a.reason))).not.toContain('not-started');
    expect(B.svc.projectShared(copy)).toBe(false);
  }, 400_000);

  it('a folder that is away for a moment stays listed', async () => {
    const { rb, list, restartB } = await pair();
    await W.stop('B'); fs.renameSync(rb, `${rb}-away`);
    await restartB();
    expect(Object.keys(listed(list))).toEqual([ID]);
  }, 400_000);
});
