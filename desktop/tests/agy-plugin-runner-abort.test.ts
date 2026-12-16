// A command that must not outlive the app: an abort ends the process and answers at once.
import { describe, expect, it, vi } from 'vitest';
import { runAgyPlugin } from '../src/main/agy/plugin-runner';

describe('runAgyPlugin', () => {
  it('an abort kills the command and settles the call', async () => {
    const stop = new AbortController();
    const kill = vi.spyOn(process, 'kill');
    // It would run for ever; only the abort can end this test.
    const run = runAgyPlugin(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], process.env, process.cwd(), 600_000, stop.signal);
    stop.abort();
    expect((await run).code).toBe(1);
    if (process.platform !== 'win32') expect(kill).toHaveBeenCalledWith(expect.any(Number), 'SIGKILL');
    kill.mockRestore();
  });

  it('a signal that is already aborted starts nothing', async () => {
    expect((await runAgyPlugin('/no/such/program', [], process.env, process.cwd(), 600_000, AbortSignal.abort())).stderr).toBe('stopped');
  });
});
