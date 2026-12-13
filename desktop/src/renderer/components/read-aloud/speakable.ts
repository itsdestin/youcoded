// What Read aloud actually says (card 267 task 9). The words come from the message as drawn, so what is read is what is seen.
// A code block and a table are not read out: reading symbols aloud is noise, so each is replaced by a short spoken note.

const BLOCKS = new Set(['P', 'LI', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'DIV', 'BLOCKQUOTE', 'UL', 'OL', 'BR', 'TR']);

/** The message element's words, one paragraph per line. `Code skipped.` / `Table skipped.` replace those blocks. */
export function speakableFromElement(el: HTMLElement): string {
  const out: string[] = [];
  const walk = (n: Node) => {
    if (n.nodeType === Node.TEXT_NODE) { out.push(n.textContent ?? ''); return; }
    if (n.nodeType !== Node.ELEMENT_NODE) return;
    const e = n as HTMLElement;
    // WHY these never speak: the chip and menus are not part of the message, and a collapsed tool card is not prose.
    if (e.hasAttribute('data-no-read') || e.tagName === 'SCRIPT' || e.tagName === 'STYLE' || e.tagName === 'BUTTON') return;
    if (e.tagName === 'PRE') { out.push('\nCode skipped.\n'); return; }
    if (e.tagName === 'TABLE') { out.push('\nTable skipped.\n'); return; }
    e.childNodes.forEach(walk);
    if (BLOCKS.has(e.tagName)) out.push('\n');
  };
  walk(el);
  return out.join('');
}

/** Cut into sentences at . ! ? followed by a space or a line break. A number like 3.50 or "e.g." mid-line does not split. */
export function sentencesOf(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split(/\n+/)) {
    const t = line.replace(/\s+/g, ' ').trim();
    if (!t) continue;
    // A full stop only ends a sentence when a capital, a quote or the end follows it: "e.g. this" and "3.50" stay whole.
    const parts = t.split(/(?<=[.!?]["')\]]?)\s+(?=["'(\[]?[A-Z0-9])/);
    for (const p of parts) if (p.trim()) out.push(p.trim());
  }
  return out;
}
