// Wildcard matching for the permission checks, in one pass and without ever going back.
//
// WHY not a regular expression: these checks run on the app's main thread, on text an assistant wrote, before any card is drawn. Each `*`
// used to become `.*` in a pattern, and a pattern with several of those can take exponentially longer with every star, so one crafted
// command froze every chat and window with nobody able to decline it (2026-12-16).
// tests/permission-checks-cost.test.ts counts the steps for crafted commands and refuses a new pattern built from command text.
import { once, spend } from './work-limit';

/** One character as a caseless pattern compares it. */
export function foldChar(c: string): string {
  const up = c.toUpperCase();
  // The same two exceptions a caseless RegExp makes: 'ß' stays itself, and a non-English letter never turns into an English one.
  return up.length !== 1 || (c > '\x7f' && up <= '\x7f') ? c : up;
}
/** Remembered for a long text: every rule asks about the same command. */
const foldText = (text: string): string => (text.length < 64 ? foldRuns(text) : once(`fold ${text}`, () => foldRuns(text)));
// eslint-disable-next-line no-control-regex
const foldRuns = (text: string): string => text.replace(/[\ud800-\udfff]+|[^\x00-\x7f\ud800-\udfff]+|[\x00-\x7f]+/g, (run) => {
  spend(6 + run.length / 8);
  if (run >= '\ud800' && run < '\ue000') return run; // halves of an emoji have no capitals
  const up = run.toUpperCase();
  // eslint-disable-next-line no-control-regex
  return run <= '\x7f' || (up.length === run.length && !/[\x00-\x7f]/.test(up)) ? up : Array.from(run, foldChar).join('');
});

const LINE_END = /[\n\r\u2028\u2029]/;

/** Does `literal` (which may hold `?` = any one character but a line end) sit in `text` at `at`? */
function sitsAt(text: string, literal: string, at: number): boolean {
  for (let k = 0; k < literal.length; k++) {
    spend(1);
    if (literal[k] === '?' ? at + k >= text.length || LINE_END.test(text[at + k]) : literal[k] !== text[at + k]) return false;
  }
  return true;
}

/**
 * What each `*` of `pattern` stood for in `subject`, or null when it does not match. `*` is any text, `?` any one character, case ignored.
 * The first `*` takes as much as it can, then the second, as a pattern would: that is why the pieces are placed from the right.
 */
export function wildcardParts(pattern: string, subject: string): string[] | null {
  const text = foldText(subject);
  const pieces = foldText(pattern).split('*');
  spend(8 + (text.length + pattern.length) / 8);
  const first = pieces[0];
  if (pieces.length === 1) return text.length === first.length && sitsAt(text, first, 0) ? [] : null;
  if (!sitsAt(text, first, 0)) return null;
  const starts = [0]; // where each piece begins
  let end = text.length;
  for (let i = pieces.length - 1; i > 0; i--) {
    const piece = pieces[i];
    let at = end - piece.length;
    if (i === pieces.length - 1) { if (at < first.length || !sitsAt(text, piece, at)) return null; }
    else if (piece.includes('?')) while (at >= first.length && !sitsAt(text, piece, at)) at--;
    else { const found = at < 0 ? -1 : text.lastIndexOf(piece, at); spend((at - found) / 8); at = found; }
    if (at < first.length) return null;
    starts[i] = at;
    end = at;
  }
  return pieces.slice(1).map((_, i) => subject.slice(starts[i] + pieces[i].length, starts[i + 1]));
}

export const wildcardMatches = (pattern: string, subject: string): boolean => wildcardParts(pattern, subject) !== null;

/** One character of a file name pattern: itself, any character, any text, or one of a set (one place per ASCII character). */
export type NamePiece = { lit: string } | { any: true } | { star: true; /** Stands for a `[…]` that was not worked out, most likely one character. */ set?: true } | { set: Uint8Array };

/**
 * The `[…]` that starts at `at`, or null when nothing closes it (then its characters are plain ones). `isQuoted` says which characters were
 * typed in quotes; `lastClose` is the last `]` that can close a set.
 * WHY so quick to say "any character": what a set may stand for differs between shells and languages. Only plain letters, digits and ranges
 * of them are read; every other form counts as "could match", because a wrong no would let a command through unasked.
 */
function readSet(text: string, at: number, isQuoted: (i: number) => boolean, lastClose: number): { piece: NamePiece; next: number } | null {
  if (lastClose <= at + 1) return null;
  const not = (text[at + 1] === '!' || text[at + 1] === '^') && !isQuoted(at + 1);
  const from = at + (not ? 2 : 1);
  let end = from;
  let sure = text[at + 1] !== '^'; // `[^d]` is "not d" in bash and "^ or d" in a plain sh
  // A `]` right at the start is one of the characters. `[:lower:]`, `[=d=]` and `[.d.]` hold a `]` of their own.
  for (; end <= lastClose && !(text[end] === ']' && end > from && !isQuoted(end)); end++) {
    spend(1);
    if (isQuoted(end)) sure = false;
    if (text[end] !== '[' || !':=.'.includes(text[end + 1] ?? ' ')) continue;
    const close = text.indexOf(`${text[end + 1]}]`, end + 2);
    if (close === -1 || close + 1 >= lastClose) return { piece: { star: true, set: true }, next: lastClose + 1 }; // no telling where the set ends
    sure = false;
    end = close + 1;
  }
  if (end > lastClose) return null;
  // WHY any text and not any one character: a shell that does not know `[:lower:]` ends the set at its first `]`.
  if (!sure) return { piece: { star: true, set: true }, next: end + 1 };
  const listed = new Uint8Array(128);
  const ranges = new Set<string>();
  const add = (c: string) => {
    spend(4);
    for (const x of [c.toLowerCase(), c.toUpperCase()]) if (x.charCodeAt(0) < 128) listed[x.charCodeAt(0)] = 1;
  };
  for (let i = from; i < end; i++) {
    spend(1);
    add(text[i]);
    if (text[i + 1] !== '-' || i + 2 >= end) continue;
    const [low, high] = [text[i].toLowerCase(), text[i + 2].toLowerCase()];
    if (!/^(?:[a-z][a-z]|\d\d)$/.test(low + high) || low > high) return { piece: { any: true }, next: end + 1 };
    if (ranges.has(low + high)) continue;
    ranges.add(low + high);
    for (let c = low.charCodeAt(0); c <= high.charCodeAt(0); c++) add(String.fromCharCode(c));
  }
  // WHY letters stay possible in `[!D]`: file names are compared without capitals, and it still allows `d`.
  if (not) for (let c = 0; c < 128; c++) listed[c] = !listed[c] || /[a-z]/i.test(String.fromCharCode(c)) ? 1 : 0;
  return { piece: { set: listed }, next: end + 1 };
}

/** A file name pattern cut into its pieces. `glob` marks the characters that are wildcards, `bare` the ones typed without quotes. */
export function readPieces(text: string, glob: readonly boolean[], bare?: readonly boolean[]): NamePiece[] {
  const isQuoted = (i: number) => bare !== undefined && !bare[i];
  let lastClose = text.length - 1;
  while (lastClose >= 0 && (text[lastClose] !== ']' || isQuoted(lastClose))) lastClose--;
  spend(2 * text.length);
  const pieces: NamePiece[] = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const set = glob[i] && c === '[' ? readSet(text, i, isQuoted, lastClose) : null;
    if (set) { pieces.push(set.piece); i = set.next - 1; }
    else pieces.push(glob[i] && c === '*' ? { star: true } : glob[i] && c === '?' ? { any: true } : { lit: c });
  }
  return pieces;
}

const setHas = (set: Uint8Array, c: string): boolean => c.charCodeAt(0) >= 128 || set[c.charCodeAt(0)] === 1;

/** Can these pieces spell `name`? Case ignored unless `exactCase` (then sets are not used). One pass over the pattern for every character of the name. */
export function namePiecesMatch(pieces: NamePiece[], name: string, exactCase = false): boolean {
  spend(12);
  let reached = new Set([0]); // how much of the name the pieces so far can have spelled
  for (let i = 0; i < pieces.length; i++) {
    const piece = pieces[i];
    spend(2 + 2 * reached.size);
    if (reached.size === 0) return false;
    if ('star' in piece) {
      if (i > 0 && 'star' in pieces[i - 1]) continue; // a run of stars is one star
      const from = Math.min(...reached);
      reached = new Set(Array.from({ length: name.length - from + 1 }, (_, k) => from + k));
      continue;
    }
    const next = new Set<number>();
    for (const at of reached) {
      if (at >= name.length) continue;
      if ('any' in piece || ('set' in piece ? setHas(piece.set, name[at]) : piece.lit === name[at] || (!exactCase && piece.lit.toLowerCase() === name[at].toLowerCase()))) next.add(at + 1);
    }
    reached = next;
  }
  return reached.has(name.length);
}
