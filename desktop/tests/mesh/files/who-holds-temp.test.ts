// TEMPORARY (not to join): on Windows, which watch refuses a rename of a project folder with subfolders
import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { tmp } from '../helpers';
import { unwatchProject, watchProject } from '../../../src/main/artifacts/project-watcher';
import { ProjectWatcher } from '../../../src/main/mesh/files/watcher';

const make = (): string => { const root = fs.realpathSync(tmp('who-')); fs.mkdirSync(path.join(root, 'sub', 'deeper'), { recursive: true }); fs.writeFileSync(path.join(root, 'sub', 'deeper', 'a.txt'), 'a'); return root; };
const tryRename = (root: string): string => { try { fs.renameSync(root, `${root}-renamed`); fs.renameSync(`${root}-renamed`, root); return 'renamed'; } catch (e) { return `refused ${(e as NodeJS.ErrnoException).code}`; } };
const settle = () => new Promise<void>((r) => setTimeout(r, 2_000));   // settle: the watch arms

describe('who holds a project folder', () => {
  it('says', async () => {
    const said: Record<string, string> = {};
    let root = make(); await settle(); said.nothing = tryRename(root);
    root = make(); await watchProject(root, 1); await settle(); said.filesPanelWatch = tryRename(root); unwatchProject(root, 1); await settle(); said.filesPanelWatchAfterClosing = tryRename(root);
    root = make(); const w = ProjectWatcher.start({ root, pump: async () => {} }); await settle(); said.meshWatch = tryRename(root); w.stop();
    process.stdout.write(`WHODIAG ${JSON.stringify(said)}\n`);
    expect(said.nothing).toBe('renamed');
  }, 60_000);
});
