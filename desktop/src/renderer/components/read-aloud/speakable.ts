// What Read aloud says, taken from the message as drawn. A code block and a table are replaced by a short
// spoken note: reading symbols aloud is noise.

import type { BasicLang } from '../../../shared/tts-types';

/** The two spoken notes in each language: an English note in a Spanish voice is unintelligible. */
export const CODE_NOTE = 'Code skipped.', TABLE_NOTE = 'Table skipped.', FORMULA_NOTE = 'Formula skipped.';
const NOTES: Record<BasicLang, [string, string, string]> = {
  en: [CODE_NOTE, TABLE_NOTE, FORMULA_NOTE], es: ['Código omitido.', 'Tabla omitida.', 'Fórmula omitida.'], fr: ['Code ignoré.', 'Tableau ignoré.', 'Formule ignorée.'], de: ['Code übersprungen.', 'Tabelle übersprungen.', 'Formel übersprungen.'],
  it: ['Codice saltato.', 'Tabella saltata.', 'Formula saltata.'], pt: ['Código omitido.', 'Tabela omitida.', 'Fórmula omitida.'], ru: ['Код пропущен.', 'Таблица пропущена.', 'Формула пропущена.'], hi: ['कोड छोड़ा गया।', 'तालिका छोड़ी गई।', 'सूत्र छोड़ा गया।'],
};
export function notesIn(lang: BasicLang, sentences: string[]): string[] { return sentences.map((s) => (s === CODE_NOTE ? NOTES[lang][0] : s === TABLE_NOTE ? NOTES[lang][1] : s === FORMULA_NOTE ? NOTES[lang][2] : s)); }

const BLOCKS = new Set(['P', 'LI', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'DIV', 'BLOCKQUOTE', 'UL', 'OL', 'BR', 'TR']);

/** The message element's words, one paragraph per line. `Code skipped.` / `Table skipped.` replace those blocks. */
export function speakableFromElement(el: HTMLElement): string {
  const out: string[] = [];
  const walk = (n: Node) => {
    if (n.nodeType === Node.TEXT_NODE) { out.push(n.textContent ?? ''); return; }
    if (n.nodeType !== Node.ELEMENT_NODE) return;
    const e = n as HTMLElement;
    // The chip, menus and collapsed tool cards are not prose.
    // A file name in a sentence is drawn as a button (FilepathToken) and is still part of the sentence.
    if (e.hasAttribute('data-no-read') || e.tagName === 'SCRIPT' || e.tagName === 'STYLE' || (e.tagName === 'BUTTON' && !e.hasAttribute('data-prose-file'))) return;
    if (e.tagName === 'PRE') { out.push(`\n${CODE_NOTE}\n`); return; }
    if (e.tagName === 'TABLE') { out.push(`\n${TABLE_NOTE}\n`); return; }
    // A typeset formula would be read glyph by glyph. A short one inside a sentence is just named.
    if (e.hasAttribute('data-math')) { out.push(e.getAttribute('data-math') === 'display' ? `\n${FORMULA_NOTE}\n` : 'formula'); return; }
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
    // A full stop ends a sentence only before a capital of any alphabet, a quote, a Spanish opening mark or
    // Devanagari (no capitals, its own bar), so "e.g. this" and "3.50" stay whole.
    const parts = t.split(/(?<=[.!?।]["'”»)\]]?)\s+(?=["'“«(\[¿¡]*[\p{Lu}\p{Script=Devanagari}0-9])/u);
    for (const p of parts) if (p.trim()) out.push(p.trim());
  }
  return out;
}
