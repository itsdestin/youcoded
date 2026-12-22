// The dot's colour rule: AMBER is "taking a while, something may be wrong"; RED is "needs your attention".
import { describe, it, expect } from 'vitest';
import { attentionDotColor } from '../src/renderer/hooks/useSessionAttention';

describe('attention dot colour', () => {
  it('a parked turn is RED — the user has to choose', () => {
    expect(attentionDotColor('stalled')).toBe('red');
  });
  it('"stuck" stays AMBER — it is the "I do not know" state', () => {
    expect(attentionDotColor('stuck')).toBe('amber');
  });
  it('a dead session is amber: nothing waits for an answer', () => {
    expect(attentionDotColor('session-died')).toBe('amber');
  });
  it('a reply that failed adds no colour of its own: the computer says whether it was seen', () => {
    expect(attentionDotColor('error')).toBe(null);
  });
  it('"ok" contributes no colour', () => {
    expect(attentionDotColor('ok')).toBeNull();
  });
});
