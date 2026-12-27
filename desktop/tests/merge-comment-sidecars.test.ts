// Two devices comment on one synced file at once: nothing either did is lost.
import { describe, it, expect } from 'vitest';
import { mergeCommentSidecars } from '../src/main/doc-comments/merge-sidecars';

const c = (id: string, at: number, o: Record<string, unknown> = {}) => ({ id, path: 'a.md', selector: {}, text: id, author: { kind: 'user' }, createdAt: at, replies: [], resolved: false, history: [], ...o });
const file = (...comments: unknown[]) => JSON.stringify({ version: 1, comments });
const merged = (base: string | null, a: string, b: string) => {
  const one = mergeCommentSidecars(base, a, b)!;
  expect(mergeCommentSidecars(base, b, a)).toBe(one);
  return JSON.parse(one).comments as Array<{ id: string; text: string; resolved: boolean; replies: Array<{ id: string; text: string }> }>;
};

describe('two devices and one comments file', () => {
  it('keeps both new comments, also when the file is new on both', () => {
    expect(merged(null, file(c('one', 1)), file(c('two', 2))).map((x) => x.id)).toEqual(['one', 'two']);
  });
  it('keeps both replies, even when both numbered theirs the same', () => {
    const reply = (text: string, at: number) => ({ id: 'x-r1', author: { kind: 'user' }, text, createdAt: at });
    const out = merged(file(c('x', 1)), file(c('x', 1, { replies: [reply('mine', 2)] })), file(c('x', 1, { replies: [reply('yours', 3)] })));
    expect(out[0].replies.map((r: { id: string; text: string }) => [r.id, r.text])).toEqual([['x-r1', 'mine'], ['x-r2', 'yours']]);
  });
  it('a delete stands against an untouched copy, and gives way to a changed one', () => {
    const base = file(c('x', 1), c('y', 2));
    expect(merged(base, file(c('y', 2)), base).map((x) => x.id)).toEqual(['y']);
    expect(merged(base, file(c('y', 2)), file(c('x', 1, { text: 'edited' }), c('y', 2))).map((x) => x.id)).toEqual(['x', 'y']);
  });
  it('the latest resolve or reopen says how it stands', () => {
    const ev = (action: string, at: number) => ({ by: { kind: 'user' }, at, action });
    const out = merged(file(c('x', 1)), file(c('x', 1, { resolved: true, history: [ev('resolved', 5)] })), file(c('x', 1, { history: [ev('resolved', 2), ev('reopened', 9)] })));
    expect(out[0].resolved).toBe(false);
  });
  it('gives up on a file it cannot read', () => {
    expect(mergeCommentSidecars(null, '{', file())).toBeNull();
  });
});
