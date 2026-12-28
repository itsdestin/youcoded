// A stop that arrives while the Mesh is still starting leaves nothing watching or writing: a project folder registered late would keep its watch open
// (on Windows the folder then cannot be removed) and go on writing into a stopped set.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startMeshIfEnabled } from '../../src/main/mesh/boot-hook';
import { ProjectWatcher } from '../../src/main/mesh/files/watcher';
import { setMeshStartFailed, setSwitchBlocked } from '../../src/main/mesh/active';
import { setOldChatSyncOff } from '../../src/main/conversations/old-sync-flag';
import { setOldSyncPullOff } from '../../src/main/sync-spaces/service';
import { fakeSafeStorage, tmp } from './helpers';

const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
beforeEach(() => { const h = tmp('home-'); process.env.HOME = h; process.env.USERPROFILE = h; expect(os.homedir()).toBe(h); });
afterEach(async () => {
  vi.restoreAllMocks(); delete process.env.YOUCODED_MESH; delete process.env.YOUCODED_MESH_TEST; setMeshStartFailed(false); setSwitchBlocked(null); setOldChatSyncOff(false); await setOldSyncPullOff(false);
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

describe('the Mesh stopped right after it started', () => {
  it('leaves no folder watch behind, and writes nothing more into the folder', async () => {
    process.env.YOUCODED_MESH = '1'; process.env.YOUCODED_MESH_TEST = '1';
    const open = new Set<ProjectWatcher>(); let started = 0;
    const start = ProjectWatcher.start.bind(ProjectWatcher); const stop = ProjectWatcher.prototype.stop;
    vi.spyOn(ProjectWatcher, 'start').mockImplementation((o) => { const w = start(o); open.add(w); started++; return w; });
    vi.spyOn(ProjectWatcher.prototype, 'stop').mockImplementation(function (this: ProjectWatcher) { open.delete(this); return stop.call(this); });
    const userData = tmp('profile-');
    const specialists = path.join(os.homedir(), '.youcoded', 'specialists');
    const listing = (): string => (fs.existsSync(specialists) ? (fs.readdirSync(specialists, { recursive: true }) as string[]).sort().join('\n') : '');
    // the first start makes the device and its set; the second finds the folder to carry at once
    for (const wait of [3_000, 0, 5, 20]) {
      const h = await startMeshIfEnabled({ userData, safeStorage: fakeSafeStorage('gnome_libsecret'), packaged: false });
      await new Promise((r) => setTimeout(r, wait));
      await h?.stop();
      const atStop = listing();
      await new Promise((r) => setTimeout(r, 1_500));
      expect([...open].length, `watches left after stopping ${wait} ms after the start`).toBe(0);
      expect(listing(), `written after stopping ${wait} ms after the start`).toBe(atStop);
    }
    expect(started).toBeGreaterThan(0);   // (the watch really was in play)
  }, 60_000);
});
