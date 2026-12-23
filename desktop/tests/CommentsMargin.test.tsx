// @vitest-environment jsdom
// CommentsMargin with a comment whose text/cell cannot be found, and its render cost at high counts.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { act, render, cleanup, renderHook } from '@testing-library/react';
import { CommentsMargin } from '../src/renderer/components/comments/CommentsMargin';
import {
  addComment,
  useDocComments,
  __resetDocCommentsStoreForTest,
} from '../src/renderer/state/doc-comments-store';

// The elden-ring golden fixture (a REAL captured file, not a seeded test quote) has 315 comments on its single busiest
// sheet. `__dirname` (not `import.meta.url`/`.pathname` — test-suite-hygiene.md's Windows-path rule).
const ELDEN_FIXTURE_PATH = join(__dirname, 'fixtures', 'doc-comments', 'golden', 'elden-ring-completionist-checklist.json');
function eldenBossListCellComments(): Array<{ cell: string; sheet: string }> {
  const raw = JSON.parse(readFileSync(ELDEN_FIXTURE_PATH, 'utf8')) as {
    comments: Array<{ selector: { kind: string; selector: { cell: string; sheet: string } } }>;
  };
  return raw.comments
    .filter((c) => c.selector.kind === 'cell' && c.selector.selector.sheet === 'Boss List')
    .map((c) => ({ cell: c.selector.selector.cell, sheet: c.selector.selector.sheet }));
}

afterEach(() => {
  __resetDocCommentsStoreForTest();
  cleanup();
  document.body.innerHTML = '';
});

/** Mounts the "document" text CommentsMargin's own useQuoteMarks anchors
 *  against — a plain div, same shape use-quote-marks.test.tsx's own
 *  `mountRoot` uses, independent of the CommentsMargin React tree itself. */
function mountContent(text: string): HTMLDivElement {
  const root = document.createElement('div');
  root.textContent = text;
  document.body.appendChild(root);
  return root;
}

// Gives an `addComment`-ed draft its text through the hook, so it renders as a real comment.
function writeNote(path: string, id: string, text: string): void {
  const { result } = renderHook(() => useDocComments(path));
  act(() => { result.current.setCommentText(id, text); });
}

describe('CommentsMargin — a comment resolveSelector could not anchor', () => {
  it('wide mode: groups the detached comment after every anchored one, in document order', () => {
    const path = 'doc.md';
    const content = mountContent('alpha ANCHORED beta gamma');
    const anchoredId = addComment(path, 'ANCHORED', 'label', { prefix: '', suffix: '', occurrence: 0 });
    const detachedId = addComment(path, 'text that was deleted', 'label', { prefix: '', suffix: '', occurrence: 0 });
    writeNote(path, anchoredId, 'This is the anchored note.');
    writeNote(path, detachedId, 'This is the detached note.');

    const containerRef = { current: content };
    const { container } = render(<CommentsMargin containerRef={containerRef} path={path} />);

    const text = container.textContent ?? '';
    expect(text.indexOf('This is the anchored note.')).toBeGreaterThanOrEqual(0);
    expect(text.indexOf('This is the detached note.')).toBeGreaterThan(text.indexOf('This is the anchored note.'));
    // §2.3: no highlight is ever drawn for the detached one — the anchored
    // comment gets exactly one <mark>, never two.
    expect(content.querySelectorAll('mark')).toHaveLength(1);
  });

  it('clicking the detached comment\'s card never tries to scroll to a highlight', () => {
    const path = 'doc2.md';
    const content = mountContent('nothing matches here');
    const detachedId = addComment(path, 'text nobody will find', 'label', { prefix: '', suffix: '', occurrence: 0 });
    writeNote(path, detachedId, 'A note on missing text.');

    const containerRef = { current: content };
    const { container } = render(<CommentsMargin containerRef={containerRef} path={path} />);

    // jsdom has no real scrollIntoView; stub it so a call is observable.
    const calls: HTMLElement[] = [];
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = vi.fn(function (this: HTMLElement) { calls.push(this); });

    const card = container.querySelector('[data-comments-list] > div') as HTMLElement;
    expect(card).toBeTruthy();
    act(() => { card.click(); });

    // No <mark> exists for this comment at all (nothing to scroll to), and
    // nothing inside the document's own content root was asked to scroll —
    // only the card's own scroll-into-view-in-the-list call may fire.
    expect(content.querySelectorAll('mark')).toHaveLength(0);
    expect(calls.filter((el) => content.contains(el))).toHaveLength(0);
    Element.prototype.scrollIntoView = original;
  });

  it('a detached comment is still counted as OPEN (Ask Your Assistant / summary counts)', () => {
    const path = 'doc4.md';
    const content = mountContent('irrelevant document text');
    const detachedId = addComment(path, 'vanished quote', 'label', { prefix: '', suffix: '', occurrence: 0 });
    writeNote(path, detachedId, 'still an open comment');

    const { result } = renderHook(() => useDocComments(path));
    expect(result.current.comments).toHaveLength(1);
    const [c] = result.current.comments;
    expect(c.resolved).toBe(false); // counted wherever code filters on `!resolved`, unaffected by `status`
    void content;
  });
});

// Every comment stays mounted (each is scrolled to from its highlight, so no chunking). These measure the
// cost instead: 1,000 synthetic comments, and the golden fixture's busiest sheet (315 cell comments). The
// wall-clock budget is wide because a loaded full run inflates wall time far past CPU time.
const STRESS_TEST_BUDGET_MS = 90_000;

describe('CommentsMargin — render cost at a realistic high comment count', () => {
  it('renders 1,000 text comments in one pass, with work growing in line with the count', () => {
    // Counts document text nodes visited, not time: time grows with machine load. One pass reads the text
    // once, so 1,000 comments visit about 10x the nodes of 100; per-comment rewalking would be about 100x.
    const mountWith = (path: string, count: number) => {
      // One <p> per quote: a rendered markdown document is many block elements, never one flat
      // text blob, so this is the realistic DOM shape.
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
      const containerRef = { current: content };
      // Count the text nodes the pass visits (the walker every text scan goes through).
      const walkerProto = Object.getPrototypeOf(document.createTreeWalker(content)) as { nextNode: () => Node | null };
      const realNextNode = walkerProto.nextNode;
      let visits = 0;
      walkerProto.nextNode = function (this: unknown) { visits++; return realNextNode.call(this); };
      let rendered: ReturnType<typeof render>;
      try {
        rendered = render(<CommentsMargin containerRef={containerRef} path={path} />);
      } finally { walkerProto.nextNode = realNextNode; }
      // Every comment anchored: proves the full pass ran, not an early bail-out.
      expect(content.querySelectorAll('mark')).toHaveLength(count);
      expect(rendered.container.querySelectorAll('[data-comments-list] > div')).toHaveLength(count);
      rendered.unmount();
      content.remove();
      return visits;
    };
    // Warm-up first, so one-time module init does not land on a measured mount.
    mountWith('stress/warmup.md', 50);
    const small = mountWith('stress/100-comments.md', 100);
    const large = mountWith('stress/1000-comments.md', 1000);
    expect(large / Math.max(small, 1)).toBeLessThan(30);
  }, STRESS_TEST_BUDGET_MS);

  it('renders the elden-ring fixture\'s busiest real sheet (315 cell comments), with cost growing in line with the count', () => {
    // Compares a 60-comment subset of this fixture with all of it in one run, rather than a fixed ceiling.
    const allCellComments = eldenBossListCellComments();
    expect(allCellComments.length).toBeGreaterThan(300); // the real number this test exists to cover — see fixture read above
    const SMALL_COUNT = 60;

    // A path per mount: addComment always appends.
    const mountWith = (pathSuffix: string, cellComments: Array<{ cell: string; sheet: string }>) => {
      const path = `reports/elden-ring-completionist-checklist-${pathSuffix}.xlsx`;
      // A minimal stand-in for XlsxView's rendered grid: one <td data-cell>
      // per commented cell, all under one data-sheet container — the exact
      // shape use-quote-marks.ts's cellSelector/cellStatus query against.
      const grid = document.createElement('div');
      grid.setAttribute('data-sheet', 'Boss List');
      for (const { cell } of cellComments) {
        const td = document.createElement('td');
        td.setAttribute('data-cell', cell);
        grid.appendChild(td);
      }
      document.body.appendChild(grid);

      for (const { cell, sheet } of cellComments) {
        addComment(path, '', 'label', { cell, sheet });
      }

      const containerRef = { current: grid };
      // Counts document searches (querySelector/All), not time, which grows with load. The pass makes a fixed
      // handful per comment; one per cell per comment would multiply by the cell count.
      const proto = Element.prototype;
      const realOne = proto.querySelector;
      const realAll = proto.querySelectorAll;
      let searches = 0;
      proto.querySelector = function (this: Element, sel: string) { searches++; return realOne.call(this, sel); } as typeof realOne;
      proto.querySelectorAll = function (this: Element, sel: string) { searches++; return realAll.call(this, sel); } as typeof realAll;
      let rendered: ReturnType<typeof render>;
      try {
        rendered = render(<CommentsMargin containerRef={containerRef} path={path} />);
      } finally { proto.querySelector = realOne; proto.querySelectorAll = realAll; }
      expect(rendered.container.querySelectorAll('[data-comments-list] > div')).toHaveLength(cellComments.length);
      rendered.unmount();
      grid.remove();
      return searches;
    };

    // Warm-up mount so one-time module init does not land on a measured mount.
    mountWith('warmup', allCellComments.slice(0, 20));
    const small = mountWith('small', allCellComments.slice(0, SMALL_COUNT));
    const large = mountWith('large', allCellComments);
    // 315 / 60 = 5.25x if linear; generous headroom over that. A per-cell search inside the
    // per-comment pass lands near 100x.
    expect(large / Math.max(small, 1)).toBeLessThan(12);
  }, STRESS_TEST_BUDGET_MS);
});
