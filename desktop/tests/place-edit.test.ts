import { describe, expect, it } from 'vitest';
import { countChanges, placeEdits } from '../src/renderer/components/ask-card/place-edit';

const FILE = 'one\ntwo\nthree\nfour\n';
const at = (old: string, next: string, file = FILE) => placeEdits(file, [{ old, new: next }])?.map((h) => [h.oldStart, h.lines]);

describe('placing an edit in its file', () => {
  it('shows whole lines with one unchanged line each side', () => {
    expect(at('hre', 'HRE')).toEqual([[2, [' two', '-three', '+tHREe', ' four']]]);
    expect(at('one', '1')).toEqual([[1, ['-one', '+1', ' two']]]);
    expect(at('four\n', '4\n')).toEqual([[3, [' three', '-four', '+4']]]);
  });
  it('shows lines that go or arrive', () => {
    expect(at('two\n', '')).toEqual([[1, [' one', '-two', ' three']]]);
    expect(at('two', 'two\nand a half')).toEqual([[1, [' one', ' two', '+and a half', ' three']]]);
    expect(at('two\n', 'TWO')).toEqual([[1, [' one', '-two', '-three', '+TWOthree', ' four']]]);
  });
  it('reads a Windows file the same', () => {
    expect(at('two', '2', 'one\r\ntwo\r\nthree')).toEqual([[1, [' one', '-two', '+2', ' three']]]);
  });
  it('keeps an empty first line', () => {
    expect(at('b', 'B', '\nb\n\nc')).toEqual([[1, [' ', '-b', '+B', ' ']]]);
  });
  it('places a second edit after the first one moved the lines', () => {
    const hunks = placeEdits(FILE, [{ old: 'one', new: 'one\nmore' }, { old: 'four', new: '4' }]);
    expect(hunks?.[1]).toMatchObject({ oldStart: 4, lines: [' three', '-four', '+4'] });
  });
  it('says nothing when the place is not certain', () => {
    expect(at('missing', 'x')).toBeUndefined();
    expect(at('o', 'x')).toBeUndefined();
    expect(at('', 'x')).toBeUndefined();
  });
  it('counts the lines', () => {
    expect(countChanges([{ old: 'a\nb', new: 'a\nc\nd' }])).toEqual({ added: 2, removed: 1 });
  });
});
