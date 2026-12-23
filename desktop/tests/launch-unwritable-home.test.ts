// Disk full or a read-only home at launch: the writes made while starting must not stop the app.
import fs from 'fs';
import { describe, it, expect, vi, afterEach } from 'vitest';

const full = () => { throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); };
const dialog = vi.hoisted(() => ({ showMessageBox: vi.fn(async () => ({ response: 0 })) }));
const app = vi.hoisted(() => ({ exit: vi.fn() }));
vi.mock('electron', () => ({ dialog, app, BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('chokidar', () => ({ default: { watch: () => ({ on: vi.fn(), close: vi.fn() }) } }));

afterEach(() => { vi.restoreAllMocks(); dialog.showMessageBox.mockClear(); app.exit.mockClear(); });

describe('launch on a full or read-only disk', () => {
  it('the skill services start', async () => {
    const { LocalSkillProvider } = await import('../src/main/skill-provider');
    vi.spyOn(fs, 'existsSync').mockReturnValue(false);
    vi.spyOn(fs, 'mkdirSync').mockImplementation(full as never);
    const provider = new LocalSkillProvider();
    vi.spyOn(provider.configStore, 'migrate').mockImplementation(full as never);
    expect(() => provider.ensureMigrated()).not.toThrow();
  });

  it('the integrations list is built', async () => {
    const { IntegrationInstaller } = await import('../src/main/integration-installer');
    vi.spyOn(fs, 'existsSync').mockReturnValue(false);
    vi.spyOn(fs, 'mkdirSync').mockImplementation(full as never);
    expect(() => new IntegrationInstaller()).not.toThrow();
  });

  it('the theme watcher starts', async () => {
    const { startThemeWatcher } = await import('../src/main/theme-watcher');
    vi.spyOn(fs, 'mkdirSync').mockImplementation(full as never);
    let stop: (() => void) | undefined;
    expect(() => { stop = startThemeWatcher(); }).not.toThrow();
    stop?.();
  });

  it('a launch that fails before the window is built says why, then quits', async () => {
    const { reportLaunchFailure } = await import('../src/main/launch-failure');
    await reportLaunchFailure(new Error('EROFS: read-only file system'), false);
    expect(dialog.showMessageBox).toHaveBeenCalledWith(expect.objectContaining({
      message: "YouCoded couldn't start", detail: 'EROFS: read-only file system', buttons: ['Quit'],
    }));
    expect(app.exit).toHaveBeenCalledWith(1);
  });

  it('a failure after the window is built leaves the app running', async () => {
    const { reportLaunchFailure } = await import('../src/main/launch-failure');
    await reportLaunchFailure(new Error('a later step failed'), true);
    expect(dialog.showMessageBox).not.toHaveBeenCalled();
    expect(app.exit).not.toHaveBeenCalled();
  });
});
