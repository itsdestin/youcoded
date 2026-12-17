// Wildcard matching for the permission checks, in one pass and without ever going back.
//
// WHY not a regular expression: these checks run on the app's main thread, on text an assistant wrote, before any card is drawn. Each `*`
// used to become `.*` in a pattern, and a pattern with several of those can take exponentially longer with every star, so one crafted
// command froze every chat and window with nobody able to decline it (2026-12-16).
// tests/permission-checks-cost.test.ts counts `cost.steps` for crafted commands and refuses a new pattern built from command text.

/** Characters looked at by the permission checks' own loops. Only tests read it: they compare counts, never time. */
export const cost = { steps: 0 };

/** One character as a caseless pattern compares it. */
function fold(c: string): string {
  const up = c.toUpperCase();
  // The same two exceptions a caseless RegExp makes: 'ß' stays itself, and a non-English letter never turns into an English one.
  return up.length !== 1 || (c > '\x7f' && up <= '\x7f') ? c : up;
}
// eslint-disable-next-line no-control-regex
const foldText = (text: string): string => text.replace(/[\ud800-\udfff]+|[^\x00-\x7f\ud800-\udfff]+|[\x00-\x7f]+/g, (run) => {
  if (run >= '\ud800' && run < '\ue000') return run; // halves of an emoji have no capitals
  const up = run.toUpperCase();
  // eslint-disable-next-line no-control-regex
  return run <= '\x7f' || (up.length === run.length && !/[\x00-\x7f]/.test(up)) ? up : Array.from(run, fold).join('');
});

const LINE_END = /[\n\r\u2028\u2029]/;

/** Does `literal` (which may hold `?` = any one character but a line end) sit in `text` at `at`? */
function sitsAt(text: string, literal: string, at: number): boolean {
  for (let k = 0; k < literal.length; k++) {
    cost.steps++;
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
  cost.steps += text.length + pattern.length;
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
    else { const found = at < 0 ? -1 : text.lastIndexOf(piece, at); cost.steps += at - found; at = found; }
    if (at < first.length) return null;
    starts[i] = at;
    end = at;
  }
  return pieces.slice(1).map((_, i) => subject.slice(starts[i] + pieces[i].length, starts[i + 1]));
}

export const wildcardMatches = (pattern: string, subject: string): boolean => wildcardParts(pattern, subject) !== null;

/** One character of a file name pattern: itself, any character, any text, or one of a set. */
export type NamePiece = { lit: string } | { any: true } | { star: true } | { set: string };

/** Is `c` in the text between `[` and `]`? Anything this cannot read for certain counts as yes: it only ever adds a question. */
function setHas(set: string, c: string): boolean {
  if (/\[[:.=]/.test(set)) return true; // [[:alpha:]] and the like
  const not = set[0] === '!' || set[0] === '^';
  let found = false;
  for (let i = not ? 1 : 0; i < set.length; i++) {
    cost.steps++;
    const range = set[i + 1] === '-' && i + 2 < set.length;
    const to = range ? set[i + 2] : set[i];
    if ([c.toLowerCase(), c.toUpperCase()].some((x) => x >= set[i] && x <= to)) found = true;
    if (range) i += 2;
  }
  return not ? !found || /[A-Za-z]/.test(c) : found; // `[!D]` still allows `d`
}

/** Can these pieces spell `name`? Case ignored unless `exactCase` (then sets are not used). One pass over the pattern for every character of the name. */
export function namePiecesMatch(pieces: NamePiece[], name: string, exactCase = false): boolean {
  let reached = new Set([0]); // how much of the name the pieces so far can have spelled
  for (let i = 0; i < pieces.length; i++) {
    const piece = pieces[i];
    cost.steps += reached.size;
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
