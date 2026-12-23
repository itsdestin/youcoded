// Chat half of "a chip points back at its source" (use-ref-source-highlight.ts does files):
// hover tints the quoted words in the message, click scrolls there and flashes them.
// One module-level listener pair, not one per ChatView: hidden tabs stay mounted and must not
// hold listeners (performance.md rule 2).
import { findQuote } from '../comments/use-quote-marks';
import { paint, scrollToRange, HOVER_NAME, FLASH_NAME, FLASH_MS } from '../comments/use-ref-source-highlight';
import type { ComposeRef } from './compose-ref';

// A far-off message may be folded into a spacer with no text, so scroll there, then retry.
const RETRY_MS = 150;
const RETRIES = 12;

function visible(el: Element): boolean {
  return el.getClientRects().length > 0;
}

/** The visible timeline entry to search; a chip with no entry key searches the visible chat. */
function searchRoot(ref: ComposeRef): HTMLElement | null {
  if (ref.entryKey) {
    const all = document.querySelectorAll<HTMLElement>(`[data-entry-key="${CSS.escape(ref.entryKey)}"]`);
    for (const el of all) if (visible(el)) return el;
    return null;
  }
  for (const el of document.querySelectorAll<HTMLElement>('.chat-scroll')) if (visible(el)) return el;
  return null;
}

function rangeIn(root: HTMLElement, ref: ComposeRef): Range | null {
  if (!ref.quote) return null;
  const hit = findQuote(root, ref.quote);
  if (!hit) return null;
  const r = document.createRange();
  r.setStart(hit.start.node, hit.start.offset);
  r.setEnd(hit.end.node, hit.end.offset);
  return r;
}

let installed = false;
let flashTimer: number | null = null;
let retryTimer: number | null = null;

/** Idempotent — InputBar calls it on mount. */
export function installChatRefHighlight(): void {
  if (installed || typeof window === 'undefined') return;
  installed = true;
  window.addEventListener('youcoded:ref-hover', (e) => {
    const ref = (e as CustomEvent<{ ref: ComposeRef | null }>).detail?.ref;
    if (ref && ref.kind !== 'chat') return; // a file chip — not ours
    const root = ref ? searchRoot(ref) : null;
    paint(HOVER_NAME, ref && root ? rangeIn(root, ref) : null);
  });
  window.addEventListener('youcoded:jump-to-ref', (e) => {
    const detail = (e as CustomEvent<{ ref?: ComposeRef; handled?: boolean }>).detail;
    const ref = detail?.ref;
    if (!ref || ref.kind !== 'chat') return;
    detail.handled = true;
    if (retryTimer) window.clearTimeout(retryTimer);
    let tries = 0;
    const attempt = () => {
      retryTimer = null;
      const root = searchRoot(ref);
      const range = root ? rangeIn(root, ref) : null;
      if (range) {
        scrollToRange(range);
        paint(FLASH_NAME, range);
        if (flashTimer) window.clearTimeout(flashTimer);
        flashTimer = window.setTimeout(() => paint(FLASH_NAME, null), FLASH_MS);
        return;
      }
      if (tries === 0) root?.scrollIntoView({ block: 'center' }); // unfold it
      if (++tries < RETRIES) retryTimer = window.setTimeout(attempt, RETRY_MS);
    };
    attempt();
  });
}
