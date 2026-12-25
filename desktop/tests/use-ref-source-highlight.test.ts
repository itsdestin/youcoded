// @vitest-environment jsdom
// The sent "N comments · file" summary chip carries no `commentIds` on the wire, so hovering
// it highlights every open comment on the path from the live store (`isSummaryChipRef`).
import { describe, it, expect, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { rangeFor, useRefSourceHighlight } from '../src/renderer/components/comments/use-ref-source-highlight';
import { addComment, resolveComment } from '../src/renderer/state/doc-comments-store';
import { genRefId, jumpToRef, type ComposeRef } from '../src/renderer/components/context-menu/compose-ref';

function container(text: string): HTMLElement {
  const el = document.createElement('div');
  el.textContent = text;
  document.body.appendChild(el);
  return el;
}

/** The exact shape `decodeRefPayload` produces for a summary chip — no
 *  quote/commentId/commentIds/cell/lineRange, just a path and label. */
function summaryChipRef(path: string, fileName: string, count: number): ComposeRef {
  return {
    id: genRefId(), kind: 'doc', path, fileName,
    label: `${count} ${count === 1 ? 'comment' : 'comments'} · ${fileName}`,
  };
}

describe('a decoded summary-chip reference highlights every currently open comment', () => {
  it('returns one range per open comment and skips resolved ones', () => {
    const path = 'test-fixtures/f3-hover-open.md';
    addComment(path, 'first open quote', path);
    addComment(path, 'second open quote', path);
    const resolvedId = addComment(path, 'a resolved quote', path);
    resolveComment(resolvedId, 'user');

    const root = container('first open quote — second open quote — a resolved quote');
    const ref = summaryChipRef(path, 'f3-hover-open.md', 3);
    const result = rangeFor(root, ref);

    expect(Array.isArray(result)).toBe(true);
    const ranges = result as Range[];
    expect(ranges).toHaveLength(2);
    expect(ranges.map((r) => r.toString())).toEqual(['first open quote', 'second open quote']);
  });

  it('a summary chip for a path with nothing open highlights nothing', () => {
    const path = 'test-fixtures/f3-hover-all-resolved.md';
    const id = addComment(path, 'only quote', path);
    resolveComment(id, 'user');

    const root = container('only quote is here');
    const ref = summaryChipRef(path, 'f3-hover-all-resolved.md', 1);
    expect(rangeFor(root, ref)).toBeNull();
  });

  it('does not treat an ordinary ephemeral doc-quote reference as a summary chip', () => {
    // An "Ask about this" ref always carries a quote — `isSummaryChipRef`
    // must not misfire on it and substitute the store's comments instead of
    // the ref's own quote.
    const root = container('the real quoted sentence sits here');
    const ref: ComposeRef = {
      id: genRefId(), kind: 'doc', path: 'docs/notes.md', fileName: 'notes.md',
      quote: 'the real quoted sentence', label: '“the real quoted sentence”',
    };
    const result = rangeFor(root, ref);
    expect(result).not.toBeNull();
    expect(Array.isArray(result)).toBe(false);
    expect((result as Range).toString()).toBe('the real quoted sentence');
  });
});

describe('a jump into a document that is still being drawn', () => {
  it('waits out the drawing, however long, then scrolls to the text', () => {
    vi.useFakeTimers();
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    const root = container('the first part');
    root.setAttribute('data-doc-loading', '');
    const ref: ComposeRef = { id: genRefId(), kind: 'doc', path: 'long.docx', fileName: 'long.docx', quote: 'the last part', label: 'x' };
    jumpToRef(ref, () => {}); // no viewer open yet, so it waits as a pending jump
    const view = renderHook(() => useRefSourceHighlight({ current: root }, 'long.docx'));
    vi.advanceTimersByTime(20_000);
    root.append(' and the last part');
    root.removeAttribute('data-doc-loading');
    vi.advanceTimersByTime(200);
    expect(scroll).toHaveBeenCalledTimes(1);
    view.unmount();
    vi.useRealTimers();
  });
});
