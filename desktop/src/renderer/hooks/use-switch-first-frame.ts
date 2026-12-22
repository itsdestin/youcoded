// A session switch shows its messages on its first painted frame: a layout effect scrolls to
// the bottom, unfolds folded entries and restores `.in-view` before paint. Left to a rAF or
// observers, they land a frame or more late: a jump, blank spacers, flat bubbles on glass
// themes. Guard: use-switch-first-frame.test.tsx.
import { useLayoutEffect } from 'react';

/** ChatView's blur observer band (`rootMargin: '200px 0px'`). */
const IN_VIEW_MARGIN_PX = 200;

export function useSwitchFirstFrame(
  visible: boolean,
  scrollerRef: React.RefObject<HTMLElement | null>,
  stickToBottom: () => void,
  unfoldNearViewport: () => void,
): void {
  useLayoutEffect(() => {
    if (!visible) return;
    const scroller = scrollerRef.current;
    if (!scroller) return;
    // Scroll first, so the others measure where the reader will be.
    stickToBottom();
    unfoldNearViewport();
    const box = scroller.getBoundingClientRect();
    // Walk from the END, stopping above the band. Read everything, THEN write (no layout thrash).
    // Siblings, not querySelectorAll, which visits the whole conversation inside the click.
    const first = scroller.querySelector<HTMLElement>('.timeline-entry');
    const nowInView: HTMLElement[] = [];
    for (let el = first?.parentElement?.lastElementChild ?? null; el; el = el.previousElementSibling) {
      // Not an entry (thinking line, pinned approval card).
      if (!el.classList.contains('timeline-entry')) continue;
      const b = el.getBoundingClientRect();
      if (b.bottom < box.top - IN_VIEW_MARGIN_PX) break;
      if (b.top <= box.bottom + IN_VIEW_MARGIN_PX) nowInView.push(el as HTMLElement);
    }
    for (const el of nowInView) el.classList.add('in-view');
  }, [visible, scrollerRef, stickToBottom, unfoldNearViewport]);
}
