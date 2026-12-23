// CodeCommentsRail's anchoring pass. A code comment's highlight is CodeMirror's line
// decoration (no <mark>: CM6 virtualizes its DOM), so the lines come from `resolveSelector`
// against the LIVE document, never the creation-time line numbers, which drift.
import { useLayoutEffect, useRef, useState } from 'react';
// Type-only: CodeEditorView owns the runtime module.
import type { EditorView } from '@codemirror/view';
import { resolveSelector } from '../../../shared/doc-comments-anchor';
import type { TextQuoteSelector } from '../../../shared/doc-comments-types';
import { setCommentStatus, anchorSignature, type DocComment } from '../../state/doc-comments-store';
import { visibleEditorFor } from '../artifact-views/cm/editor-registry';
// One size bound, shared with use-quote-marks.ts so the two can't drift.
import { MAX_ANCHOR_TEXT_CHARS } from './use-quote-marks';

export interface ResolvedLines {
  startLine: number;
  endLine: number;
}

// The pass is whole-file for every comment, so it is keyed on `anchorSignature`, not the
// comments array: typing a note or reply republishes the array per keystroke
// (performance.md rule 5). The debounce is for external edits while the panel is open.
const DOC_CHANGE_DEBOUNCE_MS = 300;

// `docText` comes from the caller: `doc.toString()` copies the whole document, so once per pass.
function resolveOne(view: EditorView, docText: string, c: DocComment): ResolvedLines | 'detached' | null {
  if (!c.quote) return null;
  const sel: TextQuoteSelector = {
    type: 'TextQuoteSelector',
    exact: c.quote,
    prefix: c.selectorPrefix ?? '',
    suffix: c.selectorSuffix ?? '',
    occurrence: c.selectorOccurrence ?? 0,
  };
  const range = resolveSelector(docText, sel);
  if (range === 'detached') return 'detached';
  const startLine = view.state.doc.lineAt(range.start).number;
  const endLine = view.state.doc.lineAt(Math.max(range.start, range.end - 1)).number;
  return { startLine, endLine };
}

/** `id -> current line range` for each comment that anchors now. One that doesn't is left
 *  out (no stale highlight) and marked `'detached'`. */
export function useCodeCommentAnchors(path: string, comments: DocComment[]): Map<string, ResolvedLines> {
  const [resolved, setResolved] = useState<Map<string, ResolvedLines>>(new Map());
  const commentsRef = useRef(comments);
  commentsRef.current = comments;
  const signature = anchorSignature(comments);

  useLayoutEffect(() => {
    let cancelled = false;
    let retryTimer: number | null = null;
    let debounceTimer: number | null = null;
    let observer: MutationObserver | null = null;

    // Retry: CodeEditorView registers its view in a passive effect, which on the same commit
    // runs after this layout effect.
    const attempt = (tries: number) => {
      if (cancelled) return;
      const view = visibleEditorFor(path);
      if (!view) {
        if (tries < 30) retryTimer = window.setTimeout(() => attempt(tries + 1), 150);
        else setResolved(new Map());
        return;
      }

      const run = () => {
        // Past the bound: 'unchecked', never a false 'detached'.
        const docText = view.state.doc.toString();
        const next = new Map<string, ResolvedLines>();
        if (docText.length > MAX_ANCHOR_TEXT_CHARS) {
          for (const c of commentsRef.current) {
            if (c.quote) setCommentStatus(c.id, 'unchecked');
          }
          setResolved(next);
          return;
        }
        for (const c of commentsRef.current) {
          const result = resolveOne(view, docText, c);
          if (result === 'detached') {
            setCommentStatus(c.id, 'detached');
          } else if (result) {
            setCommentStatus(c.id, 'anchored');
            next.set(c.id, result);
          }
        }
        setResolved(next);
      };
      run();

      // Only the registry is available here (no EditorView construction), so watch the DOM.
      observer = new MutationObserver(() => {
        if (debounceTimer != null) window.clearTimeout(debounceTimer);
        debounceTimer = window.setTimeout(run, DOC_CHANGE_DEBOUNCE_MS);
      });
      observer.observe(view.dom, { childList: true, subtree: true, characterData: true });
    };
    attempt(0);

    return () => {
      cancelled = true;
      observer?.disconnect();
      if (retryTimer != null) window.clearTimeout(retryTimer);
      if (debounceTimer != null) window.clearTimeout(debounceTimer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- commentsRef always holds the latest comments; signature (not the array reference) is the real re-anchor trigger, see the WHY above DOC_CHANGE_DEBOUNCE_MS
  }, [path, signature]);

  return resolved;
}
