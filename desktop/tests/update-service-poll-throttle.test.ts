import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';

const m = vi.hoisted(() => ({ log: vi.fn(), gets: 0, mode: 'bad' as 'bad' | 'redirect-stall', redirectReq: null as any }));
vi.mock('electron', () => ({
  app: { isPackaged: true, getVersion: () => '1.0.0', getPath: () => '/tmp', getAppPath: () => '/unused', quit: vi.fn(), relaunch: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  shell: { openExternal: vi.fn() },
}));
vi.mock('../src/main/update-settings', () => ({ UpdateSettings: class {
  resolve() { return false; }
  async readAsync() { return { betaChannel: null, autoInstall: false }; }
  read() { return { betaChannel: null, autoInstall: false }; }
} }));
vi.mock('../src/main/logger', () => ({ log: m.log }));
vi.mock('../src/main/native-home', () => ({ NativeHome: class {} }));
vi.mock('../src/main/linux-install-kind', () => ({ linuxInstallKind: () => 'deb', primeLinuxInstallKind: async () => {} }));
vi.mock('https', () => ({ default: { get: (_u: string, _o: unknown, cb: (r: unknown) => void) => {
  m.gets++;
  const req: any = new EventEmitter();
  req.destroy = vi.fn();
  if (m.mode === 'redirect-stall' && m.gets === 1) {
    const res = Object.assign(new EventEmitter(), { statusCode: 302, headers: { location: 'https://x/y' } });
    queueMicrotask(() => cb(res));
  } else if (m.mode === 'redirect-stall') {
    m.redirectReq = req; // second hop never answers
  } else {
    // GitHub 502 HTML page: not JSON, so the check fails and never stamps the success time.
    const res = Object.assign(new EventEmitter(), { statusCode: 502 });
    queueMicrotask(() => { cb(res); res.emit('data', Buffer.from('<html>Bad gateway</html>')); res.emit('end'); });
  }
  return req;
} } }));

describe('update status poll throttle', () => {
  beforeEach(() => { vi.resetModules(); m.log.mockClear(); m.gets = 0; m.mode = 'bad'; vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('does not start a new release request on every status poll while checks keep failing', async () => {
    const s = (await import('../src/main/update-service')).getUpdateService();
    for (let i = 0; i < 6; i++) { s.getUpdateStatus(); await vi.advanceTimersByTimeAsync(10_000); }
    expect(m.gets).toBe(1);
    await vi.advanceTimersByTimeAsync(2 * 60 * 1000);
    s.getUpdateStatus();
    expect(m.gets).toBe(2);
  });

  it('writes a failing check to the log once, not on every retry (card #238)', async () => {
    const s = (await import('../src/main/update-service')).getUpdateService();
    await s.fetchLatestRelease();
    await s.fetchLatestRelease();
    expect(m.log.mock.calls.filter((c) => c[2] === 'release check failed')).toEqual([['WARN', 'update', 'release check failed', { current: '1.0.0', channel: 'stable', reason: 'HTTP 502' }]]);
  });

  it('gives up on a stalled redirect hop and closes its socket', async () => {
    m.mode = 'redirect-stall';
    const s = (await import('../src/main/update-service')).getUpdateService();
    const done = s.fetchLatestRelease();
    await vi.advanceTimersByTimeAsync(0);
    m.redirectReq.emit('timeout');
    await done;
    expect(m.redirectReq.destroy).toHaveBeenCalled();
  });
});
