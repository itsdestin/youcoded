// Setup on an iPhone (Claude Code runs in "the box", claude-box.ts): a fresh install's box downloads Claude Code
// (about 110 MB) as it starts. Setup starts that download in the background and moves on, instead of holding its
// check until the download ends; nothing asks the box a question during setup's checks.
import { rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Keep FirstRunManager's saved state out of the real ~/.claude (same pattern as first-run-node-on-demand.test.ts).
vi.mock('os', async (importOriginal) => {
  const real = await importOriginal<typeof import('os')>();
  const pathMod = await import('path');
  const home = pathMod.join(real.tmpdir(), `first-run-box-test-home-${process.pid}`);
  return { ...real, default: { ...real, homedir: () => home }, homedir: () => home };
});
vi.mock('../src/main/logger', () => ({ log: vi.fn() }));
vi.mock('../src/main/network-check', () => ({ checkInternet: vi.fn(async () => true) }));
vi.mock('../src/main/prerequisite-installer', () => ({
  detectNode: vi.fn(), detectGit: vi.fn(), detectClaude: vi.fn(), detectAuth: vi.fn(),
  installNode: vi.fn(), installGit: vi.fn(), installClaude: vi.fn(), ensureNode: vi.fn(),
  startOAuthLogin: vi.fn(), pollAuthStatus: vi.fn(), submitApiKey: vi.fn(),
  checkDiskSpace: vi.fn(),
}));
const ensure = vi.fn();
let boxPresent = true;
vi.mock('../src/main/claude-box', () => ({ claudeBox: () => (boxPresent ? { ensure } : null) }));

import * as prereq from '../src/main/prerequisite-installer';
import { FirstRunManager } from '../src/main/first-run';

const SCRATCH_HOME = join(tmpdir(), `first-run-box-test-home-${process.pid}`);
const m = vi.mocked(prereq);

beforeEach(() => {
  rmSync(SCRATCH_HOME, { recursive: true, force: true });
  vi.clearAllMocks();
  boxPresent = true;
  m.checkDiskSpace.mockReturnValue({ sufficient: true, availableMB: 10_000 });
  m.detectNode.mockResolvedValue({ installed: false });
  m.detectGit.mockResolvedValue({ installed: true, version: 'git 2.56' });
  m.detectClaude.mockResolvedValue({ installed: false });
  m.detectAuth.mockResolvedValue({ installed: false });
});
afterEach(() => { rmSync(SCRATCH_HOME, { recursive: true, force: true }); });

describe('setup on a device whose Claude Code runs in the box', () => {
  it('starts the box in the background and reaches sign-in without waiting for it', async () => {
    ensure.mockReturnValue(new Promise(() => { /* still downloading: never settles in this test */ }));
    const fr = new FirstRunManager();
    await fr.run();
    expect(ensure).toHaveBeenCalledTimes(1);
    expect(m.detectClaude).not.toHaveBeenCalled();
    expect(m.detectAuth).not.toHaveBeenCalled();
    expect(fr.getState().currentStep).toBe('AUTHENTICATE');
  });

  it('a box that fails to start does not break setup (the sign-in tries again)', async () => {
    ensure.mockRejectedValue(new Error('offline'));
    const fr = new FirstRunManager();
    await fr.run();
    expect(fr.getState().currentStep).toBe('AUTHENTICATE');
  });

  it('without a box, setup asks Claude Code as before', async () => {
    boxPresent = false;
    const fr = new FirstRunManager();
    await fr.run();
    expect(ensure).not.toHaveBeenCalled();
    expect(m.detectClaude).toHaveBeenCalledTimes(1);
    expect(m.detectAuth).toHaveBeenCalled();
  });
});
