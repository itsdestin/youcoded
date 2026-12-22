// A file chip shows only the file NAME, but copying it gives the FULL PATH, so what is pasted
// can find the file. A typeset formula likewise copies as the text it was written as. FilepathToken
// and MathFormula stamp the text; Ctrl/Cmd+C, right-click Copy and whole-message Copy all go through
// this module.

const CHIP_PATH_ATTR = 'data-copy-path';
const CHIP_SELECTOR = `[${CHIP_PATH_ATTR}]`;

/** The chip `node` sits inside, if any. */
function chipOf(node: Node | null): HTMLElement | null {
  const el = node instanceof Element ? node : node?.parentElement ?? null;
  return el?.closest<HTMLElement>(CHIP_SELECTOR) ?? null;
}

/** The full path to copy for a node inside a file chip, else null. */
export function chipPathOf(node: Node | null): { chip: HTMLElement; path: string } | null {
  const chip = chipOf(node);
  const path = chip?.getAttribute(CHIP_PATH_ATTR);
  return chip && path ? { chip, path } : null;
}

/** Typeset formulas only: what a quote swaps for its source (file chips stay as shown). */
export const FORMULA_SELECTOR = '[data-math]';

/** Chips the range touches, in document order. */
function chipsIn(range: Range, selector: string): HTMLElement[] {
  const inside = chipOf(range.commonAncestorContainer);
  if (inside?.matches(selector)) return [inside];
  const root = range.commonAncestorContainer;
  if (!(root instanceof Element || root instanceof DocumentFragment || root instanceof Document)) return [];
  return Array.from(root.querySelectorAll<HTMLElement>(selector)).filter((c) => range.intersectsNode(c));
}

/**
 * The selection's text with each touched chip as its full path (even if half selected), or null
 * if it touches none. It re-selects the stretches between chips because only
 * Selection.toString() keeps rendered line breaks; the selection is restored in the same task.
 */
export function selectionTextWithChipPaths(sel: Selection | null, selector = CHIP_SELECTOR): string | null {
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
  // try: this runs inside every copy and menu build; fall back to the ordinary copy.
  let range: Range;
  let chips: HTMLElement[];
  try {
    range = sel.getRangeAt(0);
    chips = chipsIn(range, selector);
  } catch {
    return null;
  }
  if (chips.length === 0) return null;

  const original = range.cloneRange();
  const textOf = (r: Range): string => {
    if (r.collapsed) return '';
    sel.removeAllRanges();
    sel.addRange(r);
    return sel.toString();
  };

  let out = '';
  try {
    let segStart = original.cloneRange();
    segStart.collapse(true);
    for (const chip of chips) {
      // The stretch from where we are up to this chip (empty when the selection
      // began inside the chip).
      const seg = document.createRange();
      seg.setStart(segStart.startContainer, segStart.startOffset);
      if (!chip.contains(original.startContainer)) {
        seg.setEndBefore(chip);
        out += textOf(seg);
      }
      out += chip.getAttribute(CHIP_PATH_ATTR) ?? '';
      // A display formula is its own block, but the browser gives no line break AFTER a skipped one.
      if (chip.dataset.math === 'display' && !chip.contains(original.endContainer)) out += '\n\n';
      segStart = document.createRange();
      segStart.setStartAfter(chip);
    }
    // Whatever follows the last chip (nothing when the selection ended inside it).
    const last = chips[chips.length - 1];
    if (!last.contains(original.endContainer)) {
      const tail = document.createRange();
      tail.setStart(segStart.startContainer, segStart.startOffset);
      tail.setEnd(original.endContainer, original.endOffset);
      out += textOf(tail);
    }
  } finally {
    sel.removeAllRanges();
    sel.addRange(original);
  }
  return out;
}

/** The selection as HTML with chips swapped for paths, so rich pastes keep formatting. */
function selectionHtmlWithChipPaths(sel: Selection): string {
  const range = sel.getRangeAt(0);
  // A selection wholly inside one chip clones only its inner pieces, never the chip itself.
  const inside = chipPathOf(range.commonAncestorContainer);
  const frag = inside ? document.createDocumentFragment() : range.cloneContents();
  if (inside) frag.appendChild(document.createTextNode(inside.path));
  frag.querySelectorAll<HTMLElement>(CHIP_SELECTOR).forEach((c) => {
    c.replaceWith(document.createTextNode(c.getAttribute(CHIP_PATH_ATTR) ?? ''));
  });
  const box = document.createElement('div');
  box.appendChild(frag);
  return box.innerHTML;
}

/** Ctrl/Cmd+C (and the OS Edit → Copy) over a selection with file chips copies
 *  their full paths. Selections without a chip are left to the browser. */
export function installChipCopy(doc: Document = document): () => void {
  const onCopy = (e: ClipboardEvent) => {
    // A component that already wrote the clipboard (the spreadsheet grid) wins;
    // a text box's selection is its own text, never a chip.
    if (e.defaultPrevented || !e.clipboardData) return;
    const active = doc.activeElement;
    if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) return;
    const sel = doc.getSelection();
    const text = selectionTextWithChipPaths(sel);
    if (text === null || !sel) return;
    e.preventDefault();
    e.clipboardData.setData('text/plain', text);
    e.clipboardData.setData('text/html', selectionHtmlWithChipPaths(sel));
  };
  doc.addEventListener('copy', onCopy);
  return () => doc.removeEventListener('copy', onCopy);
}
