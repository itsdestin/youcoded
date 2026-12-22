// files.md bug 6: when a chat's permission mode could not be read at start, a later move must not seal this device's default as the chat's mode.
import { describe, expect, it } from 'vitest';
import { SessionModeTrust } from '../../src/main/persisted-mode';

describe('the mode a move may carry', () => {
  it('is nothing while the chat\'s own mode was never read, and the real one once seen', () => {
    const t = new SessionModeTrust();
    t.start('s', 'normal', false, true);
    expect(t.moveMode('s', 'normal')).toBeNull();
    t.fromClaude('s', 'acceptEdits');
    expect(t.moveMode('s', null)).toBe('auto-accept');
  });
  it('is the launch mode for a chat whose mode was read, else what the chat file says', () => {
    const t = new SessionModeTrust();
    t.start('s', 'plan', false);
    expect(t.moveMode('s', 'normal')).toBe('plan');
    expect(t.moveMode('other', 'normal')).toBe('normal');
  });
});
