// @vitest-environment jsdom
// use-quote-marks.ts on the real `resolveSelector`: a repeated phrase resolves to the saved
// copy, moved text still anchors, deleted text goes detached but stays listed, settled passes
// reach a fixed point.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useQuoteMarks, MAX_ANCHOR_TEXT_CHARS } from '../src/renderer/components/comments/use-quote-marks';
import {
  addComment,
  commentsForPath,
  useDocComments,
  __resetDocCommentsStoreForTest,
} from '../src/renderer/state/doc-comments-store';
import { quoteContextAt } from '../src/shared/doc-comments-anchor';

afterEach(() => {
  __resetDocCommentsStoreForTest();
  document.body.innerHTML = '';
});

function mountRoot(source: 'rendered' | 'raw' | 'sheet', fill: (root: HTMLElement) => void): HTMLElement {
  const root = document.createElement('div');
  root.setAttribute('data-artifact-source', source);
  fill(root);
  document.body.appendChild(root);
  return root;
}

describe('use-quote-marks — real anchoring (resolveSelector)', () => {
  it('a repeated phrase resolves to the exact copy it was saved from, not the first', () => {
    const path = 'test-fixtures/repeated.md';
    const fullText = 'first AAA here. second AAA here.';
    const secondStart = fullText.lastIndexOf('AAA');
    const ctx = quoteContextAt(fullText, secondStart, secondStart + 'AAA'.length);
    addComment(path, 'AAA', 'label', { prefix: ctx.prefix, suffix: ctx.suffix, occurrence: ctx.occurrence });

    const root = mountRoot('rendered', (r) => { r.textContent = fullText; });
    const containerRef = { current: root };

    const { result } = renderHook(() => useQuoteMarks(containerRef, commentsForPath(path)));

    expect(result.current.size).toBe(1);
    const segs = [...result.current.values()][0];
    expect(segs).toHaveLength(1);
    // The wrapped "AAA" is the SECOND copy: its preceding sibling text node
    // ends in "second ", not "first ".
    expect(segs[0].previousSibling?.textContent).toContain('second');
    expect(commentsForPath(path)[0].status).toBe('anchored');
  });

  it('text that moved elsewhere in the document still resolves (status stays anchored)', () => {
    const path = 'test-fixtures/moved.md';
    const original = 'Some intro. TARGET phrase in old spot. trailing.';
    const start = original.indexOf('TARGET phrase');
    const ctx = quoteContextAt(original, start, start + 'TARGET phrase'.length);
    addComment(path, 'TARGET phrase', 'label', { prefix: ctx.prefix, suffix: ctx.suffix, occurrence: ctx.occurrence });

    const moved = 'Totally different neighbors now. TARGET phrase in a new place, unrelated to before.';
    const root = mountRoot('rendered', (r) => { r.textContent = moved; });
    const containerRef = { current: root };

    const { result } = renderHook(() => useQuoteMarks(containerRef, commentsForPath(path)));

    expect(result.current.size).toBe(1);
    const seg = [...result.current.values()][0][0];
    expect(seg.textContent).toBe('TARGET phrase');
    expect(commentsForPath(path)[0].status).toBe('anchored');
  });

  it('deleted text resolves to detached, has no highlight, and stays in the list', () => {
    const path = 'test-fixtures/deleted.md';
    addComment(path, 'this text will be removed entirely', 'label', { prefix: '', suffix: '', occurrence: 0 });

    const root = mountRoot('rendered', (r) => { r.textContent = 'Completely different content now.'; });
    const containerRef = { current: root };

    const { result } = renderHook(() => useQuoteMarks(containerRef, commentsForPath(path)));

    expect(result.current.size).toBe(0); // no highlight
    expect(commentsForPath(path)).toHaveLength(1); // still listed (R6)
    expect(commentsForPath(path)[0].status).toBe('detached');
  });

  // Drawing a highlight splits its text run, so a second comment later in the same run must
  // follow its position into the right piece.
  it('two comments in one run of text both get highlights, whatever order they were made in', () => {
    const path = 'test-fixtures/same-run.md';
    const fullText = 'Beta opens on March 10, with the public launch on April 7.';
    addComment(path, 'Beta opens on March 10', 'label', { prefix: '', suffix: '', occurrence: 0 });
    addComment(path, ', with the public launch on April 7.', 'label', { prefix: '', suffix: '', occurrence: 0 });

    const root = mountRoot('rendered', (r) => { r.textContent = fullText; });
    const containerRef = { current: root };
    const { result } = renderHook(() => useQuoteMarks(containerRef, commentsForPath(path)));

    const texts = commentsForPath(path).map((c) => result.current.get(c.id)?.map((m) => m.textContent).join(''));
    expect(texts).toEqual(['Beta opens on March 10', ', with the public launch on April 7.']);
    // The returned map keeps the comments' own order.
    expect([...result.current.keys()]).toEqual(commentsForPath(path).map((c) => c.id));
  });

  it('a comment inside another keeps both highlights whole, in either order', () => {
    for (const [first, second] of [['outer', 'inner'], ['inner', 'outer']]) {
      __resetDocCommentsStoreForTest();
      const path = `test-fixtures/nested-${first}.md`;
      const fullText = 'The launch moves to April 21 if the beta finds problems.';
      const quotes: Record<string, string> = { outer: 'moves to April 21 if the beta', inner: 'April 21' };
      addComment(path, quotes[first], 'label', { prefix: '', suffix: '', occurrence: 0 });
      addComment(path, quotes[second], 'label', { prefix: '', suffix: '', occurrence: 0 });

      const root = mountRoot('rendered', (r) => { r.textContent = fullText; });
      const containerRef = { current: root };
      const { result, unmount } = renderHook(() => useQuoteMarks(containerRef, commentsForPath(path)));

      const texts = commentsForPath(path).map((c) => result.current.get(c.id)?.map((m) => m.textContent).join(''));
      expect(texts).toEqual([quotes[first], quotes[second]]);
      // Taking the highlights away puts the page back exactly as it was.
      unmount();
      expect(root.textContent).toBe(fullText);
      expect(root.querySelector('mark')).toBeNull();
      root.remove();
    }
  });

  it('a "raw" plain-text viewer resolves against the <pre>, the same root build-menu.ts captured context from', () => {
    const path = 'test-fixtures/plain.txt';
    const fullText = 'alpha beta GAMMA delta';
    const start = fullText.indexOf('GAMMA');
    const ctx = quoteContextAt(fullText, start, start + 'GAMMA'.length);
    addComment(path, 'GAMMA', 'label', { prefix: ctx.prefix, suffix: ctx.suffix, occurrence: ctx.occurrence });

    const root = mountRoot('raw', (r) => {
      const pre = document.createElement('pre');
      pre.textContent = fullText;
      r.appendChild(pre);
    });
    const containerRef = { current: root };

    const { result } = renderHook(() => useQuoteMarks(containerRef, commentsForPath(path)));

    expect(result.current.size).toBe(1);
    expect(commentsForPath(path)[0].status).toBe('anchored');
  });

  it('a cell comment on the active sheet resolves as anchored', () => {
    const path = 'test-fixtures/sheet.xlsx';
    addComment(path, '42', 'label', { cell: 'C4', sheet: 'Q3' });

    const root = mountRoot('sheet', (r) => {
      r.innerHTML = '<div data-sheet="Q3"><table><tbody><tr><td data-cell="C4">42</td></tr></tbody></table></div>';
    });
    const containerRef = { current: root };

    const { result } = renderHook(() => useQuoteMarks(containerRef, commentsForPath(path)));

    expect(result.current.size).toBe(1);
    expect(commentsForPath(path)[0].status).toBe('anchored');
  });

  it('a cell comment whose cell was deleted from the active sheet resolves as detached', () => {
    const path = 'test-fixtures/sheet-deleted-cell.xlsx';
    addComment(path, '42', 'label', { cell: 'Z99', sheet: 'Q3' });

    const root = mountRoot('sheet', (r) => {
      r.innerHTML = '<div data-sheet="Q3"><table><tbody><tr><td data-cell="C4">42</td></tr></tbody></table></div>';
    });
    const containerRef = { current: root };

    const { result } = renderHook(() => useQuoteMarks(containerRef, commentsForPath(path)));

    expect(result.current.size).toBe(0);
    expect(commentsForPath(path)[0].status).toBe('detached');
  });

  it('a cell comment on a DIFFERENT (not currently active) sheet tab is left unjudged, not detached', () => {
    const path = 'test-fixtures/sheet-other-tab.xlsx';
    addComment(path, '99', 'label', { cell: 'B2', sheet: 'By rep' });

    // Only "Q3" is rendered right now — "By rep" isn't the active tab.
    const root = mountRoot('sheet', (r) => {
      r.innerHTML = '<div data-sheet="Q3"><table><tbody><tr><td data-cell="C4">42</td></tr></tbody></table></div>';
    });
    const containerRef = { current: root };

    renderHook(() => useQuoteMarks(containerRef, commentsForPath(path)));

    // No DOM evidence either way for a tab that isn't showing — status is
    // left alone (still undefined), never wrongly flipped to 'detached'.
    expect(commentsForPath(path)[0].status).toBeUndefined();
  });

  it('reaches a fixed point instead of re-marking on every settle pass', () => {
    const path = 'test-fixtures/storm.md';
    addComment(path, 'hello world', 'label', { prefix: '', suffix: '', occurrence: 0 });

    const root = mountRoot('rendered', (r) => { r.textContent = 'say hello world to everyone'; });
    const containerRef = { current: root };

    const { result, rerender } = renderHook(
      ({ comments }) => useQuoteMarks(containerRef, comments),
      { initialProps: { comments: commentsForPath(path) } },
    );
    expect(result.current.size).toBe(1);
    const settledStatus = commentsForPath(path)[0].status;
    expect(settledStatus).toBe('anchored');

    // A fresh comments array each render must not oscillate or grow.
    for (let i = 0; i < 5; i++) {
      rerender({ comments: commentsForPath(path) });
    }
    expect(commentsForPath(path)[0].status).toBe(settledStatus);
    expect(result.current.size).toBe(1);
  });

  // Past MAX_ANCHOR_TEXT_CHARS the status is 'unchecked', not unset.
  it('marks a text comment "unchecked" (not silently unset) once the document is past the size bound', () => {
    const path = 'test-fixtures/oversized.md';
    addComment(path, 'needle', 'label', { prefix: '', suffix: '', occurrence: 0 });
    const oversized = 'x'.repeat(MAX_ANCHOR_TEXT_CHARS + 1);
    const root = mountRoot('rendered', (r) => { r.textContent = oversized; });
    const containerRef = { current: root };

    const { result } = renderHook(() => useQuoteMarks(containerRef, commentsForPath(path)));

    expect(result.current.size).toBe(0); // no highlight — same as detached
    expect(commentsForPath(path)[0].status).toBe('unchecked');
  });

  // A placeholder's interaction text ("Image from … · Show") must not be searched, or an empty
  // context ties to that earlier "MARKER" inside the button.
  it('excludes an interaction-state placeholder from the text resolveSelector searches', () => {
    const path = 'test-fixtures/placeholder.md';
    addComment(path, 'MARKER', 'label', { prefix: '', suffix: '', occurrence: 0 });

    const root = mountRoot('rendered', (r) => {
      r.append(document.createTextNode('start '));
      const placeholder = document.createElement('button');
      placeholder.setAttribute('data-anchor-skip', '');
      placeholder.textContent = 'Image from example.com · Show MARKER';
      r.appendChild(placeholder);
      r.append(document.createTextNode(' MARKER end'));
    });
    const containerRef = { current: root };

    const { result } = renderHook(() => useQuoteMarks(containerRef, commentsForPath(path)));

    expect(result.current.size).toBe(1);
    const seg = [...result.current.values()][0][0];
    // The mark wraps the REAL "MARKER" in ordinary trailing text — never the
    // decoy one inside the skipped placeholder button.
    expect(seg.closest('button')).toBeNull();
    expect(commentsForPath(path)[0].status).toBe('anchored');
  });
});

// Typing in a note or reply must not re-run the anchoring pass.
describe('use-quote-marks — typing in a comment does not re-anchor (F4)', () => {
  it('a keystroke that only changes a comment\'s text never re-runs the anchoring pass', () => {
    const path = 'test-fixtures/keystroke.md';
    const id = addComment(path, 'hello world', 'label', { prefix: '', suffix: '', occurrence: 0 });
    const root = mountRoot('rendered', (r) => { r.textContent = 'say hello world to everyone'; });
    const containerRef = { current: root };

    const { result, rerender } = renderHook(
      ({ comments }) => useQuoteMarks(containerRef, comments),
      { initialProps: { comments: commentsForPath(path) } },
    );
    expect(result.current.size).toBe(1);

    const spy = vi.spyOn(document, 'createTreeWalker');
    const { result: api } = renderHook(() => useDocComments(path));
    for (const ch of 'hi') {
      act(() => { api.current.setCommentText(id, (commentsForPath(path)[0]?.text ?? '') + ch); });
      rerender({ comments: commentsForPath(path) });
    }

    expect(commentsForPath(path)[0].text).toBe('hi');
    expect(spy).not.toHaveBeenCalled(); // no re-anchor pass at all
    expect(result.current.size).toBe(1); // unchanged, still anchored
    spy.mockRestore();
  });
});
