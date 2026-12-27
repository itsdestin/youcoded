// A synced project outside YouCoded Projects, renamed on one device, has that name on every device. Only the name: each folder stays as it is.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { serviceWorld } from './service-world';
import { tmp } from './helpers';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });
const ID = 'proj-L';
const marked = (): string => {
  const d = path.join(tmp('rename-'), 'projL'); fs.mkdirSync(path.join(d, '.youcoded', 'mesh-files'), { recursive: true });
  fs.writeFileSync(path.join(d, '.youcoded/mesh-files/owner'), `mesh-files\nproject: ${ID}\n`); fs.writeFileSync(path.join(d, 'app.py'), 'start\n');
  return d;
};
// each device's own project list: folder -> the name it shows (the app's saved folders)
const shown: Record<string, Map<string, string>> = {};
async function two() {
  W = serviceWorld(['A', 'B'], { files: true });
  const extra = (n: string) => {
    shown[n] ??= new Map();
    return { oldSyncTwoWay: () => false, projectNickname: { get: (f: string) => shown[n].get(f), set: (f: string, name: string) => { shown[n].set(f, name); } } };
  };
  const A = await W.boot('A', extra('A')); const B = await W.boot('B', extra('B'));
  await A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
  return { A, B, ra: marked(), rb: marked(), reboot: (n: 'A' | 'B') => W.boot(n, extra(n)) };
}
type Dev = Awaited<ReturnType<typeof two>>['A'];
const join = async (B: Dev, rb: string): Promise<void> => {
  shown.B.set(rb, 'projL');
  await (B.svc.projectOwner as unknown as { joinExisting(id: string, folder: string): Promise<unknown> }).joinExisting(ID, rb); await B.svc.shareFolder(rb);
};

describe('renaming a project that lies outside YouCoded Projects', () => {
  it('shows the new name on every device, whichever renames it, and moves no folder', async () => {
    const { A, B, ra, rb } = await two();
    shown.A.set(ra, 'projL'); await A.svc.shareFolder(ra); await join(B, rb);
    shown.A.set(ra, 'Taxes'); await A.svc.renameProject(ra, 'Taxes');   // (the list is renamed by the app, then the Mesh is told)
    await W.until(() => shown.B.get(rb) === 'Taxes', 'B shows the name', 60_000);
    shown.B.set(rb, 'Taxes 2027'); await B.svc.renameProject(rb, 'Taxes 2027');
    await W.until(() => shown.A.get(ra) === 'Taxes 2027', 'A shows the name', 60_000);
    expect([path.basename(ra), path.basename(rb)]).toEqual(['projL', 'projL']);
    expect(fs.existsSync(path.join(rb, 'app.py')) || fs.existsSync(path.join(ra, 'app.py'))).toBe(true);
  }, 180_000);

  it('a device that was off, or gets the project later, shows the name too; a name given before sync was on travels with it', async () => {
    const { A, B, ra, rb, reboot } = await two();
    shown.A.set(ra, 'Named before sync'); await A.svc.shareFolder(ra);
    await join(B, rb);
    await W.until(() => shown.B.get(rb) === 'Named before sync', 'B shows it', 60_000);
    await W.stop('B');
    shown.A.set(ra, 'Renamed while B was off'); await A.svc.renameProject(ra, 'Renamed while B was off');
    const B2 = await reboot('B'); await B2.svc.shareFolder(rb);
    await W.until(() => shown.B.get(rb) === 'Renamed while B was off', 'B catches up', 60_000);
    expect(shown.A.get(ra)).toBe('Renamed while B was off');
  }, 180_000);
});
