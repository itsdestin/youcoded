// A small, honest reader of shell command text, shared by the two permission
// floors that sit below every rule: the removal-target floor (rm-target.ts) and
// the secret-path floor (bash-secret-paths.ts). Both need the SAME answer to
// "which words does this command have, and what will the shell do to them?",
// so they read it through one tokenizer rather than two that drift.
//
// It is not a shell. It knows quotes, backslash escapes, the operators that end
// one simple command, `$VAR` / `${VAR}` / `${VAR:?}`, and `$(…)` / backticks —
// enough to resolve the targets these checks care about. When it cannot know
// something (a variable's value, a command's output) it RECORDS that, so each
// floor can decide to fail toward asking with a reason that is true.

import { namePiecesMatch, readPieces } from './wildcard-match';
import { once, spend } from './work-limit';

/** One `$NAME` / `${…}` expansion inside a word's value. */
interface VarSpan {
  /** Offsets into Word.value (end exclusive). The value keeps the raw text. */
  start: number;
  end: number;
  /** `${X:?}` / `${X?}`: the shell aborts when X is unset or empty, so it can
   *  never expand to nothing — a guarded variable is never "empty". */
  guarded: boolean;
}

/** One shell word, quotes removed, remembering what the shell would do to it. */
export interface Word {
  value: string;
  /** Per character of `value`: true where an UNQUOTED glob character sits. */
  glob: boolean[];
  /** Variable expansions, in order. Their raw text stays in `value`. */
  vars: VarSpan[];
  /** Command substitutions (`$(…)`, backticks). Their raw text stays in
   *  `value`; the inner command is also returned in Tokenized.nested. */
  subs: Array<{ start: number; end: number }>;
  /** The word starts with an unquoted `~`. */
  tilde: boolean;
  /** Per character of `value`: true where it was typed without quotes or a backslash. Absent = treat as all true. */
  bare?: boolean[];
  /** A `{…}` list too long to write out stands here as one `*`, and that `*` can also be a leading dot. */
  loose?: boolean;
  op?: undefined;
}
export interface Op { op: string }
type Token = Word | Op;

export interface Tokenized {
  tokens: Token[];
  /** The text of every `$(…)` and backtick substitution, to be read as a
   *  command of its own (so `x=$(rm -rf ~)` and `$(<.env)` are still seen). */
  nested: string[];
}

const GLOB_CHARS = new Set(['*', '?', '[']);
const SPECIAL_VAR = /[@*#?$!0-9-]/;

/** Index just past the `)` that closes a `$(` opened at `open` (the index of
 *  `(`). Quotes inside are skipped. Unbalanced → end of string. */
function closeParen(s: string, open: number): number {
  let depth = 1;
  let j = open + 1;
  while (j < s.length) {
    const ch = s[j];
    if (ch === '\\') { j += 2; continue; }
    if (ch === "'") { const k = s.indexOf("'", j + 1); j = k === -1 ? s.length : k + 1; continue; }
    if (ch === '"') {
      j++;
      while (j < s.length && s[j] !== '"') j += s[j] === '\\' ? 2 : 1;
      j++;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')' && --depth === 0) return j + 1;
    j++;
  }
  return s.length;
}

/** `$'…'` from its opening quote: the text bash reads there, and the index after the closing quote. */
function ansiQuoted(s: string, open: number): { text: string; next: number } {
  const plain: Record<string, string> = { a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };
  let text = '';
  let i = open + 1;
  while (i < s.length && s[i] !== "'") {
    if (s[i] !== '\\' || i + 1 >= s.length) { text += s[i++]; continue; }
    const code = /^(?:([0-7]{1,3})|x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|U([0-9a-fA-F]{1,8}))/.exec(s.slice(i + 1, i + 10));
    if (code) {
      const point = code[1] ? parseInt(code[1], 8) : parseInt(code[2] ?? code[3] ?? code[4], 16);
      text += point <= 0x10ffff ? String.fromCodePoint(point) : '';
      i += 1 + code[0].length;
    } else { text += plain[s[i + 1]] ?? s[i + 1]; i += 2; }
  }
  return { text, next: i + 1 };
}

/** Most words one `{…}` word is written out as. Past it the list is read as "anything". */
const MAX_BRACE_WORDS = 256;

/** `{a,b}` and `{1..3}` written out as the shell does: one word becomes several. `room` is how many characters may still be written. */
function expandBraces(word: Word, room: { left: number }): Word[] {
  const bare = word.bare ?? [];
  if (!bare.some((b, i) => b && word.value[i] === '{')) return [word];
  // A word being built is a list of places in the original (so quotes and variables stay known) and new characters from a range.
  type Item = number | string;
  const is = (item: Item, c: string) => typeof item === 'number' && bare[item] && word.value[item] === c;
  interface Group { start: number; end: number; commas: number[] }
  /** Closed groups in the order they close; with `first`, only the first. */
  const groups = (items: Item[], first: boolean): Group[] => {
    const open: Group[] = [];
    const found: Group[] = [];
    for (let i = 0; i < items.length; i++) {
      spend(1);
      if (is(items[i], '{')) open.push({ start: i, end: -1, commas: [] });
      else if (is(items[i], ',')) open.at(-1)?.commas.push(i);
      else if (is(items[i], '}') && open.length > 0) {
        const group = { ...open.pop()!, end: i };
        if (group.commas.length === 0 && range(items.slice(group.start + 1, Math.min(i, group.start + 40))) === null) continue;
        if (first) return [group];
        while (found.length > 0 && found.at(-1)!.start > group.start) found.pop(); // only the outermost
        found.push(group);
      }
    }
    return found;
  };
  const range = (items: Item[]): string[] | null => {
    const text = items.map((x) => (typeof x === 'number' ? word.value[x] : x)).join('');
    const m = /^(-?\d{1,9}|[A-Za-z])\.\.(-?\d{1,9}|[A-Za-z])(?:\.\.-?\d{1,9})?$/.exec(text);
    if (!m || /\d/.test(m[1]) !== /\d/.test(m[2])) return null;
    const numbers = /\d/.test(m[1]);
    const [a, b] = numbers ? [+m[1], +m[2]] : [m[1].charCodeAt(0), m[2].charCodeAt(0)];
    const low = Math.min(a, b);
    spend(200 + 10 * Math.min(Math.abs(a - b), 64));
    // WHY only the ends of a long run of numbers: `for i in {1..1000}` is everyday, and the numbers between them name nothing new.
    if (numbers && Math.abs(a - b) > 64) return [String(a), String(b)];
    return Array.from({ length: Math.abs(a - b) + 1 }, (_, i) => (numbers ? String(low + i) : String.fromCharCode(low + i)));
  };
  const built = (items: Item[], loose: boolean): Word => {
    const place = new Map<number, number>();
    spend(100 + 10 * items.length);
    items.forEach((x, i) => { if (typeof x === 'number') place.set(x, i); });
    const value = items.map((x) => (typeof x === 'number' ? word.value[x] : x)).join('');
    const moved = <T extends { start: number; end: number }>(spans: T[]): T[] => spans.filter((s) => place.has(s.start))
      .map((s) => ({ ...s, start: place.get(s.start)!, end: place.get(s.start)! + s.end - s.start }));
    return {
      value, vars: moved(word.vars), subs: moved(word.subs), tilde: value[0] === '~' && typeof items[0] === 'number' && bare[items[0]],
      glob: items.map((x) => (typeof x === 'number' ? word.glob[x] : x === '*')), bare: items.map((x) => typeof x !== 'number' || bare[x]),
      ...(loose ? { loose: true } : {}),
    };
  };
  const all: Item[] = Array.from({ length: word.value.length }, (_, i) => i);
  const open: Item[][] = [all];
  const done: Item[][] = [];
  while (open.length > 0) {
    const items = open.shift()!;
    room.left -= items.length;
    const [group] = groups(items, true);
    if (!group) { done.push(items); continue; }
    const cuts = [group.start, ...group.commas, group.end];
    const numbers = group.commas.length > 0 ? null : range(items.slice(group.start + 1, group.end))!;
    const count = numbers?.length ?? group.commas.length + 1;
    room.left -= (items.length - (group.end - group.start)) * count; // what stands around the list is copied for each choice
    if (done.length + open.length + count > MAX_BRACE_WORDS || room.left < 0) {
      const stars: Item[] = [];
      let from = 0;
      const outer = groups(all, false);
      for (const g of [...outer, { start: all.length, end: all.length }]) {
        for (let i = from; i < g.start; i++) stars.push(i);
        if (g.start < all.length) stars.push('*');
        from = g.end + 1;
      }
      return [built(stars, true)];
    }
    const choices: Item[][] = numbers?.map((text) => [...text]) ?? cuts.slice(1).map((cut, i) => items.slice(cuts[i] + 1, cut));
    open.unshift(...choices.map((choice) => [...items.slice(0, group.start), ...choice, ...items.slice(group.end + 1)]));
  }
  return done.filter((items) => items.length > 0).map((items) => built(items, false));
}

/**
 * The ways to read one command. Could the shell find other words in it than `tokenize` gives at first? Then it is read a second time.
 * WHY twice and not just the better way: the second reading can only add a question. Whatever was asked about before still is.
 */
export type Reading = 'plain' | 'bash' | 'bash-extglob';
export function readingsOf(command: string): Reading[] {
  if (/extglob/.test(command) && /[?*+@!]\(/.test(command)) return ['plain', 'bash-extglob'];
  return /\{|\$['"]|\\\r?\n|\S[<>]/.test(command) ? ['plain', 'bash'] : ['plain'];
}

/** 'bash' also reads `$'…'` and `$"…"`, joins lines split with a backslash, writes out `{a,b}` lists, and starts a
 *  new word at a `>` or `<` typed against the one before it (`cat .env>x`, `echo a>~/.youcoded/permissions.json`).
 *  'bash-extglob' also takes the wider wildcards (`@(a|b)`) as one `*`; bash knows them only after `extglob` was switched on. */
export function tokenize(command: string, backslashEscapes: boolean, reading: Reading = 'plain'): Tokenized {
  return once(`words ${backslashEscapes} ${reading} ${command}`, () => cutIntoWords(command, backslashEscapes, reading));
}

function cutIntoWords(command: string, backslashEscapes: boolean, reading: Reading): Tokenized {
  const asBash = reading !== 'plain';
  const out: Token[] = [];
  const nested: string[] = [];
  let cur: Word | null = null;
  const room = { left: 3 * command.length + 4000 };
  let sign = false; // the word so far is a redirect sign (`2>`), with no file name yet
  const start = (): Word => (cur ??= { value: '', glob: [], vars: [], subs: [], tilde: false, bare: [] });
  const push = (ch: string, isGlob = false, bare = false) => { const w = start(); w.value += ch; w.glob.push(isGlob); w.bare!.push(bare); sign = false; };
  // WHY by position and not `for…of`: an emoji is two places in `value`, and `glob` must have one entry for each.
  const pushRaw = (text: string) => { for (let k = 0; k < text.length; k++) push(text[k]); };
  const end = () => { if (cur) { if (asBash) out.push(...expandBraces(cur, room)); else out.push(cur); } cur = null; };
  spend(4 * command.length);

  /** Read an expansion starting at `$` or a backtick at index i; append its
   *  raw text to the current word and record it. Returns the index after it,
   *  or -1 when the `$` is a literal dollar sign. */
  const expansion = (i: number): number => {
    const c = command[i];
    if (c === '`') {
      const close = command.indexOf('`', i + 1);
      const stop = close === -1 ? command.length : close + 1;
      nested.push(command.slice(i + 1, close === -1 ? command.length : close));
      const w = start(); const s = w.value.length; pushRaw(command.slice(i, stop)); w.subs.push({ start: s, end: w.value.length });
      return stop;
    }
    const next = command[i + 1];
    if (next === '(') {
      const stop = closeParen(command, i + 1);
      nested.push(command.slice(i + 2, Math.max(i + 2, stop - 1)));
      const w = start(); const s = w.value.length; pushRaw(command.slice(i, stop)); w.subs.push({ start: s, end: w.value.length });
      return stop;
    }
    let stop = -1;
    let guarded = false;
    if (next === '{') {
      const close = command.indexOf('}', i + 2);
      stop = close === -1 ? command.length : close + 1;
      guarded = /^\$\{[A-Za-z_0-9]+:?\?/.test(command.slice(i, stop));
    } else if (next !== undefined && /[A-Za-z_]/.test(next)) {
      stop = i + 1;
      while (stop < command.length && /[A-Za-z0-9_]/.test(command[stop])) stop++;
      // PowerShell's `$env:NAME`.
      if (command.slice(i + 1, stop).toLowerCase() === 'env' && command[stop] === ':') {
        stop++;
        while (stop < command.length && /[A-Za-z0-9_]/.test(command[stop])) stop++;
      }
    } else if (next !== undefined && SPECIAL_VAR.test(next)) {
      stop = i + 2;
    }
    if (stop === -1) return -1;
    const w = start(); const s = w.value.length; pushRaw(command.slice(i, stop));
    w.vars.push({ start: s, end: w.value.length, guarded });
    return stop;
  };

  let i = 0;
  while (i < command.length) {
    const c = command[i];
    if (c === ' ' || c === '\t') { end(); i++; continue; }
    if (c === '\n' || c === ';' || c === '(' || c === ')') { end(); out.push({ op: c }); i++; continue; }
    if (c === '&' || c === '|') {
      // `2>&1` / `&>file` keep their `&` inside the word; only a separator splits.
      const prev = command[i - 1];
      if (c === '&' && (prev === '>' || prev === '<' || command[i + 1] === '>')) {
        if (asBash && prev !== '>' && prev !== '<') end();
        push(c, false, true);
        i++;
        continue;
      }
      end();
      const two = command.slice(i, i + 2);
      if (two === '&&' || two === '||') { out.push({ op: two }); i += 2; } else { out.push({ op: c }); i++; }
      continue;
    }
    if (asBash && c === '\\' && /^\r?\n/.test(command.slice(i + 1, i + 3))) { i += command[i + 1] === '\r' ? 3 : 2; continue; }
    if (asBash && c === '$' && command[i + 1] === "'") {
      start();
      const { text, next } = ansiQuoted(command, i + 1);
      pushRaw(text);
      i = next;
      continue;
    }
    if (asBash && c === '$' && command[i + 1] === '"') { i++; continue; }
    if (reading === 'bash-extglob' && command[i + 1] === '(' && /[?*+@!]/.test(c)) {
      const stop = closeParen(command, i + 1);
      push('*', true, true);
      if (/[(|]\./.test(command.slice(i + 1, stop))) cur!.loose = true; // a dot typed inside counts as typed
      i = stop;
      continue;
    }
    // Backslash escapes are POSIX; on Windows it is the path separator
    // (PowerShell and cmd do not escape with it), so it stays literal there.
    if (backslashEscapes && c === '\\' && i + 1 < command.length) { push(command[i + 1]); i += 2; continue; }
    if (c === "'") {
      start();
      const close = command.indexOf("'", i + 1);
      pushRaw(close === -1 ? command.slice(i + 1) : command.slice(i + 1, close));
      i = close === -1 ? command.length : close + 1;
      continue;
    }
    if (c === '"') {
      start();
      i++;
      while (i < command.length && command[i] !== '"') {
        if (asBash && command[i] === '\\' && command[i + 1] === '\n') { i += 2; continue; }
        if (command[i] === '\\' && i + 1 < command.length) { push(command[i + 1]); i += 2; continue; }
        if (command[i] === '$' || command[i] === '`') {
          const next = expansion(i);
          if (next !== -1) { i = next; continue; }
        }
        push(command[i]);
        i++;
      }
      i++;
      continue;
    }
    if (c === '$' || c === '`') {
      const next = expansion(i);
      if (next !== -1) { i = next; continue; }
    }
    // An unquoted `#` starting a word begins a comment: the rest of the line is
    // not part of the command. WHY (review N8): `rm -rf build # clean ~` was
    // read as removing the home folder, and `npm test # needs .env` as naming
    // a secret file.
    if (c === '#' && !cur) {
      const nl = command.indexOf('\n', i);
      i = nl === -1 ? command.length : nl;
      continue;
    }
    if (asBash && (c === '>' || c === '<')) {
      const typed = (cur as Word | null)?.value;
      if (typed !== undefined && !sign && !/^(?:\d+|&)$/.test(typed)) end(); // the `2` of `2>` belongs to the sign
      push(c, false, true);
      sign = true;
      i++;
      continue;
    }
    if (c === '~' && !cur) start().tilde = true;
    push(c, GLOB_CHARS.has(c), true);
    i++;
  }
  end();
  return { tokens: out, nested };
}

/** A heredoc body and the command it is fed to. */
export interface HeredocBody { body: string; feeder: string }

/** Commands that RUN a heredoc body as shell commands (`bash <<EOF`,
 *  `sudo sh <<EOF`, `ssh host <<EOF`). Any other feeder (`cat > notes.md`,
 *  `git commit -m "$(cat <<EOF …)"`) receives the body as TEXT. */
export const SHELL_FEEDERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ssh']);
/** Interpreters whose inline script can open files (`python3 - <<EOF`, `-c`). */
export const INTERPRETERS = new Set(['python', 'python3', 'python2', 'node', 'ruby', 'perl', 'deno', 'bun', 'php']);

/** Split heredoc BODIES (the lines after `<<EOF` up to the `EOF` line) out of
 *  the text, each with the command it feeds. WHY (review N9): a body is text
 *  fed to a command, not a command — `cat > notes.md <<EOF … rm -rf ~ … EOF`
 *  was read as removing the home folder — UNLESS the feeder runs it as a
 *  script, which the caller decides from `feeder`. Works on raw lines, so a
 *  heredoc inside `$(…)` is removed before the tokenizer ever sees it. */
export function splitHeredocs(text: string): { text: string; bodies: HeredocBody[] } {
  return once(`heredocs ${text}`, () => cutHeredocs(text));
}

function cutHeredocs(text: string): { text: string; bodies: HeredocBody[] } {
  spend(text.length);
  const lines = text.split('\n');
  const out: string[] = [];
  const bodies: HeredocBody[] = [];
  let open: { delimiter: string; feeder: string; lines: string[] } | null = null;
  for (const line of lines) {
    if (open) {
      if (line.trim() === open.delimiter) { bodies.push({ body: open.lines.join('\n'), feeder: open.feeder }); open = null; }
      else open.lines.push(line);
      continue;
    }
    out.push(line);
    const m = line.match(/<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/);
    if (m && m.index !== undefined && !line.includes('<<<')) {
      // The feeder is the last simple command before `<<` on this line.
      const before = line.slice(0, m.index).split(/[;&|(`]|\$\(/).pop() ?? '';
      const words = tokenize(before, true).tokens.filter((t): t is Word => !(t as Op).op);
      const w = commandIndex(words);
      open = { delimiter: m[2], feeder: w < words.length ? baseName(words[w].value) : '', lines: [] };
    }
  }
  if (open) bodies.push({ body: open.lines.join('\n'), feeder: open.feeder });
  return { text: out.join('\n'), bodies };
}

/** The rest of a word from character `from` on, as a word of its own (`<.env` → `.env`). */
export function wordTail(word: Word, from: number): Word {
  const moved = <T extends { start: number; end: number }>(spans: T[]): T[] => spans.filter((s) => s.start >= from).map((s) => ({ ...s, start: s.start - from, end: s.end - from }));
  spend(word.value.length);
  return { ...word, value: word.value.slice(from), glob: word.glob.slice(from), bare: word.bare?.slice(from), vars: moved(word.vars), subs: moved(word.subs), tilde: word.value[from] === '~' };
}

/** find's actions that run a command, ended by `;` or `+`. */
export const FIND_EXEC = new Set(['-exec', '-execdir', '-ok', '-okdir']);

/**
 * A longer command is not read. WHY this number: Linux cannot start one at all (a single argument may hold 131,072 bytes), so no command
 * that could have run asks because of it.
 */
export const MAX_COMMAND = 131_072;
/** How deep a command may sit inside others (`$(…)`, `bash -c`, `eval`, `find -exec`). Everyday ones go two or three deep. */
const MAX_NESTING = 16;

let judged: { command: string; posix: boolean; hard: boolean } | null = null;
/**
 * Too long, or commands inside commands too deep, to be read. (How much WORK a command may take is work-limit.ts.)
 * The floors then say nothing, EXCEPT the saved-permissions one, which is asked last and stops with "can't be confirmed".
 */
export function tooHardToRead(command: string, posix: boolean): boolean {
  if (judged?.command === command && judged.posix === posix) return judged.hard;
  const visit = (words: Word[], depth: number, reading: Reading): boolean => {
    if (depth > MAX_NESTING) return true;
    const w = commandIndex(words);
    if (w >= words.length) return false;
    const name = baseName(words[w].value);
    const args = words.slice(w + 1);
    const script = inlineShellScript(name, args);
    if (script !== null) return measure(script, depth + 1, reading);
    if (name !== 'find') return false;
    for (let i = 0; i < args.length; i++) {
      if (!FIND_EXEC.has(args[i].value)) continue;
      const from = ++i;
      while (i < args.length && args[i].value !== ';' && args[i].value !== '+') i++;
      if (visit(args.slice(from, i), depth + 1, reading)) return true;
    }
    return false;
  };
  const measure = (source: string, depth: number, reading: Reading): boolean => {
    if (depth > MAX_NESTING) return true;
    const { text, bodies } = splitHeredocs(source);
    const { tokens, nested } = tokenize(text, posix, reading);
    let words: Word[] = [];
    for (const token of [...tokens, { op: 'end' } as Op]) {
      if ((token as Op).op === undefined) { words.push(token as Word); continue; }
      if (visit(words, depth, reading)) return true;
      words = [];
    }
    return nested.some((inner) => measure(inner, depth + 1, reading)) || bodies.some((h) => SHELL_FEEDERS.has(h.feeder) && measure(h.body, depth + 1, reading));
  };
  const hard = command.length > MAX_COMMAND || readingsOf(command).some((reading) => measure(command, 0, reading));
  judged = { command, posix, hard };
  return hard;
}

/** The command's own name, as the shell finds it: `/usr/bin/sudo` → `sudo`. */
export function baseName(value: string): string {
  const name = value.slice(Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\')) + 1).toLowerCase();
  return name.endsWith('.exe') ? name.slice(0, -4) : name;
}

/**
 * The program this word runs. A wildcard that could spell one of `wanted`, or a program that runs another one, counts as it:
 * `/usr/bin/sud? id`, `/bin/bas? -c 'rm -rf ~'`.
 */
function programName(word: Word, wanted: Iterable<string>): string {
  if (word.glob.includes(true)) {
    const from = word.value.lastIndexOf('/') + 1;
    const pieces = readPieces(word.value.slice(from), word.glob.slice(from), word.bare?.slice(from));
    // Without a letter typed (`./*`) it says nothing about which program it is.
    if (pieces.some((p) => 'lit' in p && /\w/.test(p.lit))) {
      for (const name of [...wanted, ...SHELL_FEEDERS, 'find', ...Object.keys(WRAPPERS)]) if (namePiecesMatch(pieces, name)) return name;
    }
  }
  return baseName(word.value);
}

/** `>/dev/null rm -rf x` runs rm: the words from the first one that is not a redirect. */
function afterRedirects(words: Word[]): Word[] {
  let from = 0;
  while (from < words.length) {
    const sign = /^(?:\d+|&)?(?:>>?[|&]?|<>|<(?![<(]))/.exec(words[from].value);
    if (!sign || !words[from].bare?.[0]) break;
    from += sign[0] === words[from].value ? 2 : 1; // `> file` is two words
  }
  return from === 0 ? words : words.slice(from);
}

const plainWord = (value: string): Word => ({ value, glob: Array.from({ length: value.length }, () => false), vars: [], subs: [], tilde: false });

/**
 * One command as typed, and as it runs when that is not plain to see: without the redirects in front, and with a program typed as a
 * wildcard written out. WHY the typed form stays: each check asks if ANY form makes it ask, so a second look can only add a question.
 */
export function readAs(words: Word[], wanted: Iterable<string> = []): Word[][] {
  const forms = [words];
  const bare = afterRedirects(words);
  if (bare !== words) forms.push(bare);
  for (const form of [...forms]) {
    let spelled = form;
    for (let tries = 0; tries < 4; tries++) { // a wrapper typed as a wildcard (`/usr/bin/en? sud? id`) uncovers the next one
      const w = commandIndex(spelled);
      const name = w < spelled.length ? programName(spelled[w], wanted) : '';
      if (w >= spelled.length || name === baseName(spelled[w].value)) break;
      spelled = [...spelled.slice(0, w), plainWord(name), ...spelled.slice(w + 1)];
    }
    if (spelled !== form) forms.push(spelled);
  }
  return forms;
}

/**
 * Every single command in a line, written one way: `program argument argument`, also the ones in `$(…)`, `bash -c`, `eval`, a script fed to
 * a shell and `find -exec`. WHY for the always-asks list: its patterns are plain text, and `git   push`, `a&&rm b` or a second line hid one.
 * Text in quotes stays inside its own command, so `git commit -m "git push"` is only a commit.
 */
export function singleCommands(command: string): string[] {
  const found = new Set<string>();
  const add = (words: Word[], w: number, runner: boolean) => {
    const name = baseName(words[w].value);
    let args = words.slice(w + 1);
    if (name === 'git') {
      let k = 0;
      while (k < args.length && args[k].value.startsWith('-')) k += GIT_VALUE_OPTIONS.has(args[k].value) ? 2 : 1;
      args = args.slice(k);
    }
    // WHY only these lose their folder: `./scripts/format` is the person's own script, not the Windows program.
    const line = [PLAIN_NAMES.has(name) ? name : words[w].value, ...args.map((a) => a.value)].join(' ');
    spend(line.length / 4);
    found.add(runner ? `${line} ` : line); // `xargs rm` gets its arguments later
  };
  const visit = (typed: Word[], reading: Reading, posix: boolean): void => { for (const words of readAs(typed, PLAIN_NAMES)) visitForm(words, reading, posix); };
  const visitForm = (words: Word[], reading: Reading, posix: boolean): void => {
    const last = commandIndex(words);
    // Each wrapper is a command as well: `sudo rm x` is both `sudo` and `rm`.
    for (let w = commandIndex(words, WRAPPER_NAMES); w < Math.min(last, words.length); w += 1 + commandIndex(words.slice(w + 1), WRAPPER_NAMES)) add(words, w, false);
    if (last >= words.length) return;
    add(words, last, words.slice(0, last).some((w) => INPUT_RUNNERS.has(baseName(w.value))));
    const name = baseName(words[last].value);
    const args = words.slice(last + 1);
    const script = inlineShellScript(name, args);
    if (script !== null) read(script, reading, posix);
    if (name !== 'find') return;
    for (let i = 0; i < args.length; i++) {
      if (!FIND_EXEC.has(args[i].value)) continue;
      const from = ++i;
      while (i < args.length && args[i].value !== ';' && args[i].value !== '+') i++;
      visit(args.slice(from, i), reading, posix);
    }
  };
  const read = (source: string, reading: Reading, posix: boolean): void => {
    const { text, bodies } = splitHeredocs(source);
    const { tokens, nested } = tokenize(text, posix, reading);
    let words: Word[] = [];
    for (const token of [...tokens, { op: 'end' } as Op]) {
      if ((token as Op).op === undefined) { words.push(token as Word); continue; }
      visit(words, reading, posix);
      words = [];
    }
    for (const inner of nested) read(inner, reading, posix);
    for (const h of bodies) if (SHELL_FEEDERS.has(h.feeder)) read(h.body, reading, posix);
  };
  // A backslash is part of a path in PowerShell and a quote in bash. The card does not know which shell runs, so both are read.
  for (const posix of command.includes('\\') ? [true, false] : [true]) for (const reading of readingsOf(command)) read(command, reading, posix);
  return [...found];
}

/** The script a command runs as SHELL commands: `sh -c 'cmd'`, `bash -lc …`,
 *  `sh -c -- 'cmd'`, `eval "cmd"`. null when it runs none. Shared by both
 *  floors (review N1): `bash -c 'rm -rf ~'` must be read like `rm -rf ~`. */
export function inlineShellScript(name: string, args: Word[]): string | null {
  if (name === 'eval') return args.length ? args.map((a) => a.value).join(' ') : null;
  if (!SHELL_FEEDERS.has(name) || name === 'ssh') return null;
  const c = args.findIndex((a) => /^-[a-z]*c[a-z]*$/.test(a.value));
  if (c === -1) return null;
  const script = args[c + 1]?.value === '--' ? args[c + 2] : args[c + 1];
  return script ? script.value : null;
}

/** The inline script an interpreter runs (`python -c`, `node -e/-p/--eval`,
 *  `ruby -e`, `perl -e/-E`, `deno eval`), or null. */
export function inlineInterpreterScript(name: string, args: Word[]): string | null {
  if (!INTERPRETERS.has(name)) return null;
  if (name === 'deno' && args[0]?.value === 'eval') return args[1]?.value ?? null;
  const flag = args.findIndex((a) => ['-c', '-e', '-E', '-p', '--eval', '--print', '-r'].includes(a.value));
  return flag !== -1 && args[flag + 1] ? args[flag + 1].value : null;
}

/** `$HOME`, `${HOME}`, `${HOME:?}` (and the other `${HOME:-…}` forms),
 *  `$env:USERPROFILE`, `%USERPROFILE%` at the start of a word. The guarded
 *  forms still expand to the home folder — `rm -rf "${HOME:?}"/` removes it. */
export function homeVariable(value: string): RegExpMatchArray | null {
  return value.match(/^(\$HOME|\$\{HOME(?::?[-?=+][^}]*)?\}|\$env:USERPROFILE|\$env:HOME|%USERPROFILE%)(?=$|[\\/])/i);
}

/** Replace a leading `~` (when the shell would expand it) or home variable
 *  with the home folder. Anything else is returned unchanged. */
export function expandHome(value: string, tilde: boolean, home: string): string {
  if (tilde && (value === '~' || value.startsWith('~/') || value.startsWith('~\\'))) return home + value.slice(1);
  const m = homeVariable(value);
  if (m) return home + value.slice(m[0].length);
  return value;
}

/** A folder a chain of `cd`s leads to, or null when the path is longer than any real one (each `cd a` makes the next lookup longer). */
export const knownFolder = (folder: string | null): string | null => (folder !== null && folder.length > 4096 ? null : folder);

/** `$PWD/…`, `${PWD}/…` and `~+/…` are the folder the command is in. */
export const fromHere = (value: string, tilde: boolean): string => value.replace(tilde ? /^~\+(?=$|[\\/])/ : /^(?:\$PWD|\$\{PWD\})(?=$|[\\/])/, '.');

/** Leading shell keywords and grouping words that are not the command itself:
 *  `if x; then rm …`, `for …; do rm …`, `{ rm …; }`, `! rm …`.
 *  WHY not exported: only commandIndex below reads it; the export tipped the
 *  combined branches over the knip ratchet (combined-branch fix). */
const SHELL_KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '{', '!', 'time']);

/** Commands that run another command given as their arguments, with the flags
 *  of each that take a separate value, and how many plain arguments come
 *  before the wrapped command (`timeout 5 rm …` → 1). Exported (admin-command.ts
 *  review): the admin floor needs sudo's OWN value flags to strip them back out
 *  of `visibleSudoLines` — long forms added (review, admin-password design §4)
 *  because only the short letters were here before, so `sudo --user root cmd`
 *  read `root` as the command sudo runs, not `cmd`. */
export const WRAPPERS: Record<string, { valueFlags: string[]; positionals?: number }> = {
  sudo: {
    // `-R`/`--chroot` and `-T`/`--command-timeout` (review T1-3): confirmed
    // against `sudo --help`/`man sudo` (1.9.x) as two more real options that
    // take a separate value, missed in the first pass at this fix.
    valueFlags: [
      '-u', '-g', '-C', '-h', '-p', '-U', '-D', '-r', '-t', '-R', '-T',
      '--user', '--group', '--close-from', '--host', '--prompt', '--role', '--type', '--other-user',
      '--chdir', '--chroot', '--command-timeout',
    ],
  },
  doas: { valueFlags: ['-u', '-C'] },
  command: { valueFlags: [] },
  builtin: { valueFlags: [] },
  exec: { valueFlags: ['-a'] },
  nohup: { valueFlags: [] },
  time: { valueFlags: ['-f', '-o'] },
  nice: { valueFlags: ['-n'] },
  ionice: { valueFlags: ['-c', '-n', '-p'] },
  stdbuf: { valueFlags: ['-i', '-o', '-e'] },
  env: { valueFlags: ['-u', '-C', '-S'] },
  timeout: { valueFlags: ['-s', '-k'], positionals: 1 },
  xargs: { valueFlags: ['-I', '-n', '-P', '-L', '-s', '-d', '-a', '-E', '-e'] },
  parallel: { valueFlags: ['-j', '-S', '-a', '-I', '-d', '-N', '-n', '--jobs', '--sshlogin', '--arg-file', '--colsep'] },
};
/** Commands that run another one on what they read from their input. */
export const INPUT_RUNNERS = new Set(['xargs', 'parallel']);
const WRAPPER_NAMES = new Set(Object.keys(WRAPPERS));
/** Programs the always-asks list names that may be typed with their folder (`/bin/rm`). */
const PLAIN_NAMES = new Set(['rm', 'rmdir', 'git', 'sudo']);
/** git's own options that take a separate value, before the subcommand (`git -C /repo push`). */
const GIT_VALUE_OPTIONS = new Set(['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--super-prefix', '--config-env', '--attr-source']);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** Index of the word that is the actual command, skipping `FOO=bar`
 *  assignments, shell keywords and wrappers (with their own arguments).
 *  `stopBefore` (admin-command.ts): a set of command words to STOP at rather
 *  than walk past, even though WRAPPERS lists them (WRAPPERS treats `sudo` as
 *  transparent so rm-target/bash-secret-paths can see what it runs — the admin
 *  floor needs the opposite: to see `sudo` itself as the command). */
export function commandIndex(words: Word[], stopBefore?: Set<string>): number {
  let w = 0;
  for (;;) {
    const before = w;
    spend(20);
    while (w < words.length && ASSIGNMENT.test(words[w].value)) w++;
    while (w < words.length && SHELL_KEYWORDS.has(words[w].value)) w++;
    const key = w < words.length ? baseName(words[w].value) : '';
    if (stopBefore?.has(key)) return w;
    // Own-property lookup: a command named `constructor` must not find Object's.
    const wrapper = Object.hasOwn(WRAPPERS, key) ? WRAPPERS[key] : undefined;
    if (wrapper) {
      w++;
      while (w < words.length && (words[w].value.startsWith('-') || ASSIGNMENT.test(words[w].value))) {
        w += wrapper.valueFlags.includes(words[w].value) ? 2 : 1;
      }
      w += wrapper.positionals ?? 0;
    }
    if (w === before) return w;
  }
}
