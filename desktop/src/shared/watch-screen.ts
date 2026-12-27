// The look-only terminal of a watched chat: what travels is the SCREEN AS DRAWN (rows of coloured text), never the terminal's byte stream.
// WHY: rendered text cannot carry a terminal command to the watching device, so there is nothing for it to answer and nothing to send back; and a
// screen (not a stream) means a slow link skips straight to the newest one.

/** 0-255 = the terminal's palette; '#rrggbb' = a true colour; null = the theme's own. */
export type ScreenColour = number | string | null;
export const RUN_BOLD = 1; export const RUN_ITALIC = 2; export const RUN_UNDERLINE = 4; export const RUN_DIM = 8; export const RUN_INVERSE = 16; export const RUN_STRIKE = 32;
/** A run of one double-width character (two columns). */
export const RUN_WIDE = 64;
export type ScreenRun = [text: string, fg: ScreenColour, bg: ScreenColour, flags: number];
export interface WatchScreen { cols: number; lines: ScreenRun[][] }
/** What changed since the screen sent before: `drop` lines left the top, `set` are the lines (by their new place) that differ. `reset` = a whole screen. */
export interface ScreenPatch { cols: number; drop: number; count: number; set: Array<[number, ScreenRun[]]>; reset?: true }

export const MAX_SCREEN_COLS = 500;
export const MAX_SCREEN_LINES = 240;

/** The slice of an xterm buffer line this reads. */
interface CellLike {
  getChars(): string; getWidth(): number; getFgColor(): number; getBgColor(): number;
  isFgDefault(): boolean; isBgDefault(): boolean; isFgPalette(): boolean; isBgPalette(): boolean;
  isBold(): number; isItalic(): number; isUnderline(): number; isDim(): number; isInverse(): number; isStrikethrough(): number;
}
export interface LineLike { getCell(x: number): CellLike | undefined }

const hex = (n: number): string => `#${(n & 0xffffff).toString(16).padStart(6, '0')}`;

export function lineRuns(line: LineLike | undefined, cols: number): ScreenRun[] {
  const out: ScreenRun[] = [];
  for (let x = 0; line && x < cols; x++) {
    const c = line.getCell(x);
    if (!c || c.getWidth() === 0) continue;   // the second column of a double-width character
    const fg: ScreenColour = c.isFgDefault() ? null : c.isFgPalette() ? c.getFgColor() : hex(c.getFgColor());
    const bg: ScreenColour = c.isBgDefault() ? null : c.isBgPalette() ? c.getBgColor() : hex(c.getBgColor());
    const wide = c.getWidth() === 2;
    const flags = (c.isBold() ? RUN_BOLD : 0) | (c.isItalic() ? RUN_ITALIC : 0) | (c.isUnderline() ? RUN_UNDERLINE : 0) | (c.isDim() ? RUN_DIM : 0) | (c.isInverse() ? RUN_INVERSE : 0) | (c.isStrikethrough() ? RUN_STRIKE : 0) | (wide ? RUN_WIDE : 0);
    const text = c.getChars() || ' ';
    const last = out[out.length - 1];
    if (!wide && last && last[1] === fg && last[2] === bg && last[3] === flags) last[0] += text;
    else out.push([text, fg, bg, flags]);
  }
  // trailing blank space with no background is not sent
  const last = out[out.length - 1];
  if (last && last[2] === null && !(last[3] & (RUN_INVERSE | RUN_UNDERLINE))) { last[0] = last[0].replace(/ +$/, ''); if (!last[0]) out.pop(); }
  return out;
}

const same = (a: ScreenRun[] | undefined, b: ScreenRun[] | undefined): boolean => JSON.stringify(a) === JSON.stringify(b);

/** null = nothing changed. */
export function screenPatch(before: WatchScreen | null, after: WatchScreen): ScreenPatch | null {
  const all = (): ScreenPatch => ({ cols: after.cols, drop: 0, count: after.lines.length, set: after.lines.map((l, i) => [i, l]), reset: true });
  if (!before || before.cols !== after.cols) return all();
  // how far the screen has scrolled: the shift under which most lines are still themselves
  const was = before.lines.map((l) => JSON.stringify(l)); const now = after.lines.map((l) => JSON.stringify(l));
  let drop = 0; let best = -1;
  for (let k = 0; k <= Math.min(60, was.length); k++) {
    let hits = 0;
    for (let i = 0; i < now.length && i + k < was.length; i++) if (now[i] === was[i + k] && now[i] !== '[]') hits++;
    if (hits > best) { best = hits; drop = k; }
  }
  const set: Array<[number, ScreenRun[]]> = [];
  after.lines.forEach((l, i) => { if (!same(before.lines[i + drop], l)) set.push([i, l]); });
  if (set.length === 0 && drop === 0 && after.lines.length === before.lines.length) return null;
  return { cols: after.cols, drop, count: after.lines.length, set };
}

const colourOk = (v: unknown): boolean => v === null || (Number.isInteger(v) && (v as number) >= 0 && (v as number) < 256) || (typeof v === 'string' && /^#[0-9a-f]{6}$/.test(v));
const runsOk = (l: unknown): boolean => Array.isArray(l) && l.length <= MAX_SCREEN_COLS && l.every((r) => Array.isArray(r) && r.length === 4 && typeof r[0] === 'string' && r[0].length <= MAX_SCREEN_COLS * 8 && colourOk(r[1]) && colourOk(r[2]) && Number.isInteger(r[3]));

/** The screen after `patch`; null when it does not fit what is held (ask for a whole one). */
export function applyScreenPatch(before: WatchScreen | null, patch: unknown): WatchScreen | null {
  const p = patch as ScreenPatch | null;
  if (!p || !Number.isInteger(p.cols) || p.cols < 1 || p.cols > MAX_SCREEN_COLS || !Number.isInteger(p.count) || p.count < 0 || p.count > MAX_SCREEN_LINES || !Number.isInteger(p.drop) || p.drop < 0 || !Array.isArray(p.set)) return null;
  if (!p.reset && (!before || before.cols !== p.cols)) return null;
  const lines: ScreenRun[][] = Array.from({ length: p.count }, (_, i) => (p.reset ? [] : before!.lines[i + p.drop] ?? []));
  for (const e of p.set) {
    if (!Array.isArray(e) || !Number.isInteger(e[0]) || e[0] < 0 || e[0] >= p.count || !runsOk(e[1])) return null;
    lines[e[0]] = e[1];
  }
  return { cols: p.cols, lines };
}
