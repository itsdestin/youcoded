// Without Git a copy is refused before anything starts, in the app's own words.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { gitHere } from '../src/main/mesh/files/git-run';
import { GIT_MISSING_MESSAGE } from '../src/main/git-on-demand';
import { copyFailure } from '../src/renderer/components/mesh/project-copy-failure';

afterEach(() => vi.unstubAllEnvs());

describe('a computer with no Git', () => {
  it('is noticed at each try, not once, and said in the words the app already has', async () => {
    expect(await gitHere()).toBe(true);
    vi.stubEnv('PATH', '/nowhere');
    expect(await gitHere()).toBe(false);
    vi.unstubAllEnvs();
    expect(await gitHere()).toBe(true);
    expect(copyFailure({ reason: 'git-missing' })).toEqual({ message: GIT_MISSING_MESSAGE });
  });
});
