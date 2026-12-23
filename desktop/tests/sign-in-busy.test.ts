// A computer too busy to check a password has not found it wrong, and the screen must not say so.
import { describe, it, expect } from 'vitest';
import { signInFailureText } from '../src/renderer/saved-computer-notices';

describe('a refusal because the computer is busy', () => {
  it('says busy, not wrong passwords', () => {
    const text = signInFailureText({ kind: 'refused', reason: 'too-many-attempts', busy: true });
    expect(text).toBe('Your computer is busy. Try again in a moment.');
  });
  it('still names wrong passwords when those are why', () => {
    expect(signInFailureText({ kind: 'refused', reason: 'too-many-attempts' })).toContain('Too many wrong passwords');
  });
});
