import { describe, expect, it } from 'vitest';
import { PHONE_TOUCH_SCRIPT } from '../src/main/office/office-phone-touch';

// The script ships as a string, so nothing else notices a syntax slip until a phone loads it.
describe('PHONE_TOUCH_SCRIPT', () => {
  it('is valid JavaScript', () => {
    expect(() => new Function(PHONE_TOUCH_SCRIPT)).not.toThrow();
  });
});
