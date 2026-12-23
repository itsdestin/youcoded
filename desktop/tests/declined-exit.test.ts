import { describe, expect, it } from 'vitest';
import { forgetExitChoice, noteExitChoice, takeExitChoice } from '../src/renderer/state/declined-exit';

describe('an exit the person chose', () => {
  it('counts once, only for exit options, and not when the answer never arrived', () => {
    noteExitChoice('a', 'No, exit');
    expect(takeExitChoice('a')).toBe(true);
    expect(takeExitChoice('a')).toBe(false);
    noteExitChoice('b', 'Yes, I trust this folder');
    noteExitChoice('c', 'No, continue without these permissions');
    noteExitChoice('d', 'No, exit'); forgetExitChoice('d');
    expect(['b', 'c', 'd'].map(takeExitChoice)).toEqual([false, false, false]);
  });
});
