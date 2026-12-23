// Finding the drop-down under the person's press, for the Browser panel (browser-service.ts openPicker).
import type { ElementHandle, Frame, JSHandle, Page } from 'playwright-core';
import type { BrowserPicker } from '../../shared/browser-types';

/** The pressed drop-down, held until the person picks. */
export type PagePicker = BrowserPicker & { page: Page; select: ElementHandle<HTMLSelectElement> };

/** Far more rows than any real list; keeps a runaway page out of the state messages. */
const MAX_OPTIONS = 2000;

/** Let go of a page element that is not kept, so it can be freed before the next navigation. */
async function drop(handle: JSHandle): Promise<null> {
  await handle.dispose().catch(() => undefined); // benign: its page has moved on
  return null;
}

/** The single-choice <select> at a point of the page (CSS px), looking inside frames and shadow roots.
 *  null when the press is on anything else: a `multiple` or several-row list is drawn by the page itself. */
export async function pickerAt(page: Page, x: number, y: number): Promise<Omit<PagePicker, 'id' | 'page'> | null> {
  let frame: Frame = page.mainFrame();
  let at = { x, y };
  for (let depth = 0; depth < 5; depth++) {
    const hit = await frame.evaluateHandle(({ x, y }) => {
      let el = document.elementFromPoint(x, y);
      while (el?.shadowRoot) {
        const inner = el.shadowRoot.elementFromPoint(x, y);
        if (!inner || inner === el) break;
        el = inner;
      }
      return el;
    }, at);
    const el = hit.asElement() as ElementHandle<Element> | null;
    if (!el) return drop(hit);
    // boundingBox is measured from the top page, whichever frame the element is in.
    const box = await el.boundingBox();
    if (!box) return drop(el);
    const inner = await el.contentFrame();
    if (inner) {
      // A frame's own page starts inside its border and padding.
      const edge = await el.evaluate((n) => {
        const s = getComputedStyle(n);
        return { x: n.clientLeft + parseFloat(s.paddingLeft), y: n.clientTop + parseFloat(s.paddingTop) };
      });
      frame = inner;
      at = { x: x - box.x - edge.x, y: y - box.y - edge.y };
      void drop(el);
      continue;
    }
    const options = await el.evaluate((n, max) => {
      if (!(n instanceof HTMLSelectElement) || n.disabled || n.multiple || n.size > 1) return null;
      n.focus();
      const rows: Array<{ index: number; label: string; selected?: boolean; disabled?: boolean }> = [];
      let group: HTMLOptGroupElement | null = null;
      for (const [index, o] of Array.from(n.options).slice(0, max).entries()) {
        const parent = o.parentElement instanceof HTMLOptGroupElement ? o.parentElement : null;
        if (parent && parent !== group) rows.push({ index: -1, label: parent.label, disabled: true });
        group = parent;
        rows.push({ index, label: (o.label || o.text).slice(0, 200), selected: o.selected, disabled: o.disabled || !!parent?.disabled });
      }
      return rows;
    }, MAX_OPTIONS);
    if (!options) return drop(el);
    return { x: Math.round(box.x), y: Math.round(box.y + box.height), options, select: el as ElementHandle<HTMLSelectElement> };
  }
  return null;
}
