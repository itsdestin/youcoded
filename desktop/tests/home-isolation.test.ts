// The whole suite runs in a throwaway HOME and temp folder, one of each per run (vitest.config.ts,
// global-setup.ts). Without it a test can edit the running app's ~/.claude, or fill a temp folder that is memory.
import { describe, it, expect } from 'vitest';
import os from 'os';
import path from 'path';
import fs from 'fs';

describe('test-suite home isolation', () => {
  it('home and temp are this run\'s own folders, not the real ones', () => {
    expect(os.homedir()).toBe(process.env.YOUCODED_TEST_HOME);
    // Windows reads USERPROFILE, everything else HOME.
    expect(process.env.HOME).toBe(os.homedir());
    expect(process.env.USERPROFILE).toBe(os.homedir());
    expect(process.env.YOUCODED_REAL_HOME).toBeTruthy();
    expect(os.homedir()).not.toBe(process.env.YOUCODED_REAL_HOME);
    // A fixed name is shared by every checkout, and one run then deletes another's folder.
    expect(path.basename(os.homedir())).toMatch(/-\d+$/);
    expect(path.basename(os.tmpdir())).toMatch(/^youcoded-vitest-tmp-\d+$/);
  });

  it('creates the sandbox Local AppData folder before native child processes start', () => {
    expect(fs.statSync(path.join(os.homedir(), 'AppData', 'Local')).isDirectory()).toBe(true);
  });

  it('writing ~/.claude state cannot escape the sandbox', () => {
    const probe = path.join(os.homedir(), '.claude', '.home-isolation-probe');
    fs.writeFileSync(probe, 'probe');
    try {
      expect(fs.existsSync(path.join(process.env.YOUCODED_REAL_HOME!, '.claude', '.home-isolation-probe'))).toBe(false);
    } finally {
      fs.rmSync(probe, { force: true });
    }
  });

  it('a run removes both folders when it ends, with whatever tests left inside', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'run-'));
    const real = { home: process.env.YOUCODED_TEST_HOME, tmp: process.env.YOUCODED_TEST_TMP };
    const home = path.join(root, 'home'); const tmp = path.join(root, 'tmp');
    // Never the live folders: setup() starts by deleting what it is pointed at.
    process.env.YOUCODED_TEST_HOME = home; process.env.YOUCODED_TEST_TMP = tmp;
    try {
      const { default: setup } = await import('./global-setup');
      const teardown = setup();
      expect(fs.existsSync(home) && fs.existsSync(tmp)).toBe(true);
      fs.mkdirSync(path.join(tmp, 'left-by-a-test'));
      expect(typeof teardown).toBe('function');
      teardown();
      expect(fs.readdirSync(root)).toEqual([]);
    } finally {
      process.env.YOUCODED_TEST_HOME = real.home; process.env.YOUCODED_TEST_TMP = real.tmp;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
