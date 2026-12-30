// "Stop syncing" and quitting return only when nothing of the project is still running: its git calls run inside the folder, and Windows will not move or delete a folder a program is in.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MeshProject } from '../../src/main/mesh/files/project';
import { serviceWorld } from './service-world';
import { tmp } from './helpers';
vi.setConfig({ testTimeout: 240_000 });

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { vi.restoreAllMocks(); await W?.stopAll(); });

describe.each(['Stop syncing', 'Remove from the list', 'the Mesh stopping'])('%s', (how) => {
  it('waits for work already under way on the folder', async () => {
    W = serviceWorld(['A'], { files: true });
    const home = tmp('homeA-'); const folder = path.join(home, 'proj'); fs.mkdirSync(folder, { recursive: true }); fs.writeFileSync(path.join(folder, 'a.txt'), 'one\n');
    const A = await W.boot('A', { homeFolder: home });
    await A.svc.createSet();
    const seen: MeshProject[] = []; const init = MeshProject.prototype.init;
    vi.spyOn(MeshProject.prototype, 'init').mockImplementation(function (this: MeshProject) { seen.push(this); return init.call(this); });
    await A.svc.shareFolder(folder);
    await W.elapse(10_000, 5_000);
    let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
    void (seen[0] as unknown as { serial(fn: () => Promise<void>): Promise<void> }).serial(() => gate);   // (a change being written, a save running)
    let done = false;
    const stopping = (how === 'the Mesh stopping' ? A.svc.stop() : A.svc.stopFolder(folder, how === 'Stop syncing')).then(() => { done = true; });
    // settle: what follows is that the stop has not returned
    for (let i = 0; i < 50; i++) await new Promise((r) => setTimeout(r, 10));
    expect(done).toBe(false);
    release();
    await W.until(() => done, 'the stop returns', 30_000);
    await stopping;
  });
});
