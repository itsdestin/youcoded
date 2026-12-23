// Marks DOM text that is UI state, not the document's words (e.g. ChatImage's "Show"
// placeholder). build-menu.ts (saving a quote) and use-quote-marks.ts (finding it) must skip
// the SAME text, or comments silently stop re-anchoring.
export const ANCHOR_SKIP_ATTR = 'data-anchor-skip';

/** True when text `node` sits inside an element carrying `ANCHOR_SKIP_ATTR`. */
export function isAnchorSkipped(node: Node): boolean {
  return Boolean(node.parentElement?.closest(`[${ANCHOR_SKIP_ATTR}]`));
}
