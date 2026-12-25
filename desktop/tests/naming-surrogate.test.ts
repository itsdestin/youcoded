import { describe, it, expect } from 'vitest';
import { normalizeManualName, sanitizeAutoName, basicNameFrom, parseNamingRecord, emptyNamingRecord } from '../src/main/conversations/naming-core';

// No lone surrogate halves allowed in any stored name.
const lone = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

describe('names never end in half an emoji', () => {
  it('manual', () => expect(lone.test(normalizeManualName('a'.repeat(159) + '😀'))).toBe(false));
  it('auto', () => expect(lone.test(sanitizeAutoName('a'.repeat(59) + '😀 tail'))).toBe(false));
  it('basic', () => expect(lone.test(basicNameFrom('a'.repeat(47) + '😀' + 'b'.repeat(10)))).toBe(false));
  it('parse', () => {
    const r = { ...emptyNamingRecord('x', 'p'), manual: 'a'.repeat(159) + '😀', auto: 'a'.repeat(59) + '😀' };
    const p = parseNamingRecord(JSON.stringify(r))!;
    expect(lone.test(p.manual) || lone.test(p.auto)).toBe(false);
  });
});
