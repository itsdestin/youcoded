import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initArtifactWatch, stopArtifactWatches, unwatchArtifact, watchArtifact, type DiskChange } from '../src/main/artifacts/artifact-watch';

let root = '';
afterEach(async () => { stopArtifactWatches(); await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5 }); });

it('follows a file renamed in the app, which keeps the name the screen knows it by', async () => {
  root = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ycd-artifact-watch-')));
  const heard: Array<[DiskChange, number[]]> = [];
  initArtifactWatch((change, screens) => heard.push([change, screens]));
  const thing = { projectRoot: root, artifactId: 'rec-1' };
  const before = path.join(root, 'before.md'); const after = path.join(root, 'after.md');
  await fs.promises.writeFile(before, 'one');
  watchArtifact(thing, before, 1);
  await fs.promises.rename(before, after);
  watchArtifact(thing, after, 1); // the screen asks again, then lets go of its first
  unwatchArtifact(thing, 1);
  await vi.waitFor(() => expect(heard.at(-1)).toEqual([{ ...thing, kind: 'edit', by: 'external' }, [1]]));
  heard.length = 0;
  await fs.promises.writeFile(after, 'edited elsewhere');
  await vi.waitFor(() => expect(heard).toEqual([[{ ...thing, kind: 'edit', by: 'external' }, [1]]]));
});
