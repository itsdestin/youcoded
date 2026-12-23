import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { BrowserInstaller, type InstallState } from '../src/main/assistant-browser/browser-installer';

describe('BrowserInstaller cancel', () => {
  it('returns to idle (not failed) when the download is cancelled', async () => {
    const seen: InstallState[] = [];
    const inst = new BrowserInstaller({
      browsersDir: '/tmp/x',
      cliPath: '-e',
      execPath: process.execPath,
      onChange: (s) => seen.push(s),
    });
    // cliPath '-e' + args 'install chromium' would not hang; use a script via execPath args instead.
    inst.start();
    inst.cancel();
    await inst.whenSettled();
    expect(inst.current.phase).toBe('idle');
    expect(seen.some((s) => s.phase === 'failed')).toBe(false);
  });
});

describe('BrowserInstaller download', () => {
  it('asks for the one browser that is used, not the headless-only second one', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-install-args-'));
    try {
      const out = path.join(dir, 'args.json');
      const cli = path.join(dir, 'cli.js');
      fs.writeFileSync(cli, `require('fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(2)))`);
      const inst = new BrowserInstaller({ browsersDir: dir, cliPath: cli, execPath: process.execPath });
      inst.start();
      await inst.whenSettled();
      expect(JSON.parse(fs.readFileSync(out, 'utf8'))).toEqual(['install', 'chromium', '--no-shell']);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
