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
