// "Git for everyone, Node.js on demand":
//   - With no Claude sign-in, setup installs Git, not Node.js, and marks the Node.js row skipped.
//   - A machine already signed in to Claude Code skips sign-in, so setup installs Node.js there.
//   - "Log in with Claude" installs Node.js first; if it fails, the message names Node.js.
import { rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Keep FirstRunManager's saved state out of the real ~/.claude (see
// chatgpt-first-run.test.tsx for the same pattern).
vi.mock('os', async (importOriginal) => {
  const real = await importOriginal<typeof import('os')>();
  const pathMod = await import('path');
  const home = pathMod.join(real.tmpdir(), `first-run-node-test-home-${process.pid}`);
  return { ...real, default: { ...real, homedir: () => home }, homedir: () => home };
});
vi.mock('../src/main/logger', () => ({ log: vi.fn() }));
// Card #236: every sign-in asks the app's own online check first; these files test what happens AFTER it says yes.
vi.mock('../src/main/network-check', () => ({ checkInternet: vi.fn(async () => true) }));
vi.mock('../src/main/prerequisite-installer', () => ({
  detectNode: vi.fn(), detectGit: vi.fn(), detectClaude: vi.fn(), detectAuth: vi.fn(),
  installNode: vi.fn(), installGit: vi.fn(), installClaude: vi.fn(), ensureNode: vi.fn(),
  startOAuthLogin: vi.fn(), pollAuthStatus: vi.fn(),
  checkDiskSpace: vi.fn(),
}));

import * as prereq from '../src/main/prerequisite-installer';
import { FirstRunManager, CLAUDE_FIRST_RUN_TIMEOUT_MS, flushFirstRunWrites } from '../src/main/first-run';

const SCRATCH_HOME = join(tmpdir(), `first-run-node-test-home-${process.pid}`);
const m = vi.mocked(prereq);

function row(fr: FirstRunManager, name: string) {
  return fr.getState().prerequisites.find((p) => p.name === name)!;
}

beforeEach(() => {
  rmSync(SCRATCH_HOME, { recursive: true, force: true });
  vi.clearAllMocks();
  m.checkDiskSpace.mockReturnValue({ sufficient: true, availableMB: 10_000 });
  m.detectNode.mockResolvedValue({ installed: false });
  m.detectClaude.mockResolvedValue({ installed: false });
  m.detectAuth.mockResolvedValue({ installed: false });
  // Git: missing at first, present once installGit has run.
  let gitInstalled = false;
  m.detectGit.mockImplementation(async () => ({ installed: gitInstalled, version: gitInstalled ? 'git 2.56' : undefined }));
  m.installGit.mockImplementation(async () => { gitInstalled = true; return { success: true }; });
  m.installNode.mockResolvedValue({ success: true });
});
// WHY the flush: state saves are queued in the background; one landing during the removal fails it (ENOTEMPTY).
afterEach(async () => {
  await flushFirstRunWrites();
  rmSync(SCRATCH_HOME, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe('setup installs Git for everyone and Node.js on demand', () => {
  it('a machine with no Claude sign-in gets Git only, and Node.js is skipped', async () => {
    const fr = new FirstRunManager();
    await fr.run();

    expect(m.installGit).toHaveBeenCalledTimes(1);
    expect(m.installNode).not.toHaveBeenCalled();
    expect(row(fr, 'git').status).toBe('installed');
    expect(row(fr, 'node').status).toBe('skipped');
    expect(fr.getState().currentStep).toBe('AUTHENTICATE');
    // Skipped rows don't hold the bar back: Git done, sign-in to go = half.
    expect(fr.getState().overallProgress).toBe(45);
  });

  it('a machine already signed in to Claude Code gets Node.js during setup', async () => {
    m.detectAuth.mockResolvedValue({ installed: true });
    let nodeInstalled = false;
    m.detectNode.mockImplementation(async () => ({ installed: nodeInstalled }));
    m.installNode.mockImplementation(async () => { nodeInstalled = true; return { success: true }; });

    const fr = new FirstRunManager();
    await fr.run();

    expect(m.installNode).toHaveBeenCalledTimes(1);
    expect(row(fr, 'node').status).toBe('installed');
  });
});

describe('"Log in with Claude" installs Node.js first', () => {
  it('installs Node.js, then Claude Code', async () => {
    const order: string[] = [];
    m.ensureNode.mockImplementation(async () => { order.push('node'); return { success: true }; });
    m.installClaude.mockImplementation(async () => { order.push('claude'); return { success: true }; });
    m.startOAuthLogin.mockReturnValue({ url: null, kill: vi.fn(), onExit: vi.fn(), waitForUrl: async () => null } as never);

    const fr = new FirstRunManager();
    fr.forceStep('AUTHENTICATE');
    await fr.handleOAuthLogin();

    expect(order).toEqual(['node', 'claude']);
  });

  it('a failed Node.js install stops before Claude Code and says so', async () => {
    m.ensureNode.mockResolvedValue({ success: false, error: 'offline' });

    const fr = new FirstRunManager();
    fr.forceStep('AUTHENTICATE');
    const result = await fr.handleOAuthLogin();

    expect(result.url).toBeNull();
    expect(m.installClaude).not.toHaveBeenCalled();
    expect(fr.getState().lastError).toMatch(/Node\.js/);
    expect(fr.getState().authMode).toBe('none');
    // The card must not keep showing "Installing Claude Code…".
    expect(row(fr, 'claude').status).not.toBe('installing');
  });
});

describe('"Log in with Claude" Cancel while Node.js installs', () => {
  it('does not go on to install Claude Code', async () => {
    let finish: (r: { success: boolean }) => void = () => {};
    m.ensureNode.mockReturnValue(new Promise((r) => { finish = r; }) as never);
    const fr = new FirstRunManager();
    fr.forceStep('AUTHENTICATE');
    const p = fr.handleOAuthLogin();
    await vi.waitFor(() => expect(m.ensureNode).toHaveBeenCalled());
    await fr.cancelAuth();
    finish({ success: true });
    await expect(p).resolves.toEqual({ url: null });
    expect(m.installClaude).not.toHaveBeenCalled();
    expect(row(fr, 'claude').status).not.toBe('installing');
    expect(row(fr, 'node').status).not.toBe('installing');
  });
});

describe('"Log in with Claude" waits long enough to make an account', () => {
  it('watches for the finished sign-in for 5 minutes, not 2', async () => {
    m.detectNode.mockResolvedValue({ installed: true, version: 'v22' });
    m.detectClaude.mockResolvedValue({ installed: true, version: '2.1' });
    m.startOAuthLogin.mockReturnValue({ url: 'https://claude.ai/oauth', kill: vi.fn(), onExit: vi.fn(), waitForUrl: async () => 'https://claude.ai/oauth' } as never);
    m.pollAuthStatus.mockReturnValue(new Promise<boolean>(() => {})); // still waiting
    const fr = new FirstRunManager();
    fr.forceStep('AUTHENTICATE');
    await expect(fr.handleOAuthLogin()).resolves.toEqual({ url: 'https://claude.ai/oauth' });
    expect(CLAUDE_FIRST_RUN_TIMEOUT_MS).toBe(300_000);
    expect(m.pollAuthStatus).toHaveBeenCalledWith(300_000, 2000, expect.any(Function));
  });
});

describe('"Log in with Claude" Cancel during the link wait', () => {
  it('ends the login process immediately, not after the wait', async () => {
    m.detectNode.mockResolvedValue({ installed: true, version: 'v22' });
    m.detectClaude.mockResolvedValue({ installed: true, version: '2.1' });
    let deliver: (u: string | null) => void = () => {};
    const kill = vi.fn(() => deliver(null));
    m.startOAuthLogin.mockReturnValue({
      url: null, kill, onExit: vi.fn(),
      waitForUrl: () => new Promise<string | null>((r) => { deliver = r; }),
    } as never);

    const fr = new FirstRunManager();
    fr.forceStep('AUTHENTICATE');
    const p = fr.handleOAuthLogin();
    await vi.waitFor(() => expect(m.startOAuthLogin).toHaveBeenCalled());
    await fr.cancelAuth();
    expect(kill).toHaveBeenCalled(); // no link arrived yet
    await expect(p).resolves.toEqual({ url: null });
    expect(fr.getState().lastError).toBeUndefined(); // a cancel is not an error
  });
});

describe('a Git that will not install does not end setup', () => {
  beforeEach(() => { m.installGit.mockReset(); m.installGit.mockResolvedValue({ success: false, error: 'password window closed' }); });

  it('Continue without Git reaches sign-in, and a later launch does not try Git again', async () => {
    const fr = new FirstRunManager();
    await fr.run();
    expect(row(fr, 'git').status).toBe('failed');
    expect(fr.getState().currentStep).toBe('INSTALL_PREREQUISITES');

    await fr.continueWithoutGit();
    expect(fr.getState().currentStep).toBe('AUTHENTICATE');
    expect(row(fr, 'git').status).toBe('skipped');
    expect(fr.getState().lastError).toBeUndefined();

    await flushFirstRunWrites();
    const next = new FirstRunManager();
    await next.run();
    expect(next.getState().currentStep).toBe('AUTHENTICATE');
    expect(m.installGit).toHaveBeenCalledTimes(1);
  });
});


describe('too little room to download Git', () => {
  it('still offers to go on without it', async () => {
    m.checkDiskSpace.mockReturnValue({ sufficient: false, availableMB: 100 });
    const fr = new FirstRunManager();
    await fr.run();
    expect(m.installGit).not.toHaveBeenCalled();
    expect(row(fr, 'git').status).toBe('failed'); // the row the "Continue without Git" button hangs on
    expect(fr.getState().stopReason).toBe('disk');
  });
});
