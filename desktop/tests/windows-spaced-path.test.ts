// Windows runs an npm-installed `claude.cmd` through cmd.exe, which splits an unquoted path at its first space:
// "John Smith" read as having no Claude Code at all.
import { describe, it, expect, vi, afterEach } from 'vitest';

const calls = vi.hoisted(() => [] as Array<{ file: string; args: string[]; shell: unknown }>);
vi.mock('child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('child_process')>();
  const { promisify } = await import('util');
  const execFile = Object.assign(() => {}, {
    [promisify.custom]: async (file: string, args: string[], opts: { shell?: unknown }) => {
      calls.push({ file, args, shell: opts.shell });
      return { stdout: '{"loggedIn":true,"authMethod":"claude.ai"}', stderr: '' };
    },
  });
  return { ...real, default: { ...real, execFile }, execFile };
});
vi.mock('../src/main/logger', () => ({ log: vi.fn() }));

const SHIM = 'C:\\Users\\John Smith\\AppData\\Roaming\\npm\\claude.cmd';
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
afterEach(() => { Object.defineProperty(process, 'platform', platform); calls.length = 0; });

describe('a .cmd under a user folder with a space', () => {
  it('is quoted by the setup checks', async () => {
    const { runCommand } = await import('../src/main/prerequisite-installer');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    await runCommand(SHIM, ['--version']);
    expect(calls).toEqual([{ file: `"${SHIM}"`, args: ['--version'], shell: true }]);
  });

  it('is quoted by the account card’s sign-in question, which also needs the shell', async () => {
    const installer = await import('../src/main/prerequisite-installer');
    vi.spyOn(installer, 'resolveCommand').mockReturnValue(SHIM);
    const { ClaudeAccount } = await import('../src/main/providers/claude-account');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    expect((await new ClaudeAccount().status()).state).toBe('signed-in');
    expect(calls).toEqual([{ file: `"${SHIM}"`, args: ['auth', 'status'], shell: true }]);
  });
});
