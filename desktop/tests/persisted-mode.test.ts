// Which readings of a Claude Code session's mode are KEPT (they decide how the chat is next reopened). Review F3: screen text can be a file or web page that only quotes a mode footer.
import { describe, it, expect } from 'vitest';
import { SessionModeTrust, MODE_STEP_MS } from '../src/main/persisted-mode';

describe('the mode kept for a later reopen', () => {
  const started = (mode: string | null, canBypass = false) => { const t = new SessionModeTrust(); t.start('s', mode, canBypass); return t; };
  it('never keeps Skip permissions for a session that was not started able to enter it, even after Shift+Tab', () => {
    const t = started('normal');
    expect(t.fromScreen('s', 'bypass', 1000, 1000)).toBeNull();
    expect(t.current('s')).toBe('normal');
    expect(started('bypass', true).fromScreen('s', 'bypass', undefined, 0)).toBe('bypass');
  });
  it('keeps a looser footer only right after a Shift+Tab, and a stricter one any time', () => {
    const t = started('normal');
    expect(t.fromScreen('s', 'auto', undefined, 5000)).toBeNull();
    expect(t.fromScreen('s', 'auto', 5000, 5000 + MODE_STEP_MS + 1)).toBeNull();
    expect(t.fromScreen('s', 'auto-accept', 5000, 5100)).toBe('auto-accept');
    expect(t.fromScreen('s', 'plan', undefined, 9e9)).toBe('plan');
  });
  it('knows nothing of a session it did not see start: only the strictest footer is taken without a Shift+Tab', () => {
    const t = new SessionModeTrust();
    expect(t.fromScreen('x', 'auto', undefined, 0)).toBeNull();
    expect(t.fromScreen('x', 'plan', undefined, 0)).toBe('plan');
  });
  it('N4: a hook naming bypass is not kept either for a session that could not enter it', () => {
    expect(started('normal').fromClaude('s', 'bypassPermissions')).toBeNull();
    expect(started('normal', true).fromClaude('s', 'bypassPermissions')).toBe('bypass');
  });
  it('after a start that could not read the chat\'s mode, the launch mode itself is not kept', () => {
    const t = new SessionModeTrust(); t.start('s', 'auto', false, true);
    expect(t.fromScreen('s', 'auto', undefined, 0)).toBeNull();
    expect(t.fromScreen('s', 'plan', undefined, 0)).toBe('plan');
    expect(t.fromScreen('s', 'plan', undefined, 0)).toBe('plan');
  });
  it('takes what Claude Code itself reports on a hook, in its own names, only when it differs', () => {
    const t = started('plan');
    expect(t.fromClaude('s', 'acceptEdits')).toBe('auto-accept');
    expect(t.fromClaude('s', 'acceptEdits')).toBeNull();
    expect(t.fromClaude('s', 'nonsense')).toBeNull();
    expect(t.fromClaude('s', undefined)).toBeNull();
  });
});
