// A few files deleted on one device disappear on the other, with the real folder watchers on both and the trash in the path.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { serviceWorld } from './service-world';
import { tmp } from './helpers';
vi.setConfig({ testTimeout: 240_000 });

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });
const WATCH = { debounceMs: 100, maxWaitMs: 400, now: () => W.clock.now() };

describe('deleting a few files', () => {
  it('reaches the other device through the trash', async () => {
    W = serviceWorld(['A', 'B'], { files: true });
    const homeA = tmp('homeA-'); const folderA = path.join(homeA, 'proj'); fs.mkdirSync(folderA, { recursive: true });
    for (const n of ['a', 'b', 'c', 'keep']) fs.writeFileSync(path.join(folderA, `${n}.txt`), `${n}\n`);
    const trashed: string[] = [];
    const trashItem = async (p: string): Promise<void> => { trashed.push(path.basename(p)); fs.rmSync(p); };
    const A = await W.boot('A', { homeFolder: homeA, projectWatch: WATCH }); const B = await W.boot('B', { projectWatch: WATCH, trashItem } as never);
    await A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
    await A.svc.shareFolder(folderA);
    const ids = JSON.parse(fs.readFileSync(path.join(W.dirs.A, 'mesh', 'files', 'project-ids.json'), 'utf8')) as { projects: Record<string, string> };
    const id = Object.keys(ids.projects)[0];
    const folderB = path.join(tmp('B-'), 'work'); fs.mkdirSync(folderB, { recursive: true });
    await B.svc.registerProject({ id: `project:${id}`, kind: 'project', root: folderB }, id);
    await vi.waitFor(async () => { await W.until(() => fs.existsSync(path.join(folderB, 'keep.txt')), 'arrived', 3_000, 500); }, { timeout: 90_000, interval: 300 });
    for (const n of ['a', 'b', 'c']) fs.rmSync(path.join(folderA, `${n}.txt`));
    let waited = 0;
    while (fs.existsSync(path.join(folderB, 'a.txt')) || fs.existsSync(path.join(folderB, 'b.txt')) || fs.existsSync(path.join(folderB, 'c.txt'))) {
      if (waited >= 120_000) break;
      await W.elapse(2_000, 500); waited += 2_000;
    }
    // WHY a bound of two virtual minutes (it was 200 s; the run takes about 78 s, mostly the large-deletion wait that a quick burst of removals meets). The slow system trash is covered where the project is driven directly (trash.test.ts): the folder watcher and the files are on the real clock, the rest on the virtual one, so only "it arrives, through the trash" is pinned here (the speed itself is covered by the trash-limit test)
    expect(waited).toBeLessThan(120_000);
    expect(trashed.sort()).toEqual(['a.txt', 'b.txt', 'c.txt']);
  });
});
