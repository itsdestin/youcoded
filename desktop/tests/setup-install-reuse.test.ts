// Pressing "Log in with Claude" again while Claude Code is installing, and what a setup save that dies half way leaves.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const dir = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'yc-setupsave-'));
  process.env.YOUCODED_TOOLKIT_STATE_DIR = dir;
  return { dir, ensure: vi.fn(), failWrites: false };
});
// The box stands in for the installer: no command is run and nothing is downloaded.
vi.mock('../src/main/claude-box', () => ({
  claudeBox: () => ({ ensure: h.ensure }), claudeBoxSetUp: async () => false, onClaudeBoxProgress: () => () => {},
}));
vi.mock('../src/main/analytics-service', () => ({ noteMilestone: () => {} }));
vi.mock('fs', async (orig) => {
  const real = (await orig()) as typeof fs;
  const writeFileSync = ((file: any, data: any, opts?: any) => {
    if (h.failWrites) { real.writeFileSync(file, String(data).slice(0, 5), opts); throw new Error('disk full'); }
    real.writeFileSync(file, data, opts);
  }) as typeof real.writeFileSync;
  return { ...real, default: { ...real, writeFileSync }, writeFileSync };
});

import { installClaude } from '../src/main/prerequisite-installer';
import { FirstRunManager } from '../src/main/first-run';

afterAll(() => fs.rmSync(h.dir, { recursive: true, force: true }));

describe('setup', () => {
  it('a second Claude Code install joins the one already running', async () => {
    let finish!: () => void;
    h.ensure.mockImplementation(() => new Promise<void>((done) => { finish = done; }));
    const first = installClaude();
    const second = installClaude();
    finish();
    expect(await first).toEqual({ success: true });
    expect(await second).toEqual({ success: true });
    expect(h.ensure).toHaveBeenCalledTimes(1);
    h.ensure.mockResolvedValue(undefined);
    await installClaude(); // a finished install is not remembered
    expect(h.ensure).toHaveBeenCalledTimes(2);
  });

  it('a save that dies half way leaves the last whole setup file, with its permissions', () => {
    const file = path.join(h.dir, 'first-run-state.json');
    const setup = new FirstRunManager();
    setup.forceStep('AUTHENTICATE');
    if (process.platform !== 'win32') fs.chmodSync(file, 0o600);
    h.failWrites = true;
    setup.forceStep('COMPLETE');
    h.failWrites = false;
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).currentStep).toBe('AUTHENTICATE');
    setup.forceStep('COMPLETE');
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).currentStep).toBe('COMPLETE');
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });
});
