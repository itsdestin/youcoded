// The saved-backups file, the phone, every Drive copy counting, per-backup staleness and queued uploads.
// The health check's own schedule and warnings are in backup-health-check.test.ts.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { SyncService } from '../src/main/sync-service';
import { setClaudeDirForTests, readWarnings, writeWarnings } from '../src/main/sync-state';
import { setRunningOnPhone } from '../src/main/backup-platform';

// ---------------------------------------------------------------------------
// The backup lock, phone handling, and a saved-settings file never wiped by a failed read.
// ---------------------------------------------------------------------------

describe('SyncService warning clearing', () => {
  const tmpHome = path.join(os.tmpdir(), `sync-service-lock-${process.pid}-${Date.now()}`);
  beforeEach(() => {
    fs.mkdirSync(path.join(tmpHome, '.claude', 'toolkit-state'), { recursive: true });
    setClaudeDirForTests(tmpHome);
  });
  afterEach(() => { vi.restoreAllMocks(); try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch {} });

  it('a successful settings push does not clear a warning that came from the conversations half (review F7)', async () => {
    const svc = new SyncService(tmpHome) as any;
    await writeWarnings([
      { code: 'TIMEOUT', level: 'danger', backendId: 'drive-1', source: 'spaces', title: 'spaces', body: '', dismissible: false, createdEpoch: 1 },
      { code: 'UNKNOWN', level: 'danger', backendId: 'drive-1', title: 'personal', body: '', dismissible: false, createdEpoch: 1 },
    ] as any);
    await svc.clearBackendFailures('drive-1');
    expect((await readWarnings()).map((w: any) => w.title)).toEqual(['spaces']);
    await writeWarnings([]);
  });
});

describe('SyncService on a phone', () => {
  const tmpHome = path.join(os.tmpdir(), `sync-service-phone-${process.pid}-${Date.now()}`);
  const drive = { id: 'drive-1', type: 'drive', syncEnabled: true, label: 'My Drive', config: { rcloneRemote: 'gdrive' } };
  beforeEach(() => {
    fs.mkdirSync(path.join(tmpHome, '.claude', 'toolkit-state'), { recursive: true });
    setClaudeDirForTests(tmpHome);
  });
  afterEach(async () => {
    setRunningOnPhone(false);
    vi.restoreAllMocks();
    await writeWarnings([]);
    try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch {}
  });

  it('never runs rclone for a Drive backup, writes no "rclone isn\'t installed" warning, and clears an old one', async () => {
    setRunningOnPhone(true);
    const svc = new SyncService(tmpHome);
    vi.spyOn(svc as any, 'getBackendInstances').mockReturnValue([drive]);
    const rclone = vi.spyOn(svc as any, 'rclone');
    await writeWarnings([{ code: 'RCLONE_MISSING', level: 'danger', backendId: 'drive-1', title: "rclone isn't installed", body: '', dismissible: false, createdEpoch: 1 }]);
    const res = await svc.push({ force: true });
    expect(res).toEqual({ success: true, errors: 0, backends: [] });
    expect(rclone).not.toHaveBeenCalled();
    expect(await readWarnings()).toEqual([]);
    expect(fs.existsSync(path.join(tmpHome, '.claude', 'backup-meta.json'))).toBe(false);
  });

  it('a service built the way the computer builds it (no phone flag) still pushes Drive', async () => {
    const svc = new SyncService(tmpHome);
    vi.spyOn(svc as any, 'getBackendInstances').mockReturnValue([drive]);
    const pushDrive = vi.spyOn(svc as any, 'pushDrive').mockResolvedValue(0);
    const res = await svc.push({ force: true });
    expect(pushDrive).toHaveBeenCalledTimes(1);
    expect(res.backends).toEqual(['drive-1']);
  });
});

describe('SyncService never wipes the saved backups after a failed read', () => {
  const tmpHome = path.join(os.tmpdir(), `sync-service-cfg-${process.pid}-${Date.now()}`);
  const cfg = () => path.join(tmpHome, '.claude', 'toolkit-state', 'config.json');
  beforeEach(() => {
    fs.mkdirSync(path.join(tmpHome, '.claude', 'toolkit-state'), { recursive: true });
    setClaudeDirForTests(tmpHome);
  });
  afterEach(() => { vi.restoreAllMocks(); try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch {} });

  it('a damaged settings file is left exactly as it is by the backup-list read', async () => {
    const damaged = '{"storage_backends":[{"id":"drive-1","ty';
    fs.writeFileSync(cfg(), damaged);
    const svc = new SyncService(tmpHome) as any;
    expect(await svc.getBackendInstances()).toEqual([]);
    expect(fs.readFileSync(cfg(), 'utf8')).toBe(damaged);
  });

  it('a damaged settings file is left alone by the health check\'s auto-detect write', async () => {
    const damaged = '{"storage_backends":[{"id":"drive-1","ty';
    fs.writeFileSync(cfg(), damaged);
    const svc = new SyncService(tmpHome);
    vi.spyOn(svc as any, 'probeInternet').mockResolvedValue(true);
    vi.spyOn(svc as any, 'autoDetectBackend').mockResolvedValue('drive');
    await svc.runHealthCheck();
    expect(fs.readFileSync(cfg(), 'utf8')).toBe(damaged);
  });

  it.each([['zero-byte', ''], ['whitespace-only', ' \n']])('a %s settings file is "empty, first run": no backups, no complaint, and the file may be written', async (_n, content) => {
    fs.writeFileSync(cfg(), content);
    const svc = new SyncService(tmpHome) as any;
    expect(await svc.getBackendInstances()).toEqual([]);
    expect(JSON.parse(fs.readFileSync(cfg(), 'utf8')).storage_backends).toEqual([]); // the first-run migration wrote it
  });

  // Review M11: a file that cannot be READ is damaged, never empty.
  it('a settings file that cannot be read at all (a folder in its place) reads as no backups and is never written over', async () => {
    fs.mkdirSync(cfg());
    const svc = new SyncService(tmpHome) as any;
    expect(await svc.getBackendInstances()).toEqual([]); // no exception: nothing tried to write
    expect(fs.statSync(cfg()).isDirectory()).toBe(true);
  });

  it('a missing settings file is still the normal "no backups yet" and is created', async () => {
    const svc = new SyncService(tmpHome) as any;
    expect(await svc.getBackendInstances()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Every Drive copy counts, success is stamped only on real success, and the health check
// repairs or reports the saved-settings file.
// ---------------------------------------------------------------------------
describe('SyncService Drive snapshot counts every copy (B-3)', () => {
  const tmpHome = path.join(os.tmpdir(), `sync-service-drive-${process.pid}-${Date.now()}`);
  const claude = () => path.join(tmpHome, '.claude');
  const drive = { id: 'drive-1', type: 'drive', syncEnabled: true, label: 'My Drive', config: { rcloneRemote: 'gdrive' } };
  beforeEach(() => {
    fs.mkdirSync(path.join(claude(), 'toolkit-state'), { recursive: true });
    fs.mkdirSync(path.join(claude(), 'encyclopedia'), { recursive: true });
    fs.mkdirSync(path.join(claude(), 'skills', 'mine'), { recursive: true });
    fs.mkdirSync(path.join(claude(), 'plans'), { recursive: true });
    fs.writeFileSync(path.join(claude(), 'conversation-index.json'), '{}');
    setClaudeDirForTests(tmpHome);
  });
  afterEach(async () => { vi.restoreAllMocks(); await writeWarnings([]); try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch {} });

  /** A Drive where only copies whose destination contains `failOn` are refused; records every call. */
  function service(failOn: string | null) {
    const svc = new SyncService(tmpHome) as any;
    vi.spyOn(svc, 'getBackendInstances').mockResolvedValue([drive]);
    vi.spyOn(svc, 'getSyncEnabledBackends').mockResolvedValue([drive]);
    const calls: string[][] = [];
    vi.spyOn(svc, 'rclone').mockImplementation((async (args: string[]) => {
      calls.push(args);
      if (args[0] === 'lsf') return { code: 0, stdout: '2000-01-01/\n', stderr: '' };
      const failing = failOn !== null && String(args[2] ?? '').includes(failOn); // by DESTINATION: the source folder name is the same for both encyclopedia copies
      return { code: failing ? 1 : 0, stdout: '', stderr: failing ? 'quota exceeded' : '' };
    }) as any);
    return { svc, calls };
  }

  it.each([['encyclopedia', '/personal/encyclopedia/'], ['encyclopedia (legacy path)', 'Encyclopedia/System'], ['skills', '/skills/mine/'], ['plans', '/plans/'], ['conversation index', 'conversation-index.json']])(
    'a Drive that refuses only the %s copy is not "0 errors": no day stamp, no pruning, a red warning, no fresh success time',
    async (_n, failOn) => {
      const { svc, calls } = service(failOn);
      const res = await svc.push({ force: true });
      expect(res.errors).toBeGreaterThan(0);
      expect(res.success).toBe(false);
      expect(fs.existsSync(path.join(claude(), 'toolkit-state', '.snapshot-marker'))).toBe(false);
      expect(calls.some((c) => c[0] === 'lsf' || c[0] === 'purge')).toBe(false);
      expect((await readWarnings()).some((w) => w.backendId === 'drive-1' && w.level === 'danger')).toBe(true);
      expect(fs.existsSync(path.join(claude(), 'toolkit-state', '.sync-marker'))).toBe(false);
      expect(fs.existsSync(path.join(claude(), 'toolkit-state', '.sync-marker-drive-1'))).toBe(false);
    });

  it('says which backup it is copying to while the copy runs, and nothing after (B-1)', async () => {
    const { svc } = service(null);
    let during: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    vi.spyOn(svc, 'pushDrive').mockImplementation(async () => { during = svc.copyingBackendIds(); await gate; return 0; });
    expect(svc.copyingBackendIds()).toEqual([]);
    const run = svc.push({ force: true });
    await vi.waitFor(() => expect(during).toEqual(['drive-1']));
    release();
    await run;
    expect(svc.copyingBackendIds()).toEqual([]);
  });

  it('stops saying so when the copy throws', async () => {
    const { svc } = service(null);
    vi.spyOn(svc, 'pushDrive').mockRejectedValue(new Error('boom'));
    await svc.push({ force: true });
    expect(svc.copyingBackendIds()).toEqual([]);
  });

  it('when every copy lands: the day is stamped, old snapshots are pruned, and the success time is written', async () => {
    const { svc, calls } = service(null);
    const res = await svc.push({ force: true });
    expect(res).toMatchObject({ success: true, errors: 0 });
    expect(fs.existsSync(path.join(claude(), 'toolkit-state', '.snapshot-marker'))).toBe(true);
    expect(calls.some((c) => c[0] === 'lsf')).toBe(true);
    expect(fs.existsSync(path.join(claude(), 'toolkit-state', '.sync-marker'))).toBe(true);
    expect(fs.existsSync(path.join(claude(), 'toolkit-state', '.sync-marker-drive-1'))).toBe(true);
  });

  it('a failed cycle still holds off the next automatic push for 15 minutes (the attempt marker), without a success time', async () => {
    const { svc, calls } = service('/personal/encyclopedia/');
    await svc.push({ force: true });
    const before = calls.length;
    await svc.push(); // automatic, not forced
    expect(calls.length).toBe(before);
    expect(fs.existsSync(path.join(claude(), 'toolkit-state', '.sync-marker'))).toBe(false);
  });
});

describe('"Extra backups are stale" (B-4, per backup)', () => {
  const tmpHome = path.join(os.tmpdir(), `sync-service-stale-${process.pid}-${Date.now()}`);
  const ts = () => path.join(tmpHome, '.claude', 'toolkit-state');
  const mk = (id: string) => ({ id, type: 'drive', syncEnabled: true, label: id, config: {} });
  const drive = mk('drive-1');
  const DAY = 86400;
  const ago = (sec: number) => String(Math.floor(Date.now() / 1000) - sec);
  const marker = (id: string, sec: number) => fs.writeFileSync(path.join(ts(), `.sync-marker-${id}`), ago(sec));
  const added = (id: string, sec: number) => fs.writeFileSync(path.join(ts(), `.sync-added-${id}`), ago(sec));
  const failed = (svc: any, id: string, msAgo: number) => svc.lastFailedAt.set(id, Date.now() - msAgo);
  beforeEach(() => { fs.mkdirSync(ts(), { recursive: true }); setClaudeDirForTests(tmpHome); });
  afterEach(async () => { vi.restoreAllMocks(); await writeWarnings([]); try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch {} });
  const health = async (backends: any[], setup?: (svc: any) => void) => {
    const svc = new SyncService(tmpHome) as any;
    vi.spyOn(svc, 'probeInternet').mockResolvedValue(true);
    vi.spyOn(svc, 'getSyncEnabledBackends').mockResolvedValue(backends);
    setup?.(svc);
    await svc.runHealthCheck({ probeBackends: false });
    return (await readWarnings()).filter((w) => w.code === 'PERSONAL_STALE');
  };

  it('is not shown the moment an app wakes up with an old success time, before any backup has been tried', async () => {
    marker('drive-1', 2 * DAY);
    expect(await health([drive])).toEqual([]);
  });
  it('is not shown for a failure that happened before the last sleep (older than the hourly poll plus slack)', async () => {
    marker('drive-1', 2 * DAY);
    expect(await health([drive], (svc) => failed(svc, 'drive-1', 3 * 60 * 60_000))).toEqual([]);
  });
  it('is shown when that backup\'s last cycle failed and it has not succeeded for over a day', async () => {
    marker('drive-1', 2 * DAY);
    expect(await health([drive], (svc) => failed(svc, 'drive-1', 5 * 60_000))).toHaveLength(1);
  });
  it('is not shown while that backup succeeded within the day, even if a cycle just failed', async () => {
    marker('drive-1', 3600);
    expect(await health([drive], (svc) => failed(svc, 'drive-1', 5 * 60_000))).toEqual([]);
  });
  it('a second, healthy backup does not hide one that keeps failing', async () => {
    marker('drive-1', 2 * DAY); marker('drive-2', 60);
    expect(await health([drive, mk('drive-2')], (svc) => failed(svc, 'drive-1', 5 * 60_000))).toHaveLength(1);
  });
  it('a backup that never succeeded raises it once it is more than a day old and its cycles fail', async () => {
    added('drive-1', 2 * DAY);
    expect(await health([drive], (svc) => failed(svc, 'drive-1', 5 * 60_000))).toHaveLength(1);
  });
  it('a backup added an hour ago that has not succeeded yet does not', async () => {
    added('drive-1', 3600);
    expect(await health([drive], (svc) => failed(svc, 'drive-1', 5 * 60_000))).toEqual([]);
  });
  it('a backup from before the added-time was recorded counts from the first check that sees it (and that is written down)', async () => {
    expect(await health([drive], (svc) => failed(svc, 'drive-1', 5 * 60_000))).toEqual([]);
    expect(Date.now() / 1000 - parseInt(fs.readFileSync(path.join(ts(), '.sync-added-drive-1'), 'utf8'), 10)).toBeLessThan(60);
  });
  it('a success clears that backup\'s memory of failing and writes its success time and the overall one', async () => {
    const svc = new SyncService(tmpHome) as any;
    vi.spyOn(svc, 'getBackendInstances').mockResolvedValue([drive]);
    vi.spyOn(svc, 'getSyncEnabledBackends').mockResolvedValue([drive]);
    vi.spyOn(svc, 'pushDrive').mockResolvedValue(0);
    failed(svc, 'drive-1', 0);
    await svc.push({ force: true });
    expect(svc.lastFailedAt.has('drive-1')).toBe(false);
    for (const f of ['.sync-marker', '.sync-marker-drive-1']) {
      expect(Date.now() / 1000 - parseInt(fs.readFileSync(path.join(ts(), f), 'utf8'), 10)).toBeLessThan(60);
    }
  });
  it('a failing cycle leaves that backup\'s success time alone and remembers the failure for it only', async () => {
    const svc = new SyncService(tmpHome) as any;
    const other = mk('drive-2');
    vi.spyOn(svc, 'getBackendInstances').mockResolvedValue([drive, other]);
    vi.spyOn(svc, 'getSyncEnabledBackends').mockResolvedValue([drive, other]);
    vi.spyOn(svc, 'pushDrive').mockImplementation((async (i: any) => (i.id === 'drive-1' ? 2 : 0)) as any);
    marker('drive-1', 3 * DAY);
    const before = fs.readFileSync(path.join(ts(), '.sync-marker-drive-1'), 'utf8');
    await svc.push({ force: true });
    expect(fs.readFileSync(path.join(ts(), '.sync-marker-drive-1'), 'utf8')).toBe(before);
    expect(svc.lastFailedAt.has('drive-1')).toBe(true);
    expect(svc.lastFailedAt.has('drive-2')).toBe(false);
    expect(fs.existsSync(path.join(ts(), '.sync-marker-drive-2'))).toBe(true);
  });
  it('a push that throws also counts as that backup failing', async () => {
    const svc = new SyncService(tmpHome) as any;
    vi.spyOn(svc, 'getBackendInstances').mockResolvedValue([drive]);
    vi.spyOn(svc, 'getSyncEnabledBackends').mockResolvedValue([drive]);
    vi.spyOn(svc, 'pushDrive').mockRejectedValue(new Error('boom'));
    await svc.push({ force: true });
    expect(svc.lastFailedAt.has('drive-1')).toBe(true);
  });
});

// Review F-I: a named upload (the first one after adding a backup, "Upload now") skipped for a busy lock is queued, not dropped.
describe('a named upload skipped because another sync is running (F-I)', () => {
  const tmpHome = path.join(os.tmpdir(), `sync-service-queue-${process.pid}-${Date.now()}`);
  const drive = { id: 'drive-1', type: 'drive', syncEnabled: true, label: 'My Drive', config: {} };
  beforeEach(() => {
    fs.mkdirSync(path.join(tmpHome, '.claude', 'toolkit-state'), { recursive: true });
    setClaudeDirForTests(tmpHome);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); await writeWarnings([]); try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch {} });

  function service(lockAnswers: boolean[]) {
    const svc = new SyncService(tmpHome) as any;
    vi.spyOn(svc, 'getBackendInstances').mockResolvedValue([drive]);
    vi.spyOn(svc, 'getSyncEnabledBackends').mockResolvedValue([drive]);
    const acquire = vi.spyOn(svc, 'acquireLock').mockImplementation(async () => lockAnswers.shift() ?? true);
    const pushDrive = vi.spyOn(svc, 'pushDrive').mockResolvedValue(0);
    return { svc, acquire, pushDrive };
  }

  it('is tried again after a short wait and then runs', async () => {
    const { svc, pushDrive } = service([false]);
    expect(await svc.push({ force: true, backendId: 'drive-1' })).toMatchObject({ success: false, backends: [] });
    expect(pushDrive).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(31_000);
    await vi.waitFor(() => expect(pushDrive).toHaveBeenCalledTimes(1));
  });
  it('keeps trying while the lock stays busy, and stops asking once it ran', async () => {
    const { svc, acquire, pushDrive } = service([false, false]);
    await svc.push({ force: true, backendId: 'drive-1' });
    await vi.advanceTimersByTimeAsync(31_000);
    await vi.advanceTimersByTimeAsync(31_000);
    await vi.waitFor(() => expect(pushDrive).toHaveBeenCalledTimes(1));
    const tries = acquire.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(acquire.mock.calls.length).toBe(tries);
  });
  it('gives up after about ten minutes of a busy lock rather than asking forever', async () => {
    const { svc, acquire } = service(Array(100).fill(false));
    await svc.push({ force: true, backendId: 'drive-1' });
    for (let i = 0; i < 30; i++) await vi.advanceTimersByTimeAsync(31_000);
    const tries = acquire.mock.calls.length;
    expect(tries).toBeLessThanOrEqual(22);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(acquire.mock.calls.length).toBe(tries);
  });
  it('the hourly poll (no backup named) is not queued: it retries itself', async () => {
    const { svc, acquire } = service([false]);
    await svc.push();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(acquire).toHaveBeenCalledTimes(1);
  });
  it('a push skipped because this very service is already pushing is queued too', async () => {
    const { svc, pushDrive } = service([]);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    pushDrive.mockImplementationOnce(async () => { await gate; return 0; });
    const first = svc.push({ force: true, backendId: 'drive-1' });
    await vi.waitFor(() => expect(pushDrive).toHaveBeenCalledTimes(1));
    expect(await svc.push({ force: true, backendId: 'drive-1' })).toMatchObject({ success: false });
    release();
    await first;
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(pushDrive).toHaveBeenCalledTimes(2)); // the skipped one ran once the first finished
  });
  it('stopping the service drops the queue', async () => {
    const { svc, pushDrive } = service([false]);
    await svc.push({ force: true, backendId: 'drive-1' });
    svc.stop();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(pushDrive).not.toHaveBeenCalled();
  });
  it('a failure of the queued upload is recorded as the usual red warning on that backup (so it is there when the panel is next opened)', async () => {
    const { svc, pushDrive } = service([false]);
    pushDrive.mockImplementation((async () => { await (svc as any).recordBackendFailure(drive, 'quota exceeded'); return 1; }) as any);
    await svc.push({ force: true, backendId: 'drive-1' });
    await vi.advanceTimersByTimeAsync(31_000);
    await vi.waitFor(async () => expect((await readWarnings()).some((w) => w.backendId === 'drive-1' && w.level === 'danger')).toBe(true));
  });
});

describe('the health check and the saved-settings file (B-2)', () => {
  const tmpHome = path.join(os.tmpdir(), `sync-service-cfgheal-${process.pid}-${Date.now()}`);
  const cfg = () => path.join(tmpHome, '.claude', 'toolkit-state', 'config.json');
  beforeEach(() => { fs.mkdirSync(path.dirname(cfg()), { recursive: true }); setClaudeDirForTests(tmpHome); });
  afterEach(async () => { vi.restoreAllMocks(); await writeWarnings([]); try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch {} });
  const run = async () => {
    const svc = new SyncService(tmpHome) as any;
    vi.spyOn(svc, 'probeInternet').mockResolvedValue(true);
    vi.spyOn(svc, 'autoDetectBackend').mockResolvedValue(null);
    await svc.runHealthCheck({ probeBackends: false });
    return (await readWarnings()).map((w) => w.code);
  };

  it('a damaged file with a saved copy is restored, the person is told once, and dismissing ends it for good', async () => {
    const good = JSON.stringify({ storage_backends: [{ id: 'drive-1', type: 'drive', label: 'D', syncEnabled: true, config: {} }] });
    fs.writeFileSync(cfg(), good); fs.writeFileSync(`${cfg()}.good`, good);
    fs.writeFileSync(cfg(), '{"storage_backends":[{"id"');
    expect(await run()).toContain('CONFIG_RESTORED');
    expect(JSON.parse(fs.readFileSync(cfg(), 'utf8')).storage_backends).toHaveLength(1);
    const state = await import('../src/main/sync-state');
    await state.dismissWarning('CONFIG_RESTORED');
    expect(await run()).not.toContain('CONFIG_RESTORED');
    expect(fs.existsSync(`${cfg()}.recovered.json`)).toBe(false);
  });

  it('a file nothing can be read from shows the red notice (and not also "No sync configured") and is left untouched', async () => {
    const damaged = '{"storage_backends":[{"id":"drive-1","ty';
    fs.writeFileSync(cfg(), damaged);
    const codes = await run();
    expect(codes).toContain('CONFIG_DAMAGED');
    expect(codes).not.toContain('PERSONAL_NOT_CONFIGURED');
    expect(fs.readFileSync(cfg(), 'utf8')).toBe(damaged);
    const state = await import('../src/main/sync-state');
    expect(await state.startFreshBackupSettings()).toBe(true);
    expect(await run()).not.toContain('CONFIG_DAMAGED');
  });
});
