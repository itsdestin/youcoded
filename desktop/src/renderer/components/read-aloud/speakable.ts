// What Read aloud actually says (card 267 task 9). The words come from the message as drawn, so what is read is what is seen.
// A code block and a table are not read out: reading symbols aloud is noise, so each is replaced by a short spoken note.

import type { BasicLang } from '../../../shared/tts-types';

/** The two spoken notes in each language: an English note in a Spanish voice is unintelligible. */
export const CODE_NOTE = 'Code skipped.', TABLE_NOTE = 'Table skipped.';
const NOTES: Record<BasicLang, [string, string]> = {
  en: [CODE_NOTE, TABLE_NOTE], es: ['Código omitido.', 'Tabla omitida.'], fr: ['Code ignoré.', 'Tableau ignoré.'], de: ['Code übersprungen.', 'Tabelle übersprungen.'],
  it: ['Codice saltato.', 'Tabella saltata.'], pt: ['Código omitido.', 'Tabela omitida.'], ru: ['Код пропущен.', 'Таблица пропущена.'], hi: ['कोड छोड़ा गया।', 'तालिका छोड़ी गई।'],
};
export function notesIn(lang: BasicLang, sentences: string[]): string[] { return sentences.map((s) => (s === CODE_NOTE ? NOTES[lang][0] : s === TABLE_NOTE ? NOTES[lang][1] : s)); }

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
    if (e.tagName === 'PRE') { out.push(`\n${CODE_NOTE}\n`); return; }
    if (e.tagName === 'TABLE') { out.push(`\n${TABLE_NOTE}\n`); return; }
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
    // Capitals of every alphabet (É, Я), Spanish's opening marks, and Hindi, which has no capitals and ends sentences with its own bar.
    const parts = t.split(/(?<=[.!?।]["'”»)\]]?)\s+(?=["'“«(\[¿¡]*[\p{Lu}\p{Script=Devanagari}0-9])/u);
    for (const p of parts) if (p.trim()) out.push(p.trim());
  }
  return out;
}
