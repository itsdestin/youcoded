import { describe, it, expect } from 'vitest';
import { isFirstPartyPluginName } from '../src/shared/first-party-plugin';

// WHY: the scanner's bare-id rule and SkillCard's "YC" badge share this helper.
describe('isFirstPartyPluginName', () => {
  it('matches youcoded-prefixed names only', () => {
    expect(isFirstPartyPluginName('youcoded-encyclopedia')).toBe(true);
    expect(isFirstPartyPluginName('wecoded-themes-plugin')).toBe(false);
    expect(isFirstPartyPluginName('firecrawl')).toBe(false);
    expect(isFirstPartyPluginName(undefined)).toBe(false);
  });
});
