// A folder's own mark names its project id (review M1). When the registry no longer agrees (a crash before it was written, a lost profile, a moved folder), the folder keeps the id in its mark and
// sync goes on with the peer; a COPY of a shared folder is refused by name and never shared under the same id.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { serviceWorld } from './service-world';
import { tmp } from './helpers';
vi.setConfig({ testTimeout: 240_000 });

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });
const WATCH = { debounceMs: 100, maxWaitMs: 400 };
const live = (cond: () => boolean | Promise<boolean>, what: string): Promise<void> => vi.waitFor(async () => { await W.until(cond, what, 3_000, 500); }, { timeout: 90_000, interval: 300 });
const idsOf = (dir: string): Record<string, string> => (JSON.parse(fs.readFileSync(path.join(dir, 'mesh', 'files', 'project-ids.json'), 'utf8')) as { projects: Record<string, string> }).projects;

async function setup() {
  W = serviceWorld(['A', 'B'], { files: true });
  const homeA = tmp('homeA-'); const folderA = path.join(homeA, 'proj'); fs.mkdirSync(folderA, { recursive: true }); fs.writeFileSync(path.join(folderA, 'a.txt'), 'one\n');
  const boot = (n: string, extra: object = {}) => W.boot(n, { homeFolder: homeA, projectWatch: WATCH, ...extra });
  const A = await boot('A'); const B = await W.boot('B', { projectWatch: WATCH });
  await A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
  await A.svc.shareFolder(folderA);
  const id = Object.keys(idsOf(W.dirs.A))[0];
  const folderB = path.join(tmp('B-'), 'work'); fs.mkdirSync(folderB, { recursive: true });
  await B.svc.registerProject({ id: `project:${id}`, kind: 'project', root: folderB }, id);
  await live(() => fs.existsSync(path.join(folderB, 'a.txt')), 'the first file reaches B');
  return { A, B, homeA, folderA, folderB, id, boot };
}
const bothWays = async (a: string, b: string, tag: string): Promise<void> => {
  fs.writeFileSync(path.join(a, `${tag}-a.txt`), 'from A'); fs.writeFileSync(path.join(b, `${tag}-b.txt`), 'from B');
  await live(() => fs.existsSync(path.join(b, `${tag}-a.txt`)) && fs.existsSync(path.join(a, `${tag}-b.txt`)), `both ways (${tag})`);
};

describe('a folder whose mark names an id the registry does not hold', () => {
  it('lost registry / crash before the registry was written: the folder keeps the id in its mark and sync goes on with the peer', async () => {
    const { A, folderA, folderB, id, boot, homeA } = await setup();
    await W.stop('A'); fs.rmSync(path.join(W.dirs.A, 'mesh', 'files', 'project-ids.json'), { force: true });
    const A2 = await boot('A', { homeFolder: homeA });
    await A2.svc.shareFolder(folderA);
    expect(Object.keys(idsOf(W.dirs.A))).toEqual([id]);                       // the SAME id, no second project
    await bothWays(folderA, folderB, 'lost');
  });

  it('a shared folder moved to a new place and shared again: same id, the old place is let go, the peer keeps syncing', async () => {
    const { A, folderA, folderB, id, boot, homeA } = await setup();
    await W.stop('A');
    const moved = path.join(homeA, 'moved-proj'); fs.renameSync(folderA, moved);
    const A2 = await boot('A', { homeFolder: homeA });
    await A2.svc.shareFolder(moved);
    expect(idsOf(W.dirs.A)).toEqual({ [id]: moved });                         // one project, at the new place
    expect(A2.svc.projectShared(folderA)).toBe(false);
    await bothWays(moved, folderB, 'moved');
  });

  it('a COPY of a shared folder is refused by name, never shared under the same id, and gets no id of its own', async () => {
    const { A, homeA, folderA, folderB, id } = await setup();
    const copy = path.join(homeA, 'proj-copy'); fs.cpSync(folderA, copy, { recursive: true });
    await expect(A.svc.shareFolder(copy)).rejects.toThrow('duplicate-of-shared-project');
    expect(idsOf(W.dirs.A)).toEqual({ [id]: folderA });
    expect(A.svc.projectShared(copy)).toBe(false);
    await bothWays(folderA, folderB, 'copy');                                  // the real one is unaffected
  });
});
