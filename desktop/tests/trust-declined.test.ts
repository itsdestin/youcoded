import { describe, expect, it } from 'vitest';
import { createTrustDeclined } from '../src/main/trust-declined';

describe('"No, exit" on the trust question', () => {
  it('counts only when the program ended without ever starting after asking', () => {
    const t = createTrustDeclined();
    expect(t.ended('a')).toBe(false);                          // never asked: an ordinary exit
    t.asked('a'); t.started('a'); expect(t.ended('a')).toBe(false); // answered yes, ended later
    t.asked('b'); expect(t.ended('b')).toBe(true);
    expect(t.ended('b')).toBe(false);                          // once
  });
});
