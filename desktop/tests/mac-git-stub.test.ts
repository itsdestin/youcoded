// A Mac without Apple's developer tools still has /usr/bin/git: a stand-in that opens Apple's install window each
// time it runs. Someone who closed that window once must not get it again at every launch and new chat.
// Linux only: it has /usr/bin/git and none of Apple's folders, which is exactly that Mac.
import * as fs from 'fs';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const spawned = vi.hoisted(() => [] as string[]);
vi.mock('child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('child_process')>();
  const { promisify } = await import('util');
  const answer = (file: string) => { spawned.push(file); return { stdout: 'git version 2', stderr: '' }; };
  const execFile = Object.assign((file: string, _args: unknown, opts: any, cb?: any) => {
    const done = cb ?? opts;
    done(null, answer(file).stdout, '');
    return {} as any;
  }, { [promisify.custom]: async (file: string) => answer(file) });
  return { ...real, default: { ...real, execFile }, execFile };
});
// The git panel runs git through the helper process: watched there too.
vi.mock('../src/main/proc-runner/proc-runner', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/main/proc-runner/proc-runner')>()),
  execFileViaRunner: async (file: string) => { spawned.push(file); return { stdout: 'git version 2', stderr: '' }; },
}));
vi.mock('../src/main/logger', () => ({ log: vi.fn() }));
// The install test makes plugin folders: never in the real home.
vi.mock('os', async (importOriginal) => {
  const real = await importOriginal<typeof import('os')>();
  const home = `${real.tmpdir()}/yc-mac-git-home-${process.pid}`;
  return { ...real, default: { ...real, homedir: () => home }, homedir: () => home };
});

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
beforeEach(() => {
  vi.resetModules();
  spawned.length = 0;
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  vi.stubEnv('PATH', '/usr/bin');
  vi.stubEnv('DEVELOPER_DIR', '');
});
afterEach(() => { Object.defineProperty(process, 'platform', platform); vi.unstubAllEnvs(); });

describe.skipIf(platform.value !== 'linux' || !fs.existsSync('/usr/bin/git'))('git on a Mac with no developer tools', () => {
  it('the git panel reads as no Git, without running the stand-in', async () => {
    const { execGit } = await import('../src/main/git/git-exec');
    expect(await execGit('/tmp', ['status'])).toMatchObject({ code: -1 });
    expect(spawned).toEqual([]);
  });

  it('a new chat does not run it either', async () => {
    const { gitSnapshotAsync } = await import('../src/main/harness/prompt-assembly');
    expect(await gitSnapshotAsync('/tmp')).toBe('Git: not a repository');
    expect(spawned).toEqual([]);
  });

  it('setup reads it as not installed', async () => {
    const { detectGit } = await import('../src/main/prerequisite-installer');
    expect((await detectGit()).installed).toBe(false);
    expect(spawned).toEqual([]);
  });

  it('installing a plugin says Git is missing', async () => {
    const { installPlugin } = await import('../src/main/plugin-installer');
    const r = await installPlugin({ id: 'mac-git-test', sourceType: 'url', sourceRef: 'https://example.invalid/x.git', sourceMarketplace: 'youcoded' });
    expect((r as { error?: string }).error).toContain('Git is not installed on this computer.');
    expect(spawned).toEqual([]);
  });

  it('runs git as usual once the developer tools are there', async () => {
    vi.stubEnv('DEVELOPER_DIR', '/tmp');
    const { execGit } = await import('../src/main/git/git-exec');
    expect((await execGit('/tmp', ['status'])).code).toBe(0);
    expect(spawned).toEqual(['git']);
  });

  it('runs a git of the person’s own (Homebrew) without asking about Apple’s', async () => {
    const dir = fs.mkdtempSync(`${process.env.TMPDIR || '/tmp'}/yc-brew-`);
    fs.writeFileSync(`${dir}/git`, '#!/bin/sh\n', { mode: 0o755 });
    vi.stubEnv('PATH', `${dir}:/usr/bin`);
    const { execGit } = await import('../src/main/git/git-exec');
    expect((await execGit('/tmp', ['status'])).code).toBe(0);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
