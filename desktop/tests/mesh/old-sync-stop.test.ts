// The old sync is really STOPPED when the switch says so (a running engine, not a flag), and while it is stopped the Settings switch and "Sync now" cannot pretend otherwise.
// The engine is the real one; only the git transport is a stand-in that counts its calls.
import fs from 'fs';
import path from 'path';
import os from 'os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const log: string[] = [];
vi.mock('../../src/main/sync-spaces/git-transport', () => ({
  GitTransport: class {
    async init(): Promise<void> {} async ignoredDirs(): Promise<string[] | null> { return null; } async hasRemote(): Promise<boolean> { return true; } async setRemote(): Promise<void> {}
    async pull(): Promise<unknown> { log.push('pull'); return { updated: false, conflictCopies: [], contacted: true }; }
    async push(): Promise<unknown> { log.push('push'); return { pushed: false, contacted: true, oversize: [] }; }
    async maybeGc(): Promise<void> {} async gitDirSizeBytes(): Promise<number> { return 0; } async repair(): Promise<unknown> { return {}; }
  },
}));
import { startSyncSpaces, stopSyncSpaces, syncSpacesEnable, syncSpacesSyncNow, syncSpacesStatus, OldSyncPausedError, isOldSyncPullOff, setOldSyncPullOff } from '../../src/main/sync-spaces/service';
import { SpaceSyncEngine } from '../../src/main/sync-spaces/engine';
import { startMeshIfEnabled } from '../../src/main/mesh/boot-hook';
import { decideSwitchover, forgetSwitchoverDecisions } from '../../src/main/mesh/switchover/boot';
import { activeMeshUi, setMeshStartFailed, setSwitchBlocked } from '../../src/main/mesh/active';
import { setOldChatSyncOff } from '../../src/main/conversations/old-sync-flag';
import { fakeSafeStorage, tmp } from './helpers';

const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
let home = '';
const stateFile = (): string => path.join(home, '.claude', 'toolkit-state', 'sync-spaces.json');
beforeEach(() => {
  log.length = 0; home = tmp('home-'); process.env.HOME = home; process.env.USERPROFILE = home; expect(os.homedir()).toBe(home); forgetSwitchoverDecisions();
  fs.mkdirSync(path.dirname(stateFile()), { recursive: true }); fs.writeFileSync(stateFile(), JSON.stringify({ enabled: true, remotes: { personal: 'https://example.invalid/p.git' } }));
});
afterEach(async () => {
  vi.restoreAllMocks(); await stopSyncSpaces(); await setOldSyncPullOff(false); await stopSyncSpaces(); setOldChatSyncOff(false); setMeshStartFailed(false); setSwitchBlocked(null);
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});
const start = (): Promise<void> => startSyncSpaces(async () => [], () => {}, null);

describe('stopping the old sync', () => {
  it('stops the running engine, refuses to be turned on, and says "not ok" to Sync now', async () => {
    const stop = vi.spyOn(SpaceSyncEngine.prototype, 'stop');
    await start();
    expect((await syncSpacesStatus()).enabled).toBe(true);
    await setOldSyncPullOff(true);
    expect(stop).toHaveBeenCalledTimes(1); expect(isOldSyncPullOff()).toBe(true);
    const before = log.length;
    expect(await syncSpacesSyncNow()).toEqual({ ok: false, reason: 'old-sync-paused' }); expect(log.length).toBe(before);
    fs.writeFileSync(stateFile(), JSON.stringify({ enabled: false, remotes: {} }));            // as if it had been off, then someone turns it on
    forgetSwitchoverDecisions();
    await expect(syncSpacesEnable(true)).rejects.toBeInstanceOf(OldSyncPausedError);
    await expect(syncSpacesEnable(true)).rejects.toMatchObject({ message: '', code: 'old-sync-paused' });
    expect((await syncSpacesStatus()).enabled).toBe(true);                                      // unchanged: the refused request saved nothing (the file was already read at start)
    expect(JSON.parse(fs.readFileSync(stateFile(), 'utf8')).enabled).toBe(false);
  });

  it('on the real start-up the last sync reaches the live engine first, then the engine is stopped, then the Mesh runs', async () => {
    const stop = vi.spyOn(SpaceSyncEngine.prototype, 'stop').mockImplementation(async function () { log.push('engine-stopped'); });
    await start();
    const d = tmp('profile-'); fs.writeFileSync(path.join(d, 'mesh-switch.json'), '{"enabled":true}');
    await decideSwitchover({ userData: d, switchWithGithubOn: true });
    const h = await startMeshIfEnabled({ userData: d, safeStorage: fakeSafeStorage('gnome_libsecret'), packaged: true });
    try {
      expect(h).not.toBeNull(); expect(activeMeshUi()).not.toBeNull();
      const i = log.indexOf('engine-stopped');
      expect(i).toBeGreaterThan(0); expect(log.slice(0, i).includes('pull')).toBe(true);        // a real sync of the live engine came first
      expect(log.slice(i).includes('pull')).toBe(false);                                         // and nothing pulled after
      expect(stop).toHaveBeenCalled();
    } finally { await h?.stop(); }
  });
});
