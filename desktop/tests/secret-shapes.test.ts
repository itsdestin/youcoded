// pages sharing task 2: the sharing scanner and the bug-report redaction share one list of key shapes.
import { describe, it, expect } from 'vitest';
import { findSecretShapes, redactSecretShapes, SECRET_SHAPES } from '../src/main/secret-shapes';
import { redactLog } from '../src/main/dev-tools';

const SAMPLES = {
  github: 'ghp_' + 'a'.repeat(30),
  anthropic: 'sk-ant-' + 'b'.repeat(30),
  fineGrained: 'github_pat_' + 'c'.repeat(30),
  openrouter: 'sk-or-' + 'd'.repeat(24),
  openai: 'sk-proj-' + 'e'.repeat(30),
  google: 'AIza' + 'f'.repeat(35),
  slack: 'xoxb-' + '1234567890-abc',
  aws: 'AKIA' + 'A'.repeat(16),
  plaid: 'access-sandbox-' + '0123456789abcdef0123',
  jwt: 'eyJhbGciOiJI.eyJzdWIiOiIx.abcdefghijk',
  bearer: 'Bearer ' + 'z'.repeat(24),
};

describe('secret shapes', () => {
  for (const [name, sample] of Object.entries(SAMPLES)) {
    it(`the scanner and bug-report redaction both see a ${name} key`, () => {
      const text = `before ${sample} after`;
      expect(findSecretShapes(text).length).toBeGreaterThan(0);
      // redactLog is the bug-report path; it must remove exactly what the scanner finds.
      expect(redactLog(text, '').includes(sample)).toBe(false);
      expect(redactSecretShapes(text).includes(sample)).toBe(false);
    });
  }

  it('finds nothing in ordinary text', () => {
    expect(findSecretShapes('My budget: rent 1200, food 400. See https://example.com/page')).toEqual([]);
  });

  it('reports the line of a hit and never the secret itself', () => {
    const hits = findSecretShapes(`line one\nline two ${SAMPLES.github}\n`);
    expect(hits[0].line).toBe(2);
    expect(JSON.stringify(hits)).not.toContain(SAMPLES.github);
  });

  it('keeps redactLog output identical to the shared redaction for key text', () => {
    const text = Object.values(SAMPLES).join('\n');
    expect(redactLog(text, '')).toBe(redactSecretShapes(text));
  });

  it('lists every shape once (no duplicate patterns)', () => {
    const sources = SECRET_SHAPES.map(([re]) => re.source);
    expect(new Set(sources).size).toBe(sources.length);
  });
});
