import { describe, it, expect, vi } from 'vitest';
import { CommandProvider } from '../src/main/command-provider';

// WHY: the list used to be cached for the whole app run, so a chat opened in
// another project never got that project's commands.
describe('CommandProvider cache', () => {
  it('rebuilds when the project folder changes', async () => {
    let cwd: string | null = null;
    const getSkills = vi.fn(async () => []);
    const p = new CommandProvider(getSkills, () => cwd);
    await p.getCommands();
    cwd = '/tmp/some-other-project';
    await p.getCommands();
    expect(getSkills).toHaveBeenCalledTimes(2);
  });
  it('rebuilds once the cached list is old', async () => {
    vi.useFakeTimers();
    const getSkills = vi.fn(async () => []);
    const p = new CommandProvider(getSkills, () => null);
    await p.getCommands();
    await p.getCommands();
    expect(getSkills).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(5000);
    await p.getCommands();
    expect(getSkills).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });
});
