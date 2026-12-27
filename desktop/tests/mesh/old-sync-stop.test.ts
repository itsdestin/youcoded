// The old sync is really STOPPED when the switch says so (a running engine, not a flag), and while it is stopped the Settings switch and "Sync now" cannot pretend otherwise.
// The engine is the real one; only the git transport is a stand-in that counts its calls.
import fs from 'fs';
import path from 'path';
import os from 'os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const log: string[] = [];
const mode = { push: 'ok' as 'ok' | 'auth' | 'public' | 'net' | 'unreached' };
vi.mock('../../src/main/sync-spaces/git-transport', () => ({
  GitTransport: class {
    async init(): Promise<void> {} async ignoredDirs(): Promise<string[] | null> { return null; } async hasRemote(): Promise<boolean> { return true; } async setRemote(): Promise<void> {}
    async pull(): Promise<unknown> { log.push('pull'); return { updated: false, conflictCopies: [], contacted: true }; }
    async push(_s: unknown, _m: string, opts?: { pushOnly?: { branch: string } }): Promise<unknown> {
      if (mode.push === 'auth') throw Object.assign(new Error('not signed in'), { syncErrorCode: 'github-auth' });
      if (mode.push === 'public') throw Object.assign(new Error('repository is public'), { syncErrorCode: 'repo-public' });
      if (mode.push === 'net') throw new Error('fatal: unable to access: Could not resolve host');
      if (mode.push === 'unreached') return { pushed: false, contacted: false, oversize: [] };
      log.push(opts?.pushOnly ? `push-only:${opts.pushOnly.branch}:${(_s as { id: string }).id}` : 'push'); return { pushed: false, contacted: true, oversize: [] }; }
    async maybeGc(): Promise<void> {} async gitDirSizeBytes(): Promise<number> { return 0; } async repair(): Promise<unknown> { return {}; }
  },
}));
import { getManagedRoots, syncBackupSpacesNow, startSyncSpaces, stopSyncSpaces, syncSpacesEnable, syncSpacesSyncNow, syncSpacesStatus, OldSyncPausedError, isOldSyncPullOff, setOldSyncPullOff, oldTwoWaySyncActive, backupNow } from '../../src/main/sync-spaces/service';
import { SpaceSyncEngine } from '../../src/main/sync-spaces/engine';
import { startMeshIfEnabled, stopMeshForQuit } from '../../src/main/mesh/boot-hook';
import { decideSwitchover, forgetSwitchoverDecisions } from '../../src/main/mesh/switchover/boot';
import { activeMeshUi, meshOffState, setMeshStartFailed, setSwitchBlocked } from '../../src/main/mesh/active';
import { setOldChatSyncOff } from '../../src/main/conversations/old-sync-flag';
import { fakeSafeStorage, tmp } from './helpers';

const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
let home = '';
const stateFile = (): string => path.join(home, '.claude', 'toolkit-state', 'sync-spaces.json');
beforeEach(() => {
  mode.push = 'ok'; log.length = 0; home = tmp('home-'); process.env.HOME = home; process.env.USERPROFILE = home; expect(os.homedir()).toBe(home); forgetSwitchoverDecisions();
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

  // WHY (review): the claim check must not say "unclaimed" while the old engine is still in the middle of a cycle
  it('the old sync still counts as syncing two ways until its engine has really stopped', async () => {
    let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
    vi.spyOn(SpaceSyncEngine.prototype, 'stop').mockImplementation(async () => { await gate; });
    await start(); expect(oldTwoWaySyncActive()).toBe(true);
    const switching = setOldSyncPullOff(true);
    // settle: a negative check (nothing changed while the engine is held mid-cycle), so a fixed wait is right
    await new Promise((r) => setTimeout(r, 50));
    expect(!oldTwoWaySyncActive(), 'engine mid-cycle: still counted as syncing').toBe(false);
    release(); await switching;
    expect(oldTwoWaySyncActive(), 'engine stopped').toBe(false);
  });

  it('on the real start-up the last sync reaches the live engine first, then the engine is stopped, then the Mesh runs', async () => {
    const stop = vi.spyOn(SpaceSyncEngine.prototype, 'stop').mockImplementation(async function () { log.push('engine-stopped'); });
    await start();
    const d = tmp('profile-'); fs.writeFileSync(path.join(d, 'mesh-switch.json'), '{"enabled":true}');
    await decideSwitchover({ userData: d });
    const h = await startMeshIfEnabled({ userData: d, safeStorage: fakeSafeStorage('gnome_libsecret'), packaged: true });
    try {
      expect(h).not.toBeNull(); expect(activeMeshUi()).not.toBeNull();
      const i = log.indexOf('engine-stopped');
      expect(i).toBeGreaterThan(0); expect(log.slice(0, i).includes('pull')).toBe(true);        // a real sync of the live engine came first
      expect(log.slice(i).includes('pull')).toBe(false);                                         // and nothing pulled after
      // GitHub stays as a one-way backup: a fresh engine runs push-only to this device's own branch, and never pushes `main` again
      await vi.waitFor(() => expect(log.slice(i).some((l) => /^push-only:mesh-backup\/[0-9a-f]{32}:personal$/.test(l))).toBe(true));
      expect(log.slice(i).includes('push')).toBe(false);
      expect(isOldSyncPullOff()).toBe(true);
      expect(stop).toHaveBeenCalled();
    } finally { await h?.stop(); }
  });

  it('a last sync that cannot finish stays on old sync and says so, then tries again by itself and switches once GitHub is reachable', async () => {
    // GitHub sync is on, but the engine has not started yet (as when the app opens with no network at the first moment): the last sync cannot reach GitHub
    await start(); await stopSyncSpaces();                                                       // a fresh settings read with GitHub sync on, and the engine stopped
    const d = tmp('profile-'); fs.writeFileSync(path.join(d, 'mesh-switch.json'), '{"enabled":true}');
    await decideSwitchover({ userData: d, retryMs: 40 });
    const h = await startMeshIfEnabled({ userData: d, safeStorage: fakeSafeStorage('gnome_libsecret'), packaged: true });
    expect(h).toBeNull(); expect(activeMeshUi()).toBeNull();
    expect(meshOffState()).toEqual({ on: true, switchBlocked: 'last-sync-failed' });            // visible, not quiet
    expect(isOldSyncPullOff()).toBe(false);                                                      // old sync was never stopped
    await start();                                                                               // GitHub becomes reachable: no restart, no click
    try {
      await vi.waitFor(() => expect(activeMeshUi()).not.toBeNull(), { timeout: 20_000 });
      expect(isOldSyncPullOff()).toBe(true);
      await vi.waitFor(() => expect(meshOffState()).toEqual({ on: false }));                      // the stuck note is gone once the switch went through
    } finally { await stopMeshForQuit(3000); }
  });

  it('a project created after the switch still reaches the backup branch', async () => {
    fs.writeFileSync(stateFile(), JSON.stringify({ enabled: true, remotes: { personal: 'https://example.invalid/p.git', 'project:Later': 'https://example.invalid/later.git' } }));
    await start();
    await setOldSyncPullOff(true, true);                                                        // the switch is done; the backup runs push-only
    await vi.waitFor(() => expect(log.some((l) => l.endsWith(':personal'))).toBe(true));
    expect(log.some((l) => l.endsWith(':project:Later'))).toBe(false);
    const first = log.findIndex((l) => l.startsWith('push-only'));
    expect(getManagedRoots()!.createProject('Later').ok).toBe(true);                            // made after the switch
    await syncBackupSpacesNow();
    await vi.waitFor(() => expect(log.some((l) => /^push-only:mesh-backup\/[0-9a-f]{32}:project:Later$/.test(l))).toBe(true));
    expect(log.slice(first).includes('pull')).toBe(false);                                      // nothing pulled once the backup took over
  });

  // WHY (the Try again of a failed backup): the real push, run now, with the real reason when it fails
  it('back up now runs the push-only backup at once and names the real reason when it fails; a second press joins the run in flight', async () => {
    await start();
    expect(await backupNow()).toEqual({ ok: false, failure: { reason: 'off' } });              // no backup running yet
    await setOldSyncPullOff(true, true);
    await vi.waitFor(() => expect(log.some((l) => l.endsWith(':personal'))).toBe(true));
    const before = log.length;
    expect(await backupNow()).toEqual({ ok: true }); expect(log.length).toBeGreaterThan(before);   // a push really ran
    const both = await Promise.all([backupNow(), backupNow()]);
    expect(both).toEqual([{ ok: true }, { ok: true }]);
    for (const [m, reason] of [['auth', 'sign-in'], ['public', 'private-check'], ['net', 'network'], ['unreached', 'network']] as const) {
      mode.push = m; expect(await backupNow(), m).toEqual({ ok: false, failure: { reason } });
    }
    mode.push = 'ok'; expect(await backupNow()).toEqual({ ok: true });
  });

  it('an idle backup that GitHub confirms moves the last-upload time on and clears an old failure entry', async () => {
    const { backupStatus, recordBackupFailure } = await import('../../src/main/sync-spaces/backup-lane');
    await start();
    recordBackupFailure({ spaceId: 'personal', code: 'backup-push-rejected', message: 'old' });
    const before = backupStatus().lastOkMs;
    await setOldSyncPullOff(true, true);                                                        // the engine's first cycle answers "nothing new, GitHub reached"
    await vi.waitFor(() => expect(backupStatus().failures).toEqual([]));
    expect(backupStatus().lastOkMs).not.toBe(before); expect(backupStatus().lastOkMs).toBeGreaterThan(0);
  });

  // WHY: GitHub stays as a backup anyone can turn on at any time (upload only), also someone who never had it on, and a new device.
  it('after the switch, a device that never had GitHub backup on can turn it on: it uploads only, and off stops it', async () => {
    fs.writeFileSync(stateFile(), JSON.stringify({ enabled: false, remotes: { personal: 'https://example.invalid/p.git' } }));
    await start();
    const d = tmp('profile-'); fs.writeFileSync(path.join(d, 'mesh-switch.json'), '{"enabled":true}');
    await decideSwitchover({ userData: d });
    const h = await startMeshIfEnabled({ userData: d, safeStorage: fakeSafeStorage('gnome_libsecret'), packaged: true });
    try {
      expect(h).not.toBeNull();
      expect(log.length).toBe(0);
      expect((await syncSpacesEnable(true)).enabled).toBe(true);
      await vi.waitFor(() => expect(log.some((l) => /^push-only:mesh-backup\/[0-9a-f]{32}:personal$/.test(l))).toBe(true));
      expect(log.some((l) => l === 'pull' || l === 'push')).toBe(false);
      expect(oldTwoWaySyncActive()).toBe(false);
      expect(await backupNow()).toEqual({ ok: true });

      expect((await syncSpacesEnable(false)).enabled).toBe(false);
      expect(await backupNow()).toEqual({ ok: false, failure: { reason: 'off' } });
      const after = log.length;
      await syncBackupSpacesNow();
      expect(log.length).toBe(after);
    } finally { await h?.stop(); }
  });

  // WHY: at start-up the Mesh is not up yet. A check made then would skip other devices' chats and still count as today's.
  it('after the switch the first daily backup check waits, so it cannot run before the Mesh has started', async () => {
    const { DailyBackup } = await import('../../src/main/sync-spaces/daily-backup');
    const due = vi.spyOn(DailyBackup.prototype, 'runIfDue').mockResolvedValue();
    await setOldSyncPullOff(true, true);
    await start();
    // settle: a negative check (the start-up check did not run at once)
    await new Promise((r) => setTimeout(r, 50));
    expect(due).not.toHaveBeenCalled();
    await stopSyncSpaces(); await setOldSyncPullOff(false); await start();
    await vi.waitFor(() => expect(due).toHaveBeenCalled());                                     // without the switch: at once, as ever
  });
});
