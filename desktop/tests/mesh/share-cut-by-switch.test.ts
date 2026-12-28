// A folder still being shared when the Mesh restarts (a switch of device set) and not shared by what comes after must not stay marked as the Mesh's:
// the older sync skips a marked folder, so it would sync nowhere until the app restarted.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { isMeshRoot } from '../../src/main/mesh/files/mesh-roots';
import { JoinWorld, until } from './join-world';

let W: JoinWorld | null = null;
afterEach(async () => { await W?.close(); W = null; });

it('a share cut off by a restart leaves no mark on the folder', async () => {
  W = await new JoinWorld().init();
  let release!: () => void; const held = new Promise<void>((r) => { release = r; }); let holding = false;
  const a = await W.boot('A', { files: { env: { YOUCODED_MESH_FILES: '1' } }, listProject: async () => { holding = true; await held; return null; } });
  await a.createSet();
  const root = path.join(W.devs.get('A')!.dir, 'work'); fs.mkdirSync(root);
  const real = fs.realpathSync(root);
  const shared = a.registerProject({ id: 'project:p1', kind: 'project', root: real }, 'p1').then(() => 'shared', () => 'refused');
  try {
    await until(() => holding, 'the folder is being shared', 60_000);
    await a.restartLive();
  } finally { release(); }
  expect(await shared).toBe('refused');
  expect(isMeshRoot(real)).toBe(false);
}, 120_000);
