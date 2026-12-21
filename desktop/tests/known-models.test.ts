import { describe, it, expect } from 'vitest';
import { KNOWN_MODELS, matchKnownModel } from '../src/main/harness/known-models';

describe('known-models registry', () => {
  it('every entry has a valid regex and a label', () => {
    for (const e of KNOWN_MODELS) {
      expect(() => new RegExp(e.match, 'i')).not.toThrow();
      expect(e.label.length).toBeGreaterThan(0);
    }
  });
  it('the named families each resolve (Qwen 3.5/3.6, Gemma 3n/4)', () => {
    expect(matchKnownModel('qwen3.6-35b-a3b-instruct-q4')?.label).toMatch(/Qwen 3\.6/);
    expect(matchKnownModel('qwen3.5-9b-instruct-q5')?.label).toMatch(/Qwen 3\.5/);
    expect(matchKnownModel('gemma-3n-e4b-it-q4')?.label).toMatch(/Gemma 3n/);
    expect(matchKnownModel('gemma-4-12b-it-q4')?.label).toMatch(/Gemma 4/);
  });
  it('every entry carries a verified supportsTools boolean and a context ceiling', () => {
    for (const e of KNOWN_MODELS) {
      expect(typeof e.supportsTools).toBe('boolean');
      expect(e.maxContextWindow).toBeGreaterThan(0);
    }
  });
  it('Qwen 3.5 70B/122B/35B-A3B/14B/24B are not mistaken for the tiny-model entry', () => {
    for (const id of ['Qwen3.5-122B-A10B-Q4_K_M', 'Qwen3.5-70B']) {
      expect(matchKnownModel(id)?.label).toMatch(/large/);
      expect(matchKnownModel(id)?.maxToolPresentation).toBe('full');
    }
    for (const id of ['Qwen3.5-35B-A3B', 'Qwen3.5-14B', 'Qwen3.5-24B']) {
      expect(matchKnownModel(id)?.label ?? '').not.toMatch(/small/);
    }
    expect(matchKnownModel('Qwen3.5-2B-Q8_0')?.label).toMatch(/small/);
    expect(matchKnownModel('Qwen3.5-4B')?.label).toMatch(/small/);
  });
});
