// What the Mesh does to a person's own text in a setting (a note, a tag name, a project's name): nothing, except what is dangerous.
import { describe, expect, it } from 'vitest';
import { cleanedSetting, readSettingValue } from '../../src/main/mesh/control/settings';

describe('text that is the person\'s own is kept exactly', () => {
  for (const [name, text] of [
    ['an emoji joined with a zero-width joiner', '👩‍💻 plans'], ['a variation selector', '❤️'], ['a flag made of tag characters', '🏴\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}'],
    ['Arabic with a right-to-left mark', 'مرحبا‏ بالعالم 123'], ['Hebrew with a left-to-right mark', 'שלום‎ עולם'], ['Persian with a zero-width non-joiner', 'می‌خواهم'], ['a run of spaces', 'a   b    c  '],
  ] as const) it(`${name}`, () => { expect(readSettingValue('label', text)).toBe(text); expect(cleanedSetting('label', text)).toBe(text); });
  it('a note keeps its line breaks, tabs and indentation', () => { const n = 'one\n\n  two\tthree  \n'; expect(readSettingValue('note', n)).toBe(n); });
  it('a Windows line break is stored as a plain one (and a device that holds it knows the Mesh already says so)', () => { expect(readSettingValue('note', 'a\r\nb')).toBe('a\nb'); expect(cleanedSetting('note', 'a\r\nb')).toBe('a\nb'); });
});

describe('what is dangerous is still dropped', () => {
  it('direction overrides and isolates, invisible filler, control characters and stray tag characters', () => {
    expect(readSettingValue('label', 'pay‮exe.txt')).toBe('payexe.txt');
    expect(readSettingValue('label', 'a⁦b⁩c')).toBe('abc');
    expect(readSettingValue('label', 'a​b⁠c﻿d')).toBe('abcd');
    expect(readSettingValue('label', 'a\u0000b\u0007c\nd')).toBe('abcd');
    expect(readSettingValue('label', 'aㅤb⠀c')).toBe('abc');
    expect(readSettingValue('label', 'hide\u{E0041}\u{E0042}')).toBe('hide');   // tag characters outside a flag sequence
  });
  it('a text with nothing visible is refused for a name, and allowed for a note', () => {
    expect(() => readSettingValue('label', '  ​ ')).toThrow();
    expect(readSettingValue('note', '')).toBe('');
  });
});
describe('the wait for a usage limit to reset', () => {
  it('travels with the chat, and can be cleared', () => {
    expect(readSettingValue('limitWait', '1766750400000')).toBe('1766750400000');
    expect(readSettingValue('limitWait', '')).toBe('');
  });
});
