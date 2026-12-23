// The installer finished but Claude Code does not answer. That is not a PATH problem (the installed file is asked by
// its full path), so quitting and reopening cannot help: say which of the two it is, with the real error.
import * as fs from 'fs';
import * as path from 'path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const HOME = vi.hoisted(() => ({ dir: '' }));
vi.mock('os', async (importOriginal) => {
  const real = await importOriginal<typeof import('os')>();
  HOME.dir = `${real.tmpdir()}/yc-claude-start-${process.pid}`;
  return { ...real, default: { ...real, homedir: () => HOME.dir }, homedir: () => HOME.dir };
});
vi.mock('child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('child_process')>();
  const { promisify } = await import('util');
  // The installer script "succeeds"; asking the program for its version does not.
  const execFile = Object.assign(() => {}, {
    [promisify.custom]: async (file: string, args: string[]) => {
      if (args[0] === '--version') throw new Error(`Command failed: ${file} --version\nIllegal instruction`);
      return { stdout: '', stderr: '' };
    },
  });
  return { ...real, default: { ...real, execFile }, execFile };
});
vi.mock('../src/main/logger', () => ({ log: vi.fn() }));
vi.mock('../src/main/claude-box', () => ({ claudeBox: () => null }));

import { installClaude } from '../src/main/prerequisite-installer';

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
beforeEach(() => { Object.defineProperty(process, 'platform', { value: 'linux' }); vi.stubEnv('PATH', ''); });
afterEach(() => { Object.defineProperty(process, 'platform', platform); vi.unstubAllEnvs(); fs.rmSync(HOME.dir, { recursive: true, force: true }); });

describe('Claude Code installs but will not start', () => {
  it('says it would not start, with the real error', async () => {
    const bin = path.join(HOME.dir, '.local', 'bin');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'claude'), '');
    const r = await installClaude();
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/^Claude Code was installed but would not start: /);
    expect(r.error).toContain('Illegal instruction');
  });

  it('says it is not there when the installer left nothing', async () => {
    expect(await installClaude()).toEqual({ success: false, error: 'The installer finished, but Claude Code is not there. Click Try again.' });
  });
});
