// TEMPORARY measurement, not to be joined: can a folder be renamed while it is being watched? Only Windows can answer.
import fs from 'fs';
import os from 'os';
import path from 'path';
import chokidar from 'chokidar';
import { it } from 'vitest';

const ways: Record<string, (root: string) => Promise<() => Promise<void> | void>> = {
  'no watcher': async () => () => {},
  'chokidar, as the released sync and the Mesh watch': async (root) => {
    const w = chokidar.watch(root, { ignoreInitial: true, followSymlinks: false, awaitWriteFinish: { stabilityThreshold: 500, pollInterval: 100 } });
    await new Promise<void>((r) => w.once('ready', () => r()));
    return () => w.close();
  },
  'one fs.watch over the whole folder': async (root) => { const w = fs.watch(root, { recursive: true }, () => {}); return () => w.close(); },
};

for (const [name, start] of Object.entries(ways)) for (const sub of [false, true]) {
  it(`${name}, ${sub ? 'with' : 'without'} a folder inside`, async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-'));
    const root = path.join(base, 'project'); fs.mkdirSync(root); fs.writeFileSync(path.join(root, 'a.txt'), 'a');
    if (sub) { fs.mkdirSync(path.join(root, 'sub')); fs.writeFileSync(path.join(root, 'sub', 'b.txt'), 'b'); }
    const stop = await start(root);
    await new Promise((r) => setTimeout(r, 500));
    let said = 'renamed';
    try { fs.renameSync(root, path.join(base, 'moved')); } catch (e) { said = String((e as NodeJS.ErrnoException).code); }
    process.stdout.write(`PROBE ${name} | folder inside: ${sub} | ${said}\n`);
    await stop();
  }, 30_000);
}
