// A device whose Claude login has run out must not be treated as signed in when a chat is offered to it.
import { describe, expect, it } from 'vitest';
import { signInForTakeover } from '../src/main/mesh-move-host';
describe('signInForTakeover', () => {
  it('an expired login counts as signed out', () => expect(signInForTakeover({ state: 'signed-in', expired: true })).toBe('signed-out'));
  it('a working login stays signed in', () => expect(signInForTakeover({ state: 'signed-in' })).toBe('signed-in'));
  it('a check that could not read stays unknown', () => expect(signInForTakeover({ state: 'unknown' })).toBe('unknown'));
  it('signed out stays signed out', () => expect(signInForTakeover({ state: 'signed-out' })).toBe('signed-out'));
});
