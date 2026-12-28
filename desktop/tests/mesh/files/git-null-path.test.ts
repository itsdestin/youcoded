// Git for Windows cannot open `\\.\nul`, which is what `os.devNull` is there; it opens `/dev/null`. This stands in Windows' value so the fault shows on any system.
import { describe, expect, it, vi } from 'vitest';
import { CarrierGit } from '../../../src/main/mesh/files/git-run';

vi.mock('os', async (original) => {
  const os = await original<typeof import('os')>();
  const windows = { ...os, devNull: '\\\\.\\nul' };
  return { ...windows, default: windows };
});

describe('the settings that point git at no file', () => {
  it('are ones Git for Windows can open', () => {
    const git = new CarrierGit({ gitDir: 'g', cwd: '.' }) as unknown as { env(o: object): NodeJS.ProcessEnv };
    const given = [...CarrierGit.fullArgs(['init']), String(git.env({}).GIT_CONFIG_GLOBAL)];
    expect(given.filter((a) => a.includes('\\\\.\\'))).toEqual([]);
    expect(given).toEqual(expect.arrayContaining(['core.attributesFile=/dev/null', 'core.excludesFile=/dev/null', '/dev/null']));
  });
});
