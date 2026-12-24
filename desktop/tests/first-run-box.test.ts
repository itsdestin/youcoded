// Setup on an iPhone (Claude Code runs in "the box", claude-box.ts): the box's first start downloads Claude Code
// (about 110-200 MB). A phone that never set it up starts nothing during setup's checks ("Log in with Claude" does
// that); a phone that did starts the box in the background and checks whether it is already signed in.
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
  startOAuthLogin: vi.fn(), pollAuthStatus: vi.fn(),
  checkDiskSpace: vi.fn(),
}));
const ensure = vi.fn();
let boxPresent = true;
let setUpBefore = true;
let progressListener: ((p: { stage: 'ready' | 'tools' | 'download'; ratio?: number; mb?: number; toolsDone?: number; toolsTotal?: number }) => void) | null = null;
vi.mock('../src/main/claude-box', () => ({
  claudeBox: () => (boxPresent ? { ensure } : null),
  claudeBoxSetUp: async () => setUpBefore,
  onClaudeBoxProgress: (fn: typeof progressListener) => { progressListener = fn; return () => { progressListener = null; }; },
}));

import * as prereq from '../src/main/prerequisite-installer';
import { FirstRunManager, flushFirstRunWrites } from '../src/main/first-run';

const SCRATCH_HOME = join(tmpdir(), `first-run-box-test-home-${process.pid}`);
const m = vi.mocked(prereq);

beforeEach(() => {
  rmSync(SCRATCH_HOME, { recursive: true, force: true });
  vi.clearAllMocks();
  boxPresent = true;
  setUpBefore = true;
  m.checkDiskSpace.mockReturnValue({ sufficient: true, availableMB: 10_000 });
  m.detectNode.mockResolvedValue({ installed: false });
  m.detectGit.mockResolvedValue({ installed: true, version: 'git 2.56' });
  m.detectClaude.mockResolvedValue({ installed: false });
  m.detectAuth.mockResolvedValue({ installed: false });
});
// WHY the flush: state saves are queued in the background; one landing during the removal fails it (ENOTEMPTY).
afterEach(async () => {
  await flushFirstRunWrites();
  rmSync(SCRATCH_HOME, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe('setup on a device whose Claude Code runs in the box', () => {
  it('a phone that never set Claude Code up starts nothing during setup, so nothing downloads unasked', async () => {
    setUpBefore = false;
    const fr = new FirstRunManager();
    await fr.run();
    await Promise.resolve(); await Promise.resolve(); // settle: the "set up before?" answer arrives on a later tick
    expect(ensure).not.toHaveBeenCalled();
    expect(m.detectAuth).not.toHaveBeenCalled();
    expect(fr.getState().currentStep).toBe('AUTHENTICATE');
  });

  it('once set up before, starts the box in the background and reaches sign-in without waiting for it', async () => {
    ensure.mockReturnValue(new Promise(() => { /* still downloading: never settles in this test */ }));
    const fr = new FirstRunManager();
    await fr.run();
    await vi.waitFor(() => expect(ensure).toHaveBeenCalledTimes(1));
    expect(m.detectClaude).not.toHaveBeenCalled();
    expect(m.detectAuth).not.toHaveBeenCalled(); // asked only once the box is up
    expect(fr.getState().currentStep).toBe('AUTHENTICATE');
  });

  it('"Log in with Claude" on a phone that has Claude Code never flashes "Installing" (no Node to find on a phone)', async () => {
    // The waiting card "flickers around a bit" (owner, on the phone): the phone has no Node of its own, so the Node
    // check read "missing" and put the card into "Installing Claude Code…" for a moment on every press.
    m.detectClaude.mockResolvedValue({ installed: true, version: '2.1.346' });
    const fr = new FirstRunManager();
    await fr.run();
    m.detectNode.mockClear(); // setup's own checks may ask; only what the press does matters here
    const seen: string[] = [];
    fr.on('state-changed', (s: { prerequisites: { name: string; status: string }[] }) => {
      for (const p of s.prerequisites) if (p.name === 'claude' || p.name === 'node') seen.push(`${p.name}:${p.status}`);
    });
    await fr.handleOAuthLogin().catch(() => { /* benign: no real login process here; only the states before it matter */ });
    expect(m.detectNode).not.toHaveBeenCalled();
    expect(m.ensureNode).not.toHaveBeenCalled();
    expect(seen).not.toContain('claude:installing');
  });

  it("the box's first-start progress reaches setup's state while Claude Code installs, and is gone after", async () => {
    // The installing card shows the stage and the measured download (deck claude-install-progress, owner's pick).
    let finish!: () => void;
    m.installClaude.mockReturnValue(new Promise((ok) => { finish = () => ok({ success: false, error: 'stop here' }); }));
    const fr = new FirstRunManager();
    await fr.run();
    const login = fr.handleOAuthLogin().catch(() => { /* benign: the install is made to fail; only the progress matters */ });
    await vi.waitFor(() => expect(progressListener).not.toBeNull());
    progressListener!({ stage: 'download', ratio: 0.5, mb: 119 });
    expect(fr.getState().claudeInstall).toEqual({ stage: 'download', ratio: 0.5, mb: 119 });
    finish();
    await login;
    expect(progressListener).toBeNull();
    expect(fr.getState().claudeInstall).toBeUndefined();
  });

  it('a box that fails to start does not break setup (the sign-in tries again)', async () => {
    ensure.mockRejectedValue(new Error('offline'));
    const fr = new FirstRunManager();
    await fr.run();
    expect(fr.getState().currentStep).toBe('AUTHENTICATE');
  });

  it('once the box is up and already signed in, setup finishes instead of asking to log in again', async () => {
    let started!: () => void;
    ensure.mockReturnValue(new Promise<void>((r) => { started = r; }));
    m.detectAuth.mockResolvedValue({ installed: true, version: 'a@b.c' });
    const fr = new FirstRunManager();
    await fr.run();
    expect(fr.getState().currentStep).toBe('AUTHENTICATE'); // the box is still starting
    started();
    await vi.waitFor(() => expect(fr.getState().currentStep).toBe('COMPLETE'));
    expect(fr.getState().authComplete).toBe(true);
  });

  it('a box that is up but signed out leaves setup on the sign-in screen', async () => {
    ensure.mockResolvedValue(undefined);
    const fr = new FirstRunManager();
    await fr.run();
    await vi.waitFor(() => expect(m.detectAuth).toHaveBeenCalled());
    await Promise.resolve(); // settle: the signed-out answer changes nothing
    expect(fr.getState().currentStep).toBe('AUTHENTICATE');
    expect(fr.getState().authComplete).toBe(false);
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
