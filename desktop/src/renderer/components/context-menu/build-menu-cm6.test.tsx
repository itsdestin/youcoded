// @vitest-environment jsdom
// The CM6 half of the right-click contract, on the REAL CodeEditorView: a synthetic <pre> stays green while
// production breaks. CM6 virtualizes its DOM, so a textContent line count gives a plausible wrong number;
// line numbers must come from view.state.doc.lineAt().
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { render, act } from '@testing-library/react';
import { buildContextMenu } from './build-menu';
import { CodeEditorView } from '../artifact-views/CodeEditorView';
import { editorViewWithin } from '../artifact-views/cm/editor-registry';
import { commentsForPath, __resetDocCommentsStoreForTest } from '../../state/doc-comments-store';

// Minimal geometry shims CM6 needs under jsdom (it measures constantly; jsdom
// implements none of it). Zero-rects are fine — we never assert layout.
beforeAll(() => {
  const rect = { x: 0, y: 0, top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, toJSON() {} };
  (Range.prototype as any).getBoundingClientRect = () => rect;
  (Range.prototype as any).getClientRects = () => ({ length: 0, item: () => null, [Symbol.iterator]: [][Symbol.iterator] });
  (Element.prototype as any).scrollIntoView = () => {};
  (document as any).elementFromPoint = () => null;
});

afterEach(() => {
  document.body.innerHTML = '';
  __resetDocCommentsStoreForTest();
  vi.restoreAllMocks();
});

// 1000 numbered lines — big enough that a virtualized DOM cannot contain them
// all, which is exactly the condition that broke the old technique.
const LINES = Array.from({ length: 1000 }, (_, i) => `const line${i + 1} = ${i + 1};`);
const DOC = LINES.join('\n');

function mountEditor() {
  const utils = render(
    <CodeEditorView
      path="src/big.ts"
      absolutePath="/proj/src/big.ts"
      content={DOC}
      isEditable
    />
  );
  const container = utils.container.querySelector('[data-artifact-viewer]') as HTMLElement;
  expect(container).toBeTruthy();
  const view = editorViewWithin(container);
  expect(view, 'EditorView must be registered for the menu to find').toBeTruthy();
  return { container, view: view! };
}

// Select a whole line by document offsets and mirror its text into the DOM
// selection API the menu consults for the quote fallback.
function selectLine(view: any, lineNo: number, throughLine?: number) {
  const from = view.state.doc.line(lineNo).from;
  const to = view.state.doc.line(throughLine ?? lineNo).to;
  act(() => {
    view.dispatch({ selection: { anchor: from, head: to } });
  });
  const text = view.state.sliceDoc(from, to);
  vi.spyOn(window, 'getSelection').mockReturnValue({ toString: () => text } as any);
}

describe('CM6 artifact context menu (real component)', () => {
  it('cites the TRUE line number for a selection far beyond any rendered viewport', () => {
    const { container, view } = mountEditor();
    selectLine(view, 800);
    const entries = buildContextMenu(container)!;
    const ask = entries.find((e: any) => e.id === 'ask') as any;
    expect(ask, 'Ask about this must exist for a CM6 selection').toBeTruthy();
    const spy = vi.fn();
    window.addEventListener('youcoded:compose-insert', spy);
    ask.run();
    window.removeEventListener('youcoded:compose-insert', spy);
    const ref = (spy.mock.calls[0]?.[0] as CustomEvent)?.detail?.ref ?? {};
    expect(ref.label).toContain('line 800');
    expect(ref.label).toContain('big.ts');
  });

  it('cites a range across lines', () => {
    const { container, view } = mountEditor();
    selectLine(view, 42, 45);
    const entries = buildContextMenu(container)!;
    const ask = entries.find((e: any) => e.id === 'ask') as any;
    const spy = vi.fn();
    window.addEventListener('youcoded:compose-insert', spy);
    ask.run();
    window.removeEventListener('youcoded:compose-insert', spy);
    const ref = (spy.mock.calls[0]?.[0] as CustomEvent)?.detail?.ref ?? {};
    expect(ref.label).toContain('lines 42-45');
  });

  it('"Add comment" on a code file files the draft under the viewer\'s own project, where its Comments rail looks', () => {
    // The editor must say which project it belongs to, or a code comment's draft lands in the "no project"
    // partition and never shows in the Comments rail.
    const utils = render(
      <CodeEditorView path="total.py" absolutePath="/proj/total.py" content={'a = 1\nb = 2\n'} projectRoot="/proj" isEditable />
    );
    const container = utils.container.querySelector('[data-artifact-viewer]') as HTMLElement;
    const view = editorViewWithin(container)!;
    selectLine(view, 2);
    const add = buildContextMenu(container)!.find((e: any) => e.id === 'comment') as any;
    expect(add, 'Add comment must exist for a CM6 selection').toBeTruthy();
    add.run();
    const inProject = commentsForPath('total.py', '/proj');
    expect(inProject.map((c) => c.quote)).toContain('b = 2');
    expect(commentsForPath('total.py', undefined)).toHaveLength(0);
  });

  it('read-only CM6 falls through to the artifact menu, not the editable menu', () => {
    const { container, view } = mountEditor();
    selectLine(view, 3);
    // Right-click lands on a node inside .cm-content (contenteditable=false in
    // read mode) — the artifact branch must win.
    const target = (container.querySelector('.cm-content') as HTMLElement) ?? container;
    const entries = buildContextMenu(target)!;
    expect(entries.some((e: any) => e.id === 'ask')).toBe(true);
    expect(entries.some((e: any) => e.id === 'paste')).toBe(false);
  });

  it('mounts the editor even when content arrives AFTER the first render (the fetch-transient blank-panel bug)', () => {
    // Hosts pass content=null before a read resolves; the first render must still mount the editor host, or
    // the [path]-keyed effect never attaches and the panel stays blank.
    const utils = render(
      <CodeEditorView path="src/late.ts" absolutePath="/proj/src/late.ts" content={null} isEditable={false} />
    );
    utils.rerender(
      <CodeEditorView path="src/late.ts" absolutePath="/proj/src/late.ts" content={'const late = true;'} isEditable />
    );
    const container = utils.container.querySelector('[data-artifact-viewer]') as HTMLElement;
    const view = editorViewWithin(container);
    expect(view).toBeTruthy();
    expect(view!.state.doc.toString()).toBe('const late = true;');
  });

  it('EDITING CM6 gets the cut/copy/paste menu via its contenteditable', () => {
    const utils = render(
      <CodeEditorView
        path="src/edit.ts"
        absolutePath="/proj/src/edit.ts"
        content={'a\nb'}
        isEditable
        editing
        draft={'a\nb'}
        onDraftChange={() => {}}
      />
    );
    const content = utils.container.querySelector('.cm-content[contenteditable="true"]') as HTMLElement;
    expect(content, 'editing CM6 must expose an editable .cm-content').toBeTruthy();
    const entries = buildContextMenu(content)!;
    expect(entries.some((e: any) => e.id === 'paste')).toBe(true);
    expect(entries.some((e: any) => e.id === 'select-all')).toBe(true);
  });
});
