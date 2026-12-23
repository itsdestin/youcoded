// Card #286: on Linux each chat program and assistant command runs in its own systemd scope, so an
// out-of-memory kill takes that scope and not the app. Without systemd, everything starts as before.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const execFile = vi.hoisted(() => vi.fn());
vi.mock('child_process', () => ({ execFile }));
const answer = (error: Error | null) => execFile.mockImplementation((_c, _a, _o, done) => done(error));
const env = { XDG_RUNTIME_DIR: '/run/user/1000' };
const COMMAND = 'echo $' + '{HOME} $$'; // text a shell expands, which systemd-run must not
beforeEach(() => { vi.resetModules(); execFile.mockReset(); });

describe.skipIf(process.platform !== 'linux')('own scope', () => {
  it('gives the terminal path the same fixed description', async () => {
    answer(null);
    const { probeOwnScope, ownScopePrefix } = await import('../src/main/own-scope');
    await probeOwnScope();
    expect(ownScopePrefix()).toContain('--description=YouCoded command');
  });

  it('wraps a command once systemd has run one, passing its arguments through untouched', async () => {
    answer(null);
    const { probeOwnScope, inOwnScope } = await import('../src/main/own-scope');
    await probeOwnScope();
    const [cmd, args] = inOwnScope('/bin/bash', ['-c', COMMAND], env);
    expect(cmd).toBe('/usr/bin/systemd-run');
    // Without this flag systemd-run itself expands ${VAR} and $$ inside the command.
    expect(args).toContain('--expand-environment=no');
    // Without a description the command line, secrets and all, is kept in the system journal.
    expect(args).toContain('--description=YouCoded command');
    expect(args.slice(args.indexOf('--') + 1)).toEqual(['/bin/bash', '-c', COMMAND]);
  });

  it('starts commands as before when systemd-run fails, or the command has no user session', async () => {
    answer(new Error('Failed to connect to bus'));
    const failed = await import('../src/main/own-scope');
    await failed.probeOwnScope();
    expect(failed.inOwnScope('/bin/bash', ['-c', 'x'], env)).toEqual(['/bin/bash', ['-c', 'x']]);

    vi.resetModules();
    answer(null);
    const ok = await import('../src/main/own-scope');
    await ok.probeOwnScope();
    expect(ok.inOwnScope('/bin/bash', [], {})).toEqual(['/bin/bash', []]);
    // A bare name would turn "not installed" from a clear start error into an exit code.
    expect(ok.inOwnScope('claude', [], env)).toEqual(['claude', []]);
  });
});
