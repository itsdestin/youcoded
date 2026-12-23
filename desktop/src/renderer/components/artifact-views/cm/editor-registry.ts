// Lets code that only has a DOM node (build-menu.ts) reach the live EditorView. Line numbers
// must come from state.doc.lineAt(): CM6 virtualizes, so counting textContent gives wrong ones.
import type { EditorView } from '@codemirror/view';

const views = new Map<HTMLElement, EditorView>();

export function registerEditorView(container: HTMLElement, view: EditorView): void {
  views.set(container, view);
}

export function unregisterEditorView(container: HTMLElement): void {
  views.delete(container);
}

/** The EditorView whose container contains `el`, or null. */
export function editorViewFor(el: Element | null): EditorView | null {
  if (!el) return null;
  for (const [container, view] of views) {
    if (container.contains(el)) return view;
  }
  return null;
}

/** The visible code editor showing `path`, shared by chip highlights and code comments so they
 *  agree. It lives here because ref-line-highlight.ts loads CodeMirror, which would put the
 *  editor into the startup download. */
export function visibleEditorFor(path: string): EditorView | null {
  for (const el of document.querySelectorAll<HTMLElement>('[data-artifact-source="cm6"]')) {
    if (el.dataset.docPath === path && el.getClientRects().length > 0) return editorViewFor(el);
  }
  return null;
}

/** The EditorView mounted anywhere INSIDE `root` (ancestor lookup), or null. */
export function editorViewWithin(root: Element | null): EditorView | null {
  if (!root) return null;
  for (const [container, view] of views) {
    if (root.contains(container)) return view;
  }
  return null;
}

/**
 * Scroll the editor under `root` to a 1-indexed line, select it and focus. Imperative: a line
 * kept in state would re-fire. False when no editor is mounted under root.
 */
export function revealLineIn(root: Element | null, line: number): boolean {
  const view = editorViewWithin(root);
  if (!view) return false;
  const clamped = Math.max(1, Math.min(line, view.state.doc.lines));
  const pos = view.state.doc.line(clamped).from;
  view.dispatch({ selection: { anchor: pos }, scrollIntoView: true });
  view.focus();
  return true;
}

/**
 * Route Ctrl+F to CodeMirror's search panel when an editor is under `root` (ContentFindBar
 * would miss off-screen lines). Dynamic import keeps it in the lazy editor chunk.
 */
export function openEditorSearch(root: Element | null): boolean {
  const view = editorViewWithin(root);
  if (!view) return false;
  void import('@codemirror/search').then((m) => {
    m.openSearchPanel(view);
  }).catch(() => { /* chunk unavailable (offline) — no search, no crash */ });
  return true;
}
