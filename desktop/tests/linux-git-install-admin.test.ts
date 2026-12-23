// Git on Linux is installed through the password box. Every child process is a stand-in here, so no
// password box can appear and nothing runs as administrator.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const m = vi.hoisted(() => ({ execFile: vi.fn(), find: vi.fn() }));
vi.mock('child_process', () => ({
  execFile: (cmd: string, args: string[], _opts: unknown, cb: (e: unknown, r: unknown) => void) => {
    m.execFile(cmd, args);
    cb(null, { stdout: 'git version 2.50.0', stderr: '' });
  },
  execSync: vi.fn(), spawn: vi.fn(),
}));
vi.mock('../src/main/admin-program', () => ({ PKEXEC: '/usr/bin/pkexec', findAdminProgram: m.find }));
vi.mock('../src/main/logger', () => ({ log: vi.fn() }));

import fs from 'fs';
import { installGit } from '../src/main/prerequisite-installer';

const realPlatform = process.platform;
beforeEach(() => {
  vi.clearAllMocks();
  Object.defineProperty(process, 'platform', { value: 'linux' });
  // Every package manager and pkexec "exist", so only the administrator check decides.
  vi.spyOn(fs.promises, 'access').mockResolvedValue(undefined);
});
afterEach(() => { Object.defineProperty(process, 'platform', { value: realPlatform }); vi.restoreAllMocks(); });

const elevated = () => m.execFile.mock.calls.filter(([cmd]) => cmd === '/usr/bin/pkexec');

describe('installGit on Linux', () => {
  it('runs the administrator\'s own package manager by its full path', async () => {
    m.find.mockImplementation(async (paths: string[]) => (paths[0].endsWith('/dnf') ? '/usr/bin/dnf5' : null));
    await installGit();
    expect(elevated()).toEqual([['/usr/bin/pkexec', ['/usr/bin/dnf5', 'install', '-y', 'git']]]);
  });

  it('asks for no password when none qualifies, and says what to type', async () => {
    m.find.mockResolvedValue(null);
    const r = await installGit();
    expect(elevated()).toEqual([]);
    expect(r.success).toBe(false);
    expect(r.error).toContain('sudo apt install git');
  });
});
