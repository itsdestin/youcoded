import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { matchesName, startsAWord } from '../src/renderer/components/marketplace/search-match';

describe('Marketplace search', () => {
  it('matches from the start of a word only', () => {
    expect(startsAWord('Build your CV', 'cv')).toBe(true);
    expect(startsAWord('Resumes and cover letters', 'resume')).toBe(true);
    expect(startsAWord('mcvpkg manager', 'cv')).toBe(false);
    expect(startsAWord('Presumes nothing', 'resume')).toBe(false);
    expect(startsAWord('Edit .env files', '.env')).toBe(true);
  });
  it('finds part of a name once three letters are typed', () => {
    expect(matchesName('Gmail', 'mail')).toBe(true);
    expect(matchesName('mcvpkg', 'cv')).toBe(false);
  });
  // The screen's own filter must use it (the screen test needs the whole provider stack).
  it('is what the screen filters with', () => {
    const src = readFileSync('src/renderer/components/marketplace/MarketplaceScreen.tsx', 'utf8');
    expect(src).not.toContain('hay.includes(q)');
  });
});
