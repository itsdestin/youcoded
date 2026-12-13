import { describe, it, expect } from 'vitest';
import { splitChain } from '../src/shared/bash-chain';

describe('splitChain quoted spaces', () => {
  it('keeps runs of spaces inside quotes', () => {
    expect(splitChain("cd app && cat 'my  notes.txt'")).toEqual(['cd app', "cat 'my  notes.txt'"]);
    expect(splitChain('cd app && cat "my  notes.txt"')).toEqual(['cd app', 'cat "my  notes.txt"']);
  });
  it('still collapses unquoted spaces', () => {
    expect(splitChain('cd   app  &&   ls    -la')).toEqual(['cd app', 'ls -la']);
  });
});
