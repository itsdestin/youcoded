// @vitest-environment jsdom
// Clicking a sent "N comments · file" summary chip (it carries no commentId) opens the panel on the first
// open comment. `detail.handled` is set only when this listener opened something, so a closed file still
// falls through to jumpToRef's openFile.
import '@testing-library/jest-dom/vitest';
import { createRef } from 'react';
import { afterEach, beforeAll, beforeEach, describe, it, expect, vi } from 'vitest';
import { render, act } from '@testing-library/react';
import { ReadingHighlights } from '../src/renderer/components/comments/ReadingHighlights';
import { addComment, resolveComment, __resetDocCommentsStoreForTest } from '../src/renderer/state/doc-comments-store';
import { genRefId, type ComposeRef } from '../src/renderer/components/context-menu/compose-ref';

function summaryChipRef(path: string, fileName: string, count: number): ComposeRef {
  return {
    id: genRefId(), kind: 'doc', path, fileName,
    label: `${count} ${count === 1 ? 'comment' : 'comments'} · ${fileName}`,
  };
}

function dispatchJump(ref: ComposeRef): { ref: ComposeRef; handled: boolean } {
  const detail: { ref: ComposeRef; handled: boolean } = { ref, handled: false };
  window.dispatchEvent(new CustomEvent('youcoded:jump-to-ref', { detail }));
  return detail;
}

function mount(path: string, onOpenComments: (id?: string) => void) {
  const containerRef = createRef<HTMLDivElement>();
  render(
    <div ref={containerRef}>
      <ReadingHighlights containerRef={containerRef} path={path} onOpenComments={onOpenComments} />
    </div>,
  );
}

describe('a decoded summary-chip reference opens the comment panel on click', () => {
  it('opens the panel focused on the first still-open comment, and marks the event handled', () => {
    const path = 'test-fixtures/f3-click-open.md';
    const openId = addComment(path, 'quote one', path);
    const resolvedId = addComment(path, 'quote two', path);
    resolveComment(resolvedId, 'user');

    const onOpenComments = vi.fn();
    mount(path, onOpenComments);

    const detail = dispatchJump(summaryChipRef(path, 'f3-click-open.md', 2));

    expect(onOpenComments).toHaveBeenCalledWith(openId);
    expect(detail.handled).toBe(true);
  });

  it('a summary chip for a different, closed file is left unhandled — jumpToRef still opens it', () => {
    const openPath = 'test-fixtures/f3-click-this-one-is-open.md';
    const onOpenComments = vi.fn();
    mount(openPath, onOpenComments);

    // Nothing in THIS viewer is mounted for the closed file's path, so the
    // listener must not claim the event.
    const detail = dispatchJump(summaryChipRef('docs/some-other-closed-file.md', 'x.md', 1));

    expect(onOpenComments).not.toHaveBeenCalled();
    expect(detail.handled).toBe(false);
  });

  it('a summary chip whose file IS open but has nothing open right now is also left unhandled', () => {
    const path = 'test-fixtures/f3-click-nothing-open.md';
    const onlyId = addComment(path, 'quote', path);
    resolveComment(onlyId, 'user');

    const onOpenComments = vi.fn();
    mount(path, onOpenComments);

    const detail = dispatchJump(summaryChipRef(path, 'f3-click-nothing-open.md', 1));

    expect(onOpenComments).not.toHaveBeenCalled();
    expect(detail.handled).toBe(false);
  });
});

// The twin of CommentsMargin.test.tsx's render-cost pin: both share useQuoteMarks, whose per-mark cost
// dominates. The wall-clock budget only stops the default timeout firing on a loaded machine; the
// assertion reads no clock.
const STRESS_TEST_BUDGET_MS = 90_000;

describe('ReadingHighlights — render cost at a realistic high comment count', () => {
  it('mounts against 1,000 comments in one pass, with cost growing in line with the count', () => {
    // Counts document text nodes visited, not time: the engine's helper threads inflate CPU time with load.
    // The pass reads the text once, so 1,000 comments visit about 10x the nodes of 100; rewalking the document
    // per comment would be about 100x.
    const mountWith = (path: string, count: number) => {
      // One <p> per quote — see CommentsMargin.test.tsx's own note on why a
      // rendered document is many block elements, not one flat text blob.
      const content = document.createElement('div');
      for (let i = 0; i < count; i++) {
        const p = document.createElement('p');
        p.textContent = `filler filler Q${i}filler filler`;
        content.appendChild(p);
      }
      document.body.appendChild(content);
      for (let i = 0; i < count; i++) {
        addComment(path, `Q${i}filler`, 'label', { prefix: '', suffix: '', occurrence: 0 });
      }

      const containerRef = createRef<HTMLDivElement>();
      (containerRef as { current: HTMLElement | null }).current = content;
      // Count the document text nodes the pass visits (the walker every text scan goes through).
      const walkerProto = Object.getPrototypeOf(document.createTreeWalker(content)) as { nextNode: () => Node | null };
      const realNextNode = walkerProto.nextNode;
      let visits = 0;
      walkerProto.nextNode = function (this: unknown) { visits++; return realNextNode.call(this); };
      let unmount: () => void;
      try {
        ({ unmount } = render(<ReadingHighlights containerRef={containerRef} path={path} onOpenComments={vi.fn()} />));
      } finally { walkerProto.nextNode = realNextNode; }
      // Every comment anchored — proves the full pass actually ran, not an
      // early bail-out.
      expect(content.querySelectorAll('mark')).toHaveLength(count);
      unmount();
      content.remove();
      __resetDocCommentsStoreForTest();
      return visits;
    };
    // A count is the same every run, so one trial each is enough (no best-of-N to absorb noise).
    // Warm-up mount first, so one-time module init does not land on the measured mount.
    mountWith('stress/warmup.md', 50);
    const small = mountWith('stress/100-comments.md', 100);
    const large = mountWith('stress/1000-comments.md', 1000);
    // Linear is ~10x; a pass that rewalked the document per comment is ~100x. 30x sits well clear of both.
    expect(large / Math.max(small, 1)).toBeLessThan(30);
  }, STRESS_TEST_BUDGET_MS);
});

describe('the menu that opens on a released selection', () => {
  // jsdom draws nothing, so a text range has no on-screen boxes; the menu only needs some position to open at.
  beforeAll(() => {
    Range.prototype.getClientRects ??= (() => []) as unknown as Range['getClientRects'];
    Range.prototype.getBoundingClientRect ??= (() => new DOMRect(0, 0, 10, 10)) as Range['getBoundingClientRect'];
  });
  // jsdom (unlike a browser) clears a text selection when the menu takes focus, then announces that late — which
  // would race every assertion here. Focus is not what these tests are about.
  let focusSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => { focusSpy = vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(() => {}); });
  afterEach(() => { focusSpy.mockRestore(); getSelection()?.removeAllRanges(); });
  // WHY: the browser announces a selection change as its own event a moment later. Picked and released quickly on a
  // busy machine, the announcement for the SAME selection arrived after the menu opened and closed it.
  async function openMenuOnSelection() {
    const containerRef = createRef<HTMLDivElement>();
    const utils = render(
      <div ref={containerRef} data-artifact-viewer="">
        <div data-testid="inner-scroller" style={{ overflowX: 'auto' }}><p>First line of the document, long enough to select.</p></div>
        <p>Second line of the document, also long enough.</p>
        <ReadingHighlights containerRef={containerRef} path="test-fixtures/selection-menu.md" onOpenComments={() => {}} />
      </div>,
    );
    // Stands in for the chat panel: a scroller beside the file, not around it.
    const beside = document.createElement('div');
    utils.container.appendChild(beside);
    const [first, second] = Array.from(utils.container.querySelectorAll('p'));
    const range = document.createRange();
    range.selectNodeContents(first.firstChild!);
    getSelection()!.removeAllRanges();
    getSelection()!.addRange(range);
    await act(async () => {
      first.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
      first.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
    });
    await vi.waitFor(() => expect(document.querySelector('[role=menu]')).not.toBeNull());
    return { second, beside, inner: utils.getByTestId('inner-scroller') };
  }

  it('stays open when the selection-changed event arrives late for the same selection', async () => {
    await openMenuOnSelection();
    await act(async () => { document.dispatchEvent(new Event('selectionchange')); });
    expect(document.querySelector('[role=menu]')).not.toBeNull();
  });

  it('closes when the selection really changes', async () => {
    const { second } = await openMenuOnSelection();
    await act(async () => {
      const r = document.createRange();
      r.selectNodeContents(second.firstChild!);
      getSelection()!.removeAllRanges();
      getSelection()!.addRange(r);
      document.dispatchEvent(new Event('selectionchange'));
    });
    expect(document.querySelector('[role=menu]')).toBeNull();
  });

  it('closes when the selection is cleared', async () => {
    await openMenuOnSelection();
    await act(async () => {
      getSelection()!.removeAllRanges();
      document.dispatchEvent(new Event('selectionchange'));
    });
    expect(document.querySelector('[role=menu]')).toBeNull();
  });

  it('stays open when a scroller beside the file (the chat) scrolls', async () => {
    const { beside } = await openMenuOnSelection();
    await act(async () => { beside.dispatchEvent(new Event('scroll')); });
    expect(document.querySelector('[role=menu]')).not.toBeNull();
  });

  it('closes when a scroller inside the file that holds the words scrolls (a wide table)', async () => {
    const { inner } = await openMenuOnSelection();
    await act(async () => { inner.dispatchEvent(new Event('scroll')); });
    expect(document.querySelector('[role=menu]')).toBeNull();
  });
});
