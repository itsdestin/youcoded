// The sync service's health check: which warnings the Backup & sync panel shows, when they clear,
// and how often the check runs. Real SyncService and warnings file in a throwaway home; only the
// network probe, the backend probe and the push are stubbed.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { SyncService } from '../src/main/sync-service';
import { SpaceManager } from '../src/main/sync-spaces/space-manager';
import { setClaudeDirForTests, readWarnings, writeWarnings, dismissWarning } from '../src/main/sync-state';

const FIVE_MIN = 5 * 60_000;
const NO_PUSH = { success: true, errors: 0, backends: [] };
const noProbe = { probeBackends: false };

describe('sync health check', () => {
  const home = path.join(os.tmpdir(), `backup-health-${process.pid}-${Date.now()}`);
  const toolkitState = path.join(home, '.claude', 'toolkit-state');

  beforeEach(async () => {
    fs.mkdirSync(toolkitState, { recursive: true });
    setClaudeDirForTests(home); // also forgets what was dismissed in an earlier test
    await writeWarnings([]);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* best effort */ }
  });

  /** One service per test, like one per app run (the offline strike count lives on it). */
  function makeService(online = true) {
    const net = { online };
    const svc = new SyncService(home);
    // A developer machine with a real rclone/iCloud folder must not decide the outcome.
    vi.spyOn(svc as any, 'autoDetectBackend').mockResolvedValue(null);
    vi.spyOn(svc as any, 'probeInternet').mockImplementation(async () => net.online);
    vi.spyOn(svc, 'push').mockResolvedValue(NO_PUSH);
    return { svc, net };
  }
  /** Turn GitHub sync (the primary sync) on or off through the REAL SpaceManager at its real path, so the test
   *  also proves the health check reads the file where SpaceManager writes it. */
  async function setPrimarySync(enabled: boolean) {
    const homedir = vi.spyOn(os, 'homedir').mockReturnValue(home);
    const sm = new SpaceManager();
    sm.setEnabled(enabled);
    homedir.mockRestore();
    await sm.flush();
  }
  const failedJustNow = (svc: SyncService) => (svc as any).lastFailedAt.set('drive-1', Date.now() - 10 * 60_000);
  const codes = async () => (await readWarnings()).map((w) => w.code);

  describe('which warnings appear', () => {
    const staleLegacyBackup = () => {
      fs.writeFileSync(path.join(toolkitState, 'config.json'), JSON.stringify({
        storage_backends: [{ id: 'drive-1', type: 'drive', label: 'Personal Drive', syncEnabled: true, config: {} }],
      }));
      fs.writeFileSync(path.join(toolkitState, '.sync-marker-drive-1'), String(Math.floor(Date.now() / 1000) - 2 * 86400));
    };
    it.each([
      ['GitHub sync on, no other backup: quiet', async () => { await setPrimarySync(true); }, null],
      ['GitHub sync off, nothing else: "not configured"', async () => { await setPrimarySync(false); }, 'PERSONAL_NOT_CONFIGURED'],
      ['a fresh install with no sync state at all: "not configured"', async () => {}, 'PERSONAL_NOT_CONFIGURED'],
      ['GitHub sync on but an old Drive backup went stale: "extra backups stale"', async () => { await setPrimarySync(true); staleLegacyBackup(); }, 'PERSONAL_STALE'],
    ])('%s', async (_name, setup, expected) => {
      await setup();
      const { svc } = makeService();
      failedJustNow(svc); // stale needs a recent failed cycle, not only an old success
      await svc.runHealthCheck();
      const found = await readWarnings();
      expect(found.map((w) => w.code)).toEqual(expected ? [expected] : []);
      if (expected === 'PERSONAL_NOT_CONFIGURED') expect(found[0].dismissible).toBe(false); // a danger the user must fix, not hide
      if (expected === 'PERSONAL_STALE') {
        expect(found[0].level).toBe('warn');
        // GitHub sync never stamps that marker, so the stale warning must not blame it.
        expect(found[0].body).not.toMatch(/github/i);
      }
    });
  });

  it('a backup the app finds by itself counts as set up and is remembered; the check hands back exactly what it decided to show', async () => {
    await setPrimarySync(false);
    const { svc } = makeService();
    (svc as any).autoDetectBackend.mockResolvedValue('gdrive');
    expect(await svc.runHealthCheck()).toEqual([]);
    expect(await codes()).toEqual([]);
    const saved = JSON.parse(fs.readFileSync(path.join(toolkitState, 'config.json'), 'utf8'));
    expect(saved.PERSONAL_SYNC_BACKEND).toBe('gdrive');

    // With nothing found, what the check returns is what the panel shows.
    (svc as any).autoDetectBackend.mockResolvedValue(null);
    // Its spare copy too, or the check also reports the settings file as restored.
    for (const file of fs.readdirSync(toolkitState)) if (file.startsWith('config')) fs.rmSync(path.join(toolkitState, file));
    const returned = await svc.runHealthCheck();
    expect(returned.map((w) => w.code)).toEqual(await codes());
    expect(returned).toHaveLength(1);
  });

  it('extra backups count as stale only after a full day, and a damaged marker file raises nothing', async () => {
    await setPrimarySync(true);
    fs.writeFileSync(path.join(toolkitState, 'config.json'), JSON.stringify({
      storage_backends: [{ id: 'drive-1', type: 'drive', label: 'Personal Drive', syncEnabled: true, config: {} }],
    }));
    const marker = path.join(toolkitState, '.sync-marker-drive-1');
    const hoursAgo = (h: number) => String(Math.floor(Date.now() / 1000) - h * 3600);
    const { svc } = makeService();
    failedJustNow(svc);
    fs.writeFileSync(marker, hoursAgo(20));
    await svc.runHealthCheck(noProbe);
    expect(await codes()).toEqual([]);
    fs.writeFileSync(marker, hoursAgo(26));
    await svc.runHealthCheck(noProbe);
    expect(await codes()).toEqual(['PERSONAL_STALE']);
    expect((await readWarnings())[0].dismissible).toBe(true); // an old extra backup is worth a notice, not a blocker
    fs.writeFileSync(marker, 'not a number');
    await svc.runHealthCheck(noProbe);
    expect(await codes()).toEqual([]); // a marker we cannot read is not evidence of a stale backup
  });

  it('being offline is a warning, not a failing backup', async () => {
    await setPrimarySync(true);
    const { svc } = makeService(false);
    await svc.runHealthCheck(noProbe);
    await svc.runHealthCheck(noProbe);
    expect((await readWarnings()).find((w) => w.code === 'OFFLINE')?.level).toBe('warn');
  });

  it('"No internet" needs two failed checks in a row, clears when the network returns, and stays dismissed once dismissed', async () => {
    await setPrimarySync(true);
    const { svc, net } = makeService(false);
    await svc.runHealthCheck(noProbe);
    expect(await codes()).not.toContain('OFFLINE'); // one failure is a launch race or a resolver hiccup
    net.online = true; // a recovery resets the count: blips never add up
    await svc.runHealthCheck(noProbe);
    net.online = false;
    await svc.runHealthCheck(noProbe);
    expect(await codes()).not.toContain('OFFLINE');
    await svc.runHealthCheck(noProbe);
    expect(await codes()).toContain('OFFLINE');
    await svc.runHealthCheck(noProbe);
    expect(await codes()).toContain('OFFLINE'); // a still-true warning survives the re-check

    await dismissWarning('OFFLINE');
    await svc.runHealthCheck(noProbe); // still offline, but the user said they do not want to hear it
    expect(await codes()).not.toContain('OFFLINE');

    setClaudeDirForTests(home); // a new app run forgets the dismissal
    await svc.runHealthCheck(noProbe);
    expect(await codes()).toContain('OFFLINE');
    net.online = true;
    await svc.runHealthCheck(noProbe);
    expect(await codes()).not.toContain('OFFLINE');
  });

  it('setting sync up mid-session clears "not configured"; push-failure warnings are left alone; the re-check skips the slow backend probe', async () => {
    await setPrimarySync(false);
    const { svc } = makeService();
    await svc.runHealthCheck();
    expect(await codes()).toContain('PERSONAL_NOT_CONFIGURED');
    expect((svc as any).autoDetectBackend).toHaveBeenCalledTimes(1); // the launch run probes

    await writeWarnings([...(await readWarnings()), {
      code: 'AUTH_FAILED', level: 'danger', backendId: 'drive-1', title: 'Google Drive needs re-authorization',
      body: 'Sign in again to resume backups.', dismissible: false, createdEpoch: 1,
    }]);
    await setPrimarySync(true);
    await svc.runHealthCheck(noProbe);
    expect(await codes()).toEqual(['AUTH_FAILED']); // theirs is the push path's to clear
    expect((svc as any).autoDetectBackend).toHaveBeenCalledTimes(1); // no ~35 s rclone shell-out at poll cadence
  });

  it('does not rewrite the warnings file when nothing changed', async () => {
    await setPrimarySync(true);
    const { svc } = makeService(false);
    await svc.runHealthCheck(noProbe);
    await svc.runHealthCheck(noProbe);
    const file = path.join(home, '.claude', '.sync-warnings.json');
    const written = { mtime: fs.statSync(file).mtimeMs, body: fs.readFileSync(file, 'utf8') };
    // settle: let the clock tick so a rewrite would show as a newer mtime
    await new Promise((r) => setTimeout(r, 20));
    await svc.runHealthCheck(noProbe);
    expect(fs.statSync(file).mtimeMs).toBe(written.mtime);
    expect(fs.readFileSync(file, 'utf8')).toBe(written.body); // createdEpoch not restamped
  });

  describe('how often it runs', () => {
    /** Stubs the check itself (counting calls) so only the schedule is under test. */
    function scheduled(configured: boolean) {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
      const { svc, net } = makeService();
      vi.spyOn(svc as any, 'isPrimarySyncEnabled').mockReturnValue(configured);
      // Real file I/O, which fake timers cannot advance.
      vi.spyOn(svc as any, 'getSyncEnabledBackends').mockResolvedValue([]);
      const check = vi.spyOn(svc, 'runHealthCheck').mockResolvedValue([]);
      return { svc, net, check, setConfigured: (v: boolean) => (svc as any).isPrimarySyncEnabled.mockReturnValue(v) };
    }

    it('runs at launch, then every five minutes only while someone is looking, and stops when the service stops', async () => {
      const { svc, check } = scheduled(true);
      let looking = true;
      svc.setHealthCheckGate(() => looking);
      await svc.start();
      expect(check).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(4 * 60_000);
      expect(check).toHaveBeenCalledTimes(1); // not every minute
      await vi.advanceTimersByTimeAsync(60_000);
      expect(check).toHaveBeenCalledTimes(2);
      expect(check).toHaveBeenLastCalledWith({ probeBackends: false });

      looking = false; // window hidden, no phone
      await vi.advanceTimersByTimeAsync(3 * FIVE_MIN);
      expect(check).toHaveBeenCalledTimes(2);
      looking = true;
      await vi.advanceTimersByTimeAsync(FIVE_MIN);
      expect(check).toHaveBeenCalledTimes(3);

      svc.stop();
      await vi.advanceTimersByTimeAsync(3 * FIVE_MIN);
      expect(check).toHaveBeenCalledTimes(3);
      await Promise.allSettled(check.mock.results.map((r) => r.value));
    });

    it('a check still running when the service stops does not schedule another', async () => {
      const { svc, check } = scheduled(true);
      await svc.start();
      let finish!: () => void;
      check.mockImplementationOnce(() => new Promise((r) => { finish = () => r([]); }));
      await vi.advanceTimersByTimeAsync(FIVE_MIN); // the tick fires and the check is now in flight
      expect(check).toHaveBeenCalledTimes(2);
      svc.stop();
      finish();
      // settle: nothing further may be scheduled after the in-flight check ends
      await vi.advanceTimersByTimeAsync(3 * FIVE_MIN);
      expect(check).toHaveBeenCalledTimes(2);
    });

    it('notices sync being switched on or off mid-session: one last check after off, nothing while nothing is configured', async () => {
      const { svc, check, setConfigured } = scheduled(true);
      let looking = true;
      svc.setHealthCheckGate(() => looking);
      await svc.start();
      setConfigured(false);
      looking = false; // nobody looking on that tick: the switch-off must not be lost
      await vi.advanceTimersByTimeAsync(FIVE_MIN);
      expect(check).toHaveBeenCalledTimes(1);
      looking = true;
      await vi.advanceTimersByTimeAsync(FIVE_MIN);
      expect(check).toHaveBeenCalledTimes(2); // so a showing warning can clear and "not configured" can appear
      await vi.advanceTimersByTimeAsync(3 * FIVE_MIN);
      expect(check).toHaveBeenCalledTimes(2);
      setConfigured(true); // set up again: picked up by a plain file re-read, no network needed
      await vi.advanceTimersByTimeAsync(FIVE_MIN);
      expect(check).toHaveBeenCalledTimes(3);
      svc.stop();
    });

    it('after a failed internet check the next one comes in a minute so "No internet" lands quickly; a good one returns to five minutes', async () => {
      // The REAL check runs here (it writes the warnings file), so wait on the file and on the next timer.
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
      const { svc, net } = makeService();
      vi.spyOn(svc as any, 'isPrimarySyncEnabled').mockReturnValue(true);
      // The saved-backups read is real file I/O, which fake timers cannot advance.
      vi.spyOn(svc as any, 'getSyncEnabledBackends').mockResolvedValue([]);
      const probe = (svc as any).probeInternet as ReturnType<typeof vi.fn>;
      const advance = async (ms: number) => {
        await vi.waitFor(() => expect((svc as any).healthTimer).not.toBeNull());
        await vi.advanceTimersByTimeAsync(ms);
      };
      const probes = (n: number) => vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(n));

      await svc.start();
      expect(probe).toHaveBeenCalledTimes(1);
      net.online = false;
      await advance(FIVE_MIN);
      await probes(2); // strike one, on the healthy cadence
      expect(await codes()).not.toContain('OFFLINE');
      await advance(60_000);
      await probes(3); // strike two, a minute later
      await vi.waitFor(async () => expect(await codes()).toContain('OFFLINE'));
      await advance(60_000);
      await probes(4); // still every minute while offline
      net.online = true;
      await advance(60_000);
      await probes(5);
      await vi.waitFor(async () => expect(await codes()).not.toContain('OFFLINE'));
      await advance(4 * 60_000);
      expect(probe).toHaveBeenCalledTimes(5); // back to five minutes
      await advance(60_000);
      await probes(6);
      svc.stop();
      await Promise.allSettled(probe.mock.results.map((r: any) => r.value));
    });
  });

  it('a backup cycle with only GitHub backups copies nothing, so it stamps no "last backup" and no sync marker', async () => {
    const svc = new SyncService(home);
    vi.spyOn(svc as any, 'getBackendInstances').mockReturnValue([{ id: 'gh-1', type: 'github', syncEnabled: true, label: 'GitHub', config: {} }]);
    expect(await svc.push({ force: true })).toEqual(NO_PUSH);
    expect(await svc.push({ backendId: 'gh-1' })).toEqual(NO_PUSH); // "Upload now" on that one backup too
    expect(fs.existsSync(path.join(home, '.claude', 'backup-meta.json'))).toBe(false);
    expect(fs.existsSync(path.join(toolkitState, '.sync-marker'))).toBe(false);
  });

  // WHY: a failing Drive/iCloud cycle must not refresh the global marker, or the "Extra backups are stale" warning
  // (which reads the marker's age) could never fire.
  it('the sync marker only moves on a successful backup: a cycle that reports errors or throws leaves it alone', async () => {
    const marker = path.join(toolkitState, '.sync-marker');
    const run = async (driveResult: () => Promise<number>) => {
      const svc = new SyncService(home);
      vi.spyOn(svc as any, 'getBackendInstances').mockReturnValue([{ id: 'd-1', type: 'drive', syncEnabled: true, label: 'Drive', config: {} }]);
      vi.spyOn(svc as any, 'pushDrive').mockImplementation(driveResult);
      await svc.push({ force: true });
    };
    await run(async () => 1);
    expect(fs.existsSync(marker)).toBe(false);
    await run(async () => { throw new Error('token expired'); });
    expect(fs.existsSync(marker)).toBe(false);
    await run(async () => 0);
    expect(fs.existsSync(marker)).toBe(true);
  });
});
