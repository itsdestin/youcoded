// Lights up the text an "Ask about this" chip came from, per open commentable file:
// hover washes it; click scrolls and flashes; a click on a closed file's chip leaves a pending
// jump (compose-ref.ts). Uses the CSS Custom Highlight API, which paints a Range without
// touching the DOM, so it can't fight use-quote-marks.ts's <mark>s.
import { useEffect, type RefObject } from 'react';
import { findQuote, cellSelector } from './use-quote-marks';
import { commentsForPath } from '../../state/doc-comments-store';
import { takePendingJump, isSummaryChipRef, type ComposeRef } from '../context-menu/compose-ref';
import { revealSheet } from './sheet-reveal';

export const HOVER_NAME = 'ref-source-hover';
export const FLASH_NAME = 'ref-source-flash';
export const FLASH_MS = 1800;
// A just-opened file renders asynchronously, so a pending jump retries.
const PENDING_RETRY_MS = 150;
const PENDING_TRIES = 30;

// Exported for tests, which then need no CSS.highlights polyfill.
export function rangeFor(root: HTMLElement, ref: ComposeRef, projectRoot?: string): Range | Range[] | null {
  // The summary chip covers several comments: one range each.
  if (ref.commentIds?.length && ref.path) {
    const ids = new Set(ref.commentIds);
    const ranges = commentsForPath(ref.path, projectRoot)
      .filter((c) => ids.has(c.id))
      .map((c) => singleRange(root, { ...ref, commentIds: undefined, quote: c.quote, cell: c.cell, sheet: c.sheet }))
      .filter((r): r is Range => !!r);
    return ranges.length ? ranges : null;
  }
  // A SENT summary chip decodes with no ids (the wire text has none): use every open comment.
  if (isSummaryChipRef(ref) && ref.path) {
    const path = ref.path;
    const ranges = commentsForPath(path, projectRoot)
      .filter((c) => !c.resolved)
      .map((c) => singleRange(root, { ...ref, quote: c.quote, cell: c.cell, sheet: c.sheet }))
      .filter((r): r is Range => !!r);
    return ranges.length ? ranges : null;
  }
  return singleRange(root, ref);
}

function singleRange(root: HTMLElement, ref: ComposeRef): Range | null {
  if (ref.cell) {
    const cellEl = root.querySelector(cellSelector(ref));
    if (!cellEl) return null;
    const r = document.createRange();
    r.selectNodeContents(cellEl);
    return r;
  }
  // A chip without a quote only has its label (“truncated quote…”), still a prefix of the source.
  const quote = ref.quote ?? ref.label.replace(/^“|”$/g, '').replace(/…$/, '');
  if (!quote.trim()) return null;
  const hit = findQuote(root, quote);
  if (!hit) return null;
  const r = document.createRange();
  r.setStart(hit.start.node, hit.start.offset);
  r.setEnd(hit.end.node, hit.end.offset);
  return r;
}

// Guarded: an engine without the API simply shows no highlight.
export function paint(name: string, range: Range | Range[] | null): void {
  const reg = (globalThis as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights;
  const HighlightCtor = (globalThis as { Highlight?: new (...r: Range[]) => unknown }).Highlight;
  if (!reg || !HighlightCtor) return;
  if (range) reg.set(name, new HighlightCtor(...(Array.isArray(range) ? range : [range])));
  else reg.delete(name);
}

export function scrollToRange(range: Range): void {
  const el = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement;
  el?.scrollIntoView({ block: 'center', behavior: 'smooth' });
}

export function useRefSourceHighlight(contentRef: RefObject<HTMLElement | null>, path: string, projectRoot?: string): void {
  useEffect(() => {
    let flashTimer: number | null = null;
    let pendingTimer: number | null = null;
    const flash = (range: Range | Range[]) => {
      scrollToRange(Array.isArray(range) ? range[0] : range);
      paint(FLASH_NAME, range);
      if (flashTimer) window.clearTimeout(flashTimer);
      flashTimer = window.setTimeout(() => paint(FLASH_NAME, null), FLASH_MS);
    };
    // Looks again until the text is there. A long document is drawn in slices, so the waits it
    // spends still drawing do not count against the tries.
    const retryJump = (ref: ComposeRef) => {
      let tries = 0;
      const attempt = () => {
        const root = contentRef.current;
        const range = root ? rangeFor(root, ref, projectRoot) : null;
        if (range) { flash(range); pendingTimer = null; return; }
        if (root?.hasAttribute('data-doc-loading') || ++tries < PENDING_TRIES) {
          pendingTimer = window.setTimeout(attempt, PENDING_RETRY_MS);
        }
      };
      if (pendingTimer) window.clearTimeout(pendingTimer);
      attempt();
    };
    const onHover = (e: Event) => {
      const ref = (e as CustomEvent<{ ref: ComposeRef | null }>).detail?.ref;
      // Chat chips are chat-ref-highlight.ts's; clearing here would wipe its highlight
      // (same highlight names).
      if (ref && ref.kind !== 'doc') return;
      // Another file's chip: a second open viewer may be painting it.
      if (ref && ref.path !== path) return;
      const root = contentRef.current;
      paint(HOVER_NAME, ref && root ? rangeFor(root, ref, projectRoot) : null);
    };
    const onJump = (e: Event) => {
      const detail = (e as CustomEvent<{ ref?: ComposeRef; handled?: boolean }>).detail;
      const root = contentRef.current;
      if (!detail?.ref || !root || detail.ref.path !== path) return;
      // Handled even if the text is gone: the file IS open, so don't open it again.
      detail.handled = true;
      const ref = detail.ref;
      const range = rangeFor(root, ref, projectRoot);
      if (range) { flash(range); return; }
      if (root.hasAttribute('data-doc-loading')) { retryJump(ref); return; }
      // A cell on a sheet tab that isn't showing: switch to it, then look again.
      if (ref.cell && ref.sheet) {
        revealSheet(path, ref.sheet);
        pendingTimer = window.setTimeout(() => {
          const again = contentRef.current ? rangeFor(contentRef.current, ref, projectRoot) : null;
          if (again) flash(again);
        }, PENDING_RETRY_MS);
      }
    };
    window.addEventListener('youcoded:ref-hover', onHover);
    window.addEventListener('youcoded:jump-to-ref', onJump);

    const pending = takePendingJump(path);
    if (pending) retryJump(pending);

    return () => {
      window.removeEventListener('youcoded:ref-hover', onHover);
      window.removeEventListener('youcoded:jump-to-ref', onJump);
      if (flashTimer) window.clearTimeout(flashTimer);
      if (pendingTimer) window.clearTimeout(pendingTimer);
      paint(HOVER_NAME, null);
      paint(FLASH_NAME, null);
    };
  }, [contentRef, path, projectRoot]);
}
