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
    // a system trash that takes a moment per file (the real one is a desktop service call)
    const trashItem = async (p: string): Promise<void> => { await new Promise((r) => setTimeout(r, 150)); trashed.push(path.basename(p)); fs.rmSync(p); };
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
    // WHY waited for in REAL time, with the virtual clock moved inside (was a fixed count of virtual steps): the loop ran out of virtual steps after about 1.7 real seconds, long before a system trash that takes 150 ms a file
    // (three files, each with git work around it) could finish. It looked like a stall; nothing was stuck. The bound is real seconds now, so a slow trash passes for the right reason and a real stall still fails.
    const gone = (): boolean => ['a', 'b', 'c'].every((n) => !fs.existsSync(path.join(folderB, `${n}.txt`)));
    await vi.waitFor(async () => { await W.elapse(2_000, 500); expect(gone()).toBe(true); }, { timeout: 90_000, interval: 50 });
    expect(trashed.sort()).toEqual(['a.txt', 'b.txt', 'c.txt']);
  });
});
