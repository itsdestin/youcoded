// Here-documents cut out of a command the way bash does it. WHY a reader of its own beside shell-words.ts's careful one: where a
// here-document, a quote or a `$( )` ends decides which lines are commands, and each wrong guess left lines bash runs unjudged
// (a commit message that says "case", then a note with an apostrophe). splitHeredocs judges both readings; the strictest answer wins.
// tests/permission-checks-bash-oracle.test.ts holds this reader to what bash really runs.
import { spend } from './work-limit';
import type { HeredocBody } from './shell-words';

interface Doc { delimiter: string; quoted: boolean; strip: boolean; feeder: string }
interface Asks {
  /** The command the text is fed to, from what stands before `<<` on its line and behind its end word. */
  feeder: (front: string, behind: string) => string;
  /** The bodies to judge for one here-document. */
  bodies: (body: string, feeder: string, quoted: boolean) => HeredocBody[];
}

const wordStart = (text: string, i: number) => i === 0 || /[\s;&|()<>`]/.test(text[i - 1]);
/** Where a command starts: `[[` and `((` are a test or a sum only there. As an argument (`echo [[`) they are plain words. */
const commandStart = (text: string, i: number): boolean => {
  const before = text.slice(Math.max(0, i - 40), i).replace(/[ \t]+$/, '');
  return before === '' || /[\n;&|(!{]$/.test(before) || /(?:^|[\s;&|(])(?:then|do|else|elif|if|while|until)$/.test(before);
};

/** Inside quotes or `${ }`: the index the scan goes on from. Nothing in there starts a here-document. */
function quoted(text: string, i: number, open: string[]): number {
  const c = text[i];
  const top = open.at(-1);
  if (top === "'" || top === "$'") { if (c === '\\' && top === "$'") return i + 1; if (c === "'") open.pop(); return i; }
  if (c === '\\') return i + 1;
  if (top === '{') { if (c === '}') open.pop(); else if (c === '"' || c === "'") open.push(c); return i; }
  // top is `"`
  if (c === '"') open.pop();
  else if (c === '`') open.push('`');
  else if (c === '$' && text[i + 1] === '(') { open.push(text[i + 2] === '(' ? 'sum' : '('); return i + (text[i + 2] === '(' ? 2 : 1); }
  else if (c === '$' && text[i + 1] === '{') { open.push('{'); return i + 1; }
  return i;
}

/** Outside quotes: the index the scan goes on from, or -1 where a `<<` may start a here-document. */
function unquoted(text: string, i: number, open: string[]): number {
  const c = text[i];
  const top = open.at(-1);
  const sum = top === 'sum' || top === '[[' || top === 'word[';
  if (c === '\\') return i + 1;
  if (c === '#' && wordStart(text, i) && !sum) { const end = text.indexOf('\n', i); return end === -1 ? text.length - 1 : end - 1; }
  if (c === '`') { if (top === '`') open.pop(); else open.push('`'); return i; }
  if (c === '"') { open.push('"'); return i; }
  if (c === "'") { open.push(text[i - 1] === '$' ? "$'" : "'"); return i; }
  if (c === '$' && text[i + 1] === '{') { open.push('{'); return i + 1; }
  if (c === '$' && text[i + 1] === '(') { open.push(text[i + 2] === '(' ? 'sum' : '('); return i + (text[i + 2] === '(' ? 2 : 1); }
  if (c === '(' && text[i + 1] === '(' && commandStart(text, i) && top !== 'sum') { open.push('sum'); return i + 1; }
  if (c === '(') { open.push(top === 'sum' ? 'sum' : '('); return i; }
  if (c === ')') {
    if (top === 'sum' && text[i + 1] === ')' && open.at(-2) !== 'sum') { open.pop(); return i + 1; }
    if (top === '(' || top === 'sum') open.pop();
    return i;
  }
  if (top === 'word[' || c === '[' || c === ']') { const next = bracket(text, i, open); if (next !== -1) return next; }
  if (/[a-z]/.test(c) && wordStart(text, i) && !sum) return keyword(text, i, open);
  if (top === 'case' && c === ')') return i; // a pattern's end, not a `$( )`'s
  if (c === '<' && text.startsWith('<<<', i)) return i + 2; // a here-string
  // `<\⏎<` is `<<` too: bash drops a backslash and line break before it reads the line.
  return c === '<' && /^<(?:\\\n)*</.test(text.slice(i, i + 12)) && !sum ? -1 : i;
}

/** `a[1<<2]=3`: inside a word, `[ … ]` is a sum until it closes or the word ends. `[[ … ]]` is a test. -1: no bracket here. */
function bracket(text: string, i: number, open: string[]): number {
  const c = text[i];
  const top = open.at(-1);
  if (top === 'word[') { if (c === ']' || /[\s;&|]/.test(c)) open.pop(); return i; }
  if (c === '[' && !wordStart(text, i) && text[i + 1] !== '[') { open.push('word['); return i; }
  if (c === '[' && text[i + 1] === '[' && commandStart(text, i)) { open.push('[['); return i + 1; }
  if (c === ']' && text[i + 1] === ']' && top === '[[') { open.pop(); return i + 1; }
  return -1;
}

/** `case … esac`: its patterns end in `)`, which closes no `$( )`. */
function keyword(text: string, i: number, open: string[]): number {
  const word = /^[a-z]+/.exec(text.slice(i, i + 5))![0];
  const top = open.at(-1);
  if (word === 'case' && /^\s/.test(text[i + 4] ?? '')) open.push('case');
  else if (word === 'esac' && top === 'case' && !/\w/.test(text[i + 4] ?? '')) open.pop();
  let k = i;
  while (k + 1 < text.length && /[a-z]/.test(text[k + 1])) k++;
  return k;
}

/** The text of one here-document from index `at`, and where the next begins. An unquoted end word joins a line ending in `\`. */
function readBody(text: string, at: number, doc: Doc): { body: string; next: number } {
  const lines: string[] = [];
  while (at <= text.length) {
    let end = text.indexOf('\n', at);
    if (end === -1) end = text.length;
    let line = text.slice(at, end);
    while (!doc.quoted && /(?:^|[^\\])(?:\\\\)*\\$/.test(line) && end < text.length) {
      const next = text.indexOf('\n', end + 1);
      const stop = next === -1 ? text.length : next;
      line = line.slice(0, -1) + text.slice(end + 1, stop);
      end = stop;
    }
    spend(line.length);
    at = end + 1;
    if ((doc.strip ? line.replace(/^\t+/, '') : line) === doc.delimiter) break;
    lines.push(line);
  }
  return { body: lines.join('\n'), next: at };
}

/**
 * `<<` counts outside quotes, comments, sums and `[[ ]]`, also several on one line; their texts follow the line in order; an end line is
 * matched after `<<-` removes tabs. `text`: the command without the texts. `script`: the same with each `<<WORD` as `</dev/null`, so reading
 * it again finds no here-document.
 */
export function asBashCuts(text: string, asks: Asks): { text: string; script: string; bodies: HeredocBody[] } {
  spend(4 * text.length);
  const bodies: HeredocBody[] = [];
  const out: string[] = [];
  const kept: string[] = []; // the same, with `<<WORD` as typed
  const open: string[] = [];
  const waiting: Doc[] = [];
  let lineStart = 0;
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const top = open.at(-1);
    if (top === "'" || top === "$'" || top === '"' || top === '{') { i = quoted(text, i, open); continue; }
    if (text[i] !== '\n') {
      const next = unquoted(text, i, open);
      if (next !== -1) { i = next; continue; }
      const m = /^<(?:\\\n)*<(-?)[ \t]*((?:[^\s;&|<>()'"\\]|\\.|'[^']*'|"[^"]*")+)/.exec(text.slice(i, i + 300));
      if (!m) { i++; continue; }
      const lineEnd = text.indexOf('\n', i);
      waiting.push({
        delimiter: m[2].replace(/\\(.)|['"]/g, '$1'), quoted: /['"\\]/.test(m[2]), strip: m[1] === '-',
        // WHY at most 300 characters each side: a line of many `<<A` would otherwise be read again for each one.
        feeder: asks.feeder(text.slice(Math.max(lineStart, i - 300), i), text.slice(i + m[0].length, Math.min(lineEnd === -1 ? text.length : lineEnd, i + 300))),
      });
      out.push(text.slice(from, i), '</dev/null');
      kept.push(text.slice(from, i), m[0]);
      from = i + m[0].length;
      i = from - 1;
      continue;
    }
    lineStart = i + 1;
    if (waiting.length === 0) continue;
    // The texts start on the next line, one after the other.
    let at = i + 1;
    for (const doc of waiting) {
      const { body, next } = readBody(text, at, doc);
      at = next;
      bodies.push(...asks.bodies(body, doc.feeder, doc.quoted));
    }
    out.push(text.slice(from, i + 1));
    kept.push(text.slice(from, i + 1));
    from = Math.min(at, text.length);
    waiting.length = 0;
    lineStart = from;
    i = from - 1;
  }
  if (waiting.length > 0) { out.push(text.slice(from)); kept.push(text.slice(from)); from = text.length; for (const doc of waiting) bodies.push({ body: '', feeder: doc.feeder }); }
  out.push(text.slice(from));
  kept.push(text.slice(from));
  return { text: kept.join(''), script: out.join(''), bodies };
}
