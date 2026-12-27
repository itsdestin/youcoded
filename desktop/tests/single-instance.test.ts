// One copy of the app per profile: a second click must hand over to the running app, never start a second one.
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const electron = vi.hoisted(() => {
  const state = { userData: '/built/youcoded', locked: false, lockedAt: '', name: 'YouCoded' };
  return {
    state,
    app: {
      getPath: (k: string) => (k === 'appData' ? '/appdata' : state.userData),
      setPath: (_k: string, v: string) => { state.userData = v; },
      setName: (n: string) => { state.name = n; },
      requestSingleInstanceLock: () => { state.lockedAt = state.userData; return !state.locked; },
      whenReady: () => Promise.resolve(),
      quit: vi.fn(),
    },
    dialog: { showErrorBox: vi.fn() },
  };
});
vi.mock('electron', () => ({ app: electron.app, dialog: electron.dialog }));

import { claimInstance, builtAppUserData, quitSecondCopy, handleSecondLaunch } from '../src/main/single-instance';

beforeEach(() => {
  Object.assign(electron.state, { userData: '/built/youcoded', locked: false, lockedAt: '', name: 'YouCoded' });
  electron.app.quit.mockClear();
  electron.dialog.showErrorBox.mockClear();
});
afterEach(() => vi.unstubAllEnvs());

describe('claiming the instance', () => {
  it('takes the lock for the built app', () => {
    vi.stubEnv('YOUCODED_PROFILE', '');
    expect(claimInstance()).toBe(true);
    expect(electron.state.lockedAt).toBe('/built/youcoded');
  });
  it('moves a dev profile to its own folder BEFORE locking, so it runs beside the built app', () => {
    vi.stubEnv('YOUCODED_PROFILE', 'dev');
    claimInstance();
    expect(electron.state.lockedAt).toBe(path.join('/appdata', 'youcoded-dev'));
    expect(electron.state.name).toBe('YouCoded Dev');
    expect(builtAppUserData()).toBe('/built/youcoded');
  });
  it('refuses a second copy', () => {
    vi.stubEnv('YOUCODED_PROFILE', '');
    electron.state.locked = true;
    expect(claimInstance()).toBe(false);
  });
  it('never blocks the installer launch check, which runs beside whatever is open', () => {
    vi.stubEnv('YOUCODED_SMOKE_TEST', '1');
    electron.state.locked = true;
    expect(claimInstance()).toBe(true);
  });
});

describe('the second copy', () => {
  it('quits without a word when its folder is writable', async () => {
    electron.state.userData = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-single-'));
    await quitSecondCopy();
    expect(electron.dialog.showErrorBox).not.toHaveBeenCalled();
    expect(electron.app.quit).toHaveBeenCalled();
    expect(fs.readdirSync(electron.state.userData)).toEqual([]);
  });
  it('says why when the lock could not be written, instead of doing nothing', async () => {
    electron.state.userData = path.join(os.tmpdir(), 'yc-no-such-folder', 'gone');
    await quitSecondCopy();
    expect(electron.dialog.showErrorBox).toHaveBeenCalledWith("YouCoded couldn't start", expect.stringContaining('ENOENT'));
    expect(electron.app.quit).toHaveBeenCalled();
  });
});

describe('a second launch arriving at the running copy', () => {
  const win = () => ({ isMinimized: () => true, restore: vi.fn(), show: vi.fn(), focus: vi.fn() });
  it('brings the open window forward', () => {
    const w = win();
    const reopenAfterExit = vi.fn();
    handleSecondLaunch({ closing: () => false, reopenAfterExit, window: () => w });
    expect(w.restore).toHaveBeenCalled();
    expect(w.show).toHaveBeenCalled();
    expect(w.focus).toHaveBeenCalled();
    expect(reopenAfterExit).not.toHaveBeenCalled();
  });
  it('reopens once this copy is gone, when the click lands while it is closing', () => {
    const reopenAfterExit = vi.fn();
    handleSecondLaunch({ closing: () => true, reopenAfterExit, window: () => null });
    expect(reopenAfterExit).toHaveBeenCalled();
  });
  it('opens a window when the app runs on without one (the super-host after its window was closed)', () => {
    const open = vi.fn();
    handleSecondLaunch({ closing: () => false, reopenAfterExit: vi.fn(), window: () => null, openIfRunningWithoutWindow: open });
    expect(open).toHaveBeenCalled();
  });
  it('does nothing while the first window is still on its way', () => {
    expect(() => handleSecondLaunch({ closing: () => false, reopenAfterExit: vi.fn(), window: () => null })).not.toThrow();
  });
});
