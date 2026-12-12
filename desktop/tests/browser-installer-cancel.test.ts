import { describe, it, expect } from 'vitest';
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
