// The box's gate (claude-box.ts): until Claude Code has finished one start on this phone, a quick question to it
// (`claude auth status`, `--version`) is answered as "not installed" without starting the box, so nothing downloads
// unasked; an explicit start does the download and opens the gate for good.
import { mkdirSync, rmSync, existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const HOME = join(tmpdir(), `claude-box-test-home-${process.pid}`);
vi.mock('os', async (importOriginal) => {
  const real = await importOriginal<typeof import('os')>();
  const pathMod = await import('path');
  const home = pathMod.join(real.tmpdir(), `claude-box-test-home-${process.pid}`);
  return { ...real, default: { ...real, homedir: () => home }, homedir: () => home };
});
vi.mock('../src/main/headless/host-bridge', () => ({ canRunPrograms: () => false }));

import { setClaudeBox, claudeBox, claudeBoxSetUp, noteClaudeBoxSetUp, resetClaudeBoxForTests } from '../src/main/claude-box';

const inner = { available: () => true, ensure: vi.fn(async () => {}), startWorker: vi.fn(), runClaude: vi.fn(async () => ({ stdout: '{"loggedIn":false}', stderr: '' })) };

beforeEach(() => {
  rmSync(HOME, { recursive: true, force: true, maxRetries: 3 });
  mkdirSync(HOME, { recursive: true });
  vi.clearAllMocks();
  resetClaudeBoxForTests();
  setClaudeBox(inner as never);
});
afterEach(() => { setClaudeBox(null); rmSync(HOME, { recursive: true, force: true, maxRetries: 3 }); });

describe('the box before Claude Code was ever set up', () => {
  it('answers a question as a missing program without starting the box', async () => {
    await expect(claudeBox()!.runClaude(['auth', 'status'])).rejects.toMatchObject({ code: 'ENOENT' });
    expect(inner.runClaude).not.toHaveBeenCalled();
    expect(inner.ensure).not.toHaveBeenCalled();
  });

  it('an explicit start opens the gate, and it stays open after a restart', async () => {
    await claudeBox()!.ensure();
    expect(existsSync(join(HOME, '.claude', 'youcoded-box-ready'))).toBe(true);
    await claudeBox()!.runClaude(['auth', 'status']);
    expect(inner.runClaude).toHaveBeenCalledTimes(1);
    resetClaudeBoxForTests(); // as on the next launch
    await claudeBox()!.runClaude(['--version']);
    expect(inner.runClaude).toHaveBeenCalledTimes(2);
  });

  it('a start begun by opening a chat counts too (ios/runtime/box/register.ts says so), also after a restart', async () => {
    await noteClaudeBoxSetUp();
    resetClaudeBoxForTests();
    expect(await claudeBoxSetUp()).toBe(true);
  });
});
