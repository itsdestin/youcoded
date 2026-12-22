// How wide a session pill is when it shows its name. The packer and the label's
// animated box (pill-label-style.ts) both take their numbers from here, so a name
// that "fits exactly" is not squeezed by its own fade tail.
import { LABEL_TAIL_PX } from './pill-label-style';

/** Pill chrome around the label: 6px left pad + dot (10) + 6px gap + 2px border.
 *  No right pad: the label's tail (LABEL_TAIL_PX) is the right edge. */
export const PILL_CHROME_PX = 24;

/** Fallback font until the strip reads the label's computed font. The UI font is
 *  monospace, and measuring it as proportional under-reports by ~15%. */
export const NAME_FONT = '500 12px system-ui, -apple-system, sans-serif';

export interface PillMetrics {
  /** The name's text width alone — what the label box animates open to (plus its tail). */
  nameWidth: number;
  /** Everything: what the packer budgets for an expanded pill — and exactly
   *  what the pill renders at, fractional px included. */
  expandedWidth: number;
}

/** Measure one pill. `measureText` is injected so this stays pure and the
 *  caller keeps owning the canvas. */
export function pillMetrics(
  name: string,
  measureText: (text: string, font: string) => number,
  font: string = NAME_FONT,
): PillMetrics {
  const nameWidth = measureText(name, font);
  // Exactly the rendered width, with no rounding or slack: the box's max-width is
  // a ceiling, and it lays out at text + tail. Any extra parks dragged dots wrong.
  const expandedWidth = nameWidth + LABEL_TAIL_PX + PILL_CHROME_PX;
  return { nameWidth, expandedWidth };
}

/** Width the pill needs to show `name` in full. Kept as the packer's
 *  one-number entry point. */
export function expandedPillWidth(
  name: string,
  measureText: (text: string, font: string) => number,
  font: string = NAME_FONT,
): number {
  return pillMetrics(name, measureText, font).expandedWidth;
}
