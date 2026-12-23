import { expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const home = vi.hoisted(() => ({ dir: '' }));
vi.mock('os', async (orig) => {
  const real: any = await orig();
  const fake = { ...real, homedir: () => home.dir };
  return { ...fake, default: fake };
});
vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('chokidar', () => ({ default: { watch: () => ({ on: vi.fn(), close: vi.fn() }) } }));

it('lists good themes even when one entry is a dangling symlink', async () => {
  home.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'theme-list-'));
  const themes = path.join(home.dir, '.claude', 'wecoded-themes');
  fs.mkdirSync(path.join(themes, 'good'), { recursive: true });
  fs.writeFileSync(path.join(themes, 'good', 'manifest.json'), '{}');
  fs.symlinkSync(path.join(home.dir, 'missing'), path.join(themes, 'broken'));
  fs.writeFileSync(path.join(themes, 'flat.json'), '{}'); // the pre-folder theme shape: not listed, not moved
  const { listUserThemes } = await import('../src/main/theme-watcher');
  expect(listUserThemes()).toEqual(['good']);
  expect(fs.readFileSync(path.join(themes, 'flat.json'), 'utf8')).toBe('{}');
  fs.rmSync(home.dir, { recursive: true, force: true });
});

it('tells phones about a theme only once its folder is gone', async () => {
  home.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'theme-gone-'));
  const themes = path.join(home.dir, '.claude', 'wecoded-themes');
  fs.mkdirSync(path.join(themes, 'here'), { recursive: true });
  fs.writeFileSync(path.join(themes, 'here', 'manifest.json'), '{}');
  vi.resetModules();
  const changed: Array<(slug: string) => void> = [];
  vi.doMock('../src/main/theme-watcher', async (orig) => ({ ...(await orig() as object), startThemeWatcher: (cb: (slug: string) => void) => { changed.push(cb); return () => {}; } }));
  const { watchThemes } = await import('../src/main/ipc/appearance');
  const removed = vi.fn();
  watchThemes(removed);
  changed[0]('here');
  changed[0]('gone');
  await vi.waitFor(() => expect(removed).toHaveBeenCalledWith('gone'));
  expect(removed).toHaveBeenCalledTimes(1);
  vi.doUnmock('../src/main/theme-watcher');
  fs.rmSync(home.dir, { recursive: true, force: true });
});
