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
import { forgetAfterwards, once, spend, withinLimit } from './work-limit';
import { asBashCuts } from './shell-heredocs';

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
  /** Places in `value` where a backslash stood that the shell keeps (`"a\nb"`). Only `echo … | bash` needs to know. */
  slashes?: number[];
  /** PowerShell only: one more entry of a comma list. */
  listed?: boolean;
  op?: undefined;
}
export interface Op { op: string }
type Token = Word | Op;

export interface Tokenized {
  tokens: Token[];
  /** The text of every `$(…)` and backtick substitution, to be read as a
   *  command of its own (so `x=$(rm -rf ~)` and `$(<.env)` are still seen). */
  nested: string[];
  /** A shell in it runs text that nobody can read beforehand (`curl … | bash`). */
  unread: boolean;
}

const GLOB_CHARS = new Set(['*', '?', '[']);
const SPECIAL_VAR = /[@*#?$!0-9-]/;

/** Index just past the `)` that closes a `$(` opened at `open` (the index of
 *  `(`). Quotes inside are skipped. Unbalanced → end of string. */
const closeParen = (s: string, open: number): number => { const end = parenEnd(s, open); return end === -1 ? s.length : end; };
/** The same, or -1 when nothing closes it. */
function parenEnd(s: string, open: number): number {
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
    if (ch === '#' && /[\s;&|(]/.test(s[j - 1])) { const k = s.indexOf('\n', j); if (k === -1) return -1; j = k; continue; } // a comment: its quotes and `)` are no signs
    if (ch === '(') depth++;
    else if (ch === ')' && --depth === 0) return j + 1;
    j++;
  }
  return -1;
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
export type Reading = 'plain' | 'bash' | 'bash-extglob' | 'powershell' | 'powershell-inner';
const forPowerShell = (reading: Reading): boolean => reading === 'powershell' || reading === 'powershell-inner';
/** `posix` false: the command goes to PowerShell. */
export function readingsOf(command: string, posix = true): Reading[] {
  if (!posix && (/[,\u2018-\u201e]|-[A-Za-z]+:/.test(command) || (/['"]/.test(command) && /[*?[~\\]/.test(command)))) {
    // WHY `\"` as quotes inside quotes is a reading of its own (2026-12-21): in place of the other one it hid what came after `"C:\x\">nul`.
    return [...readingsOf(command), 'powershell', ...(command.includes('\\"') ? ['powershell-inner' as const] : [])];
  }
  if (/extglob/.test(command) && /[?*+@!]\(/.test(command)) return ['plain', 'bash-extglob'];
  return /\{|\$['"]|\\\r?\n|\S[<>]/.test(command) ? ['plain', 'bash'] : ['plain'];
}

/** 'bash' also reads `$'…'` and `$"…"`, joins lines split with a backslash, writes out `{a,b}` lists, and starts a
 *  new word at a `>` or `<` typed against the one before it (`cat .env>x`, `echo a>~/.youcoded/permissions.json`).
 *  'bash-extglob' also takes the wider wildcards (`@(a|b)`) as one `*`; bash knows them only after `extglob` was switched on. */
export function tokenize(typed: string, backslashEscapes: boolean, reading: Reading = 'plain'): Tokenized {
  return once(`words ${backslashEscapes} ${reading} ${typed}`, () => {
    // PowerShell takes curly quotes for straight ones. One character each, so every position stays the same.
    const command = forPowerShell(reading) ? typed.replace(/[\u2018-\u201b]/g, "'").replace(/[\u201c-\u201e]/g, '"') : typed;
    const { tokens, nested, lostAt } = cutIntoWords(command, backslashEscapes, reading);
    if (forPowerShell(reading)) openQuotedPaths(tokens);
    const { texts, unread } = shellInput(tokens);
    // A quote or `$(` that nothing closes may be no such sign at all, and then what follows it is commands. So it is read once more
    // without that sign, from the start, because a `cd` above counts for them.
    const again = lostAt !== -1 ? [command.slice(0, lostAt) + (command[lostAt] === '$' ? '  ' : ' ') + command.slice(lostAt + (command[lostAt] === '$' ? 2 : 1))] : [];
    return { tokens, nested: [...nested, ...texts, ...again], unread };
  });
}

/** PowerShell's own file commands: `Verb-Noun` with one of its verbs, and the short names. Not every `word-word`: `docker-compose` is a program. */
const CMDLET = /^(?:(?:get|set|add|clear|copy|move|remove|rename|new|import|export|convertfrom|convertto|convert|resolve|test|select|split|join|push|invoke|out|tee|start|compress|expand|unblock)-[a-z]+|cat|gc|type|cp|copy|cpi|mv|move|mi|ren|rni|rm|del|erase|ri|rd|rmdir|sc|ac|clc|sls|ls|dir|gci|gi|gp|sp|ii|ni|si|cd|chdir|sl|pushd|ipcsv|epcsv|tee|rvpa|cvpa)$/i;
const NOT_FILES = /^(?:select-object|get-date)$/i; // what they are given is no path on this computer
/** The place where text, not a path, is typed: what to search for, and what to write into the file. */
const textPlace = (program: string): number => (/^(?:select-string|sls)$/i.test(program) ? 0 : /^(?:set-content|add-content|sc|ac)$/i.test(program) ? 1 : -1);

/** The next word is a program: after a separator, and after `$x =`. */
const startsAnew = (word: Word): boolean => word.value === '.' || word.value.endsWith('=');

/**
 * WHY (2026-12-21): `cat 'C:\Users\me\.cl*\*.json'` read a sign-in file with no question. Quotes keep `*` and `~` as plain text in bash, but
 * PowerShell hands the text to its command, and that command looks the wildcard and the home folder up itself. WHY only its own commands:
 * an ordinary program (`git`, `rg`, `node`) gets the text as typed, and quoted patterns are everyday there.
 */
function openQuotedPaths(tokens: Token[]): void {
  let program: string | null = null;
  let place = 0; // -1 once an option was typed: from there on nobody can count places, so everything counts as a path
  let option = '';
  for (const token of tokens) {
    if (token.op !== undefined || startsAnew(token)) { program = null; continue; }
    if (program === null) { program = token.value; place = 0; option = ''; continue; }
    if (!CMDLET.test(program) || NOT_FILES.test(program)) continue;
    const before = option;
    option = token.value.startsWith('-') ? token.value.toLowerCase() : '';
    if (option) { place = -1; continue; }
    if (/^-(?:pattern|value|exclude)$/.test(before) || /^https?:/i.test(token.value)) continue;
    if (token.listed) place = -1;
    if (place !== -1 && place++ === textPlace(program)) continue;
    token.glob = token.glob.map((wild, i) => wild || '*?['.includes(token.value[i]));
    token.bare = token.glob.map(() => true);
    token.tilde ||= token.value.startsWith('~');
  }
}

function cutIntoWords(command: string, backslashEscapes: boolean, reading: Reading): Pick<Tokenized, 'tokens' | 'nested'> & { lostAt: number } {
  const asBash = reading === 'bash' || reading === 'bash-extglob';
  const out: Token[] = [];
  const nested: string[] = [];
  let cur: Word | null = null;
  const room = { left: 3 * command.length + 4000 };
  let lostAt = -1; // the first quote or `$(` nothing closes
  const lost = (at: number) => { if (lostAt === -1 || at < lostAt) lostAt = at; };
  let sign = false; // the word so far is a redirect sign (`2>`), with no file name yet
  let listed = false; // the next word follows a comma (PowerShell)
  // The program the words now being read belong to. WHY it counts on from last time: a long list asks once for each comma.
  let program: string | null = null;
  let counted = 0;
  const ownCommand = (): boolean => {
    for (; counted < out.length; counted++) { const t = out[counted]; if (t.op !== undefined || startsAnew(t)) program = null; else program ??= t.value; }
    return program !== null && CMDLET.test(program);
  };
  const start = (): Word => { if (!cur) { cur = { value: '', glob: [], vars: [], subs: [], tilde: false, bare: [], ...(listed ? { listed } : {}) }; listed = false; } return cur; };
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
      if (close === -1) lost(i);
      nested.push(command.slice(i + 1, close === -1 ? command.length : close));
      const w = start(); const s = w.value.length; pushRaw(command.slice(i, stop)); w.subs.push({ start: s, end: w.value.length });
      return stop;
    }
    const next = command[i + 1];
    if (next === '(') {
      const stop = closeParen(command, i + 1);
      if (parenEnd(command, i + 1) === -1) lost(i);
      nested.push(command.slice(i + 2, Math.max(i + 2, stop - 1)));
      const w = start(); const s = w.value.length; pushRaw(command.slice(i, stop)); w.subs.push({ start: s, end: w.value.length });
      return stop;
    }
    let stop = -1;
    let guarded = false;
    if (next === '{') {
      const close = command.indexOf('}', i + 2);
      stop = close === -1 ? command.length : close + 1;
      if (close === -1) lost(i);
      nested.push(...substitutionsIn(command.slice(i + 2, stop))); // `${x:-$(rm y)}`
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
    // PowerShell runs what stands between `{` and `}` as commands of their own, with or without spaces.
    if (forPowerShell(reading) && (c === '{' || c === '}')) { end(); out.push({ op: ';' }); i++; continue; }
    // `a,b` is a list of two, and `-Path:x` is an option and its value. WHY only its own commands: `sed -n 20,60p` names no two files.
    if (forPowerShell(reading) && (c === ',' || c === ':') && ownCommand() && (c === ',' || (c === ':' && /^-[A-Za-z]+$/.test((cur as Word | null)?.value ?? '')))) { end(); listed = c === ','; i++; continue; }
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
      if (close === -1) lost(i);
      pushRaw(close === -1 ? command.slice(i + 1) : command.slice(i + 1, close));
      i = close === -1 ? command.length : close + 1;
      continue;
    }
    if (c === '"') {
      start();
      const from = i;
      let inner = false; // inside a `\"…\"`
      i++;
      while (i < command.length && command[i] !== '"') {
        // `"rd /s \"C:\x\""`: quotes inside quotes, as Git Bash takes them. WHY only before more text: in `"C:\x\" y` the quote ends the path.
        if (reading === 'powershell-inner' && command[i] === '\\' && command[i + 1] === '"' && (inner || !/^(?:$|[\s;,)&|}])/.test(command.slice(i + 2, i + 3)))) { push('"'); inner = !inner; i += 2; continue; }
        if (asBash && command[i] === '\\' && command[i + 1] === '\n') { i += 2; continue; }
        // WHY not in PowerShell (2026-12-21): a backslash there is only a folder sign. Dropping it made `"C:\Users\me\.ssh\id_rsa"` one
        // meaningless name, so a quoted path to a secret file was read with no question.
        if (!forPowerShell(reading) && command[i] === '\\' && i + 1 < command.length) {
          if (!'$`"\\\n'.includes(command[i + 1])) (start().slashes ??= []).push(start().value.length);
          push(command[i + 1]);
          i += 2;
          continue;
        }
        if (command[i] === '$' || command[i] === '`') {
          const next = expansion(i);
          if (next !== -1) { i = next; continue; }
        }
        push(command[i]);
        i++;
      }
      if (i >= command.length) lost(from);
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
  return { tokens: out, nested, lostAt };
}

/** A heredoc body and the command it is fed to. */
export interface HeredocBody { body: string; feeder: string; /** A plain `<<EOF`: the shell writes out the `$…` in it first. */ filled?: boolean }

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
  // WHY first: most commands hold no `<<` at all, and then neither reader can cut anything (`<<<` holds text, no document).
  if (!/<(?:\\\r?\n)*<(?!<)/.test(text)) return { text, bodies: [] };
  return once(`heredocs ${text}`, () => {
    // WHY two readings: where a here-document, a quote or a `$( )` ends decides which lines are commands, and a wrong guess left lines
    // bash runs unjudged. `cutHeredocs` errs toward "these are commands"; `asBashCuts` reads it the way bash does. When they differ,
    // both are judged: the whole command as bash cuts it is one more script, so whatever either reading asks about is asked.
    const careful = cutHeredocs(text);
    const exact = asBashCuts(text, {
      feeder: feederOf,
      // After a plain `<<EOF` the shell runs the `$(…)` in the text, also when the text goes to `cat`.
      bodies: (body, feeder, quoted) => {
        const shell = SHELL_FEEDERS.has(feeder);
        const own: HeredocBody = { body, feeder, ...(!quoted && shell ? { filled: true } : {}) };
        return [own, ...(!quoted && !shell ? substitutionsIn(body).map((inner) => ({ body: inner, feeder: 'bash' })) : [])];
      },
    });
    const bodies = JSON.stringify(exact.bodies) === JSON.stringify(careful.bodies) ? careful.bodies : [...careful.bodies, ...exact.bodies];
    if (exact.text.replace(/\n+$/, '') === careful.text.replace(/\n+$/, '')) return bodies === careful.bodies ? careful : { text: careful.text, bodies };
    // WHY `< <` for the `<<` that start nothing: read again, this script must not be cut once more, or it would be judged without end.
    return { text: careful.text, bodies: [...bodies, { body: exact.script.replace(/(?<!<)<<(?!<)/g, '< <'), feeder: 'bash' }] };
  });
}

/** The command a here-document is fed to: the last simple command before `<<` on its line, or the one behind it (`<<EOF bash`). */
function feederOf(front: string, behind: string): string {
  const before = front.split(/[;&|(`\n]|\$\(/).pop() ?? '';
  const simple = (part: string): Word[] => { const all = tokenize(part, true).tokens; const end = all.findIndex((t) => t.op !== undefined); return all.slice(0, end === -1 ? undefined : end) as Word[]; };
  const typed = tokenize(before, true).tokens.filter((t): t is Word => !(t as Op).op);
  const words = commandIndex(typed) < typed.length ? typed : [...typed, ...simple(behind)];
  const names = readAs(words).map((form) => { const w = commandIndex(form); return w < form.length ? baseName(form[w].value) : ''; });
  const name = names.find((n) => SHELL_FEEDERS.has(n)) ?? names[0] ?? '';
  // `cat <<EOF | bash`: the shell is what runs the text.
  return name === 'cat' && pipedIntoShell(behind) ? 'bash' : name;
}


/** The commands of every `$(…)` and backtick in plain text. */
function substitutionsIn(text: string): string[] {
  const found: string[] = [];
  spend(text.length / 2);
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') { i++; continue; }
    const open = text[i] === '`' ? i : text[i] === '$' && text[i + 1] === '(' ? i + 1 : -1;
    if (open === -1) continue;
    const tick = text.indexOf('`', open + 1);
    const stop = text[i] !== '`' ? closeParen(text, open) : tick === -1 ? text.length : tick + 1;
    found.push(text.slice(open + 1, Math.max(open + 1, stop - 1)));
    i = stop - 1;
  }
  return found;
}

/**
 * Follows quotes, `$(…)`, `$((…))` and `[…]` over one more piece of a command. `open` holds what is still open and is changed. Says whether
 * the piece ends in a comment. WHY: a `<<` in quotes, in a sum (`$((1<<n))`) or in a comment starts no here-document.
 */
function followQuotes(text: string, open: string[]): boolean {
  spend(text.length);
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const top = open.at(-1);
    if (top === "'") { if (c === "'") open.pop(); continue; }
    if (c === '\\') { i++; continue; }
    if (top === "$'") { if (c === "'") open.pop(); continue; }
    if (c === top && (c === '"' || c === '`')) { open.pop(); continue; }
    if (c === '"' || c === '`') { open.push(c); continue; }
    if (c === "'" && top !== '"') { open.push(text[i - 1] === '$' ? "$'" : c); continue; }
    if (c === '(' && (top !== '"' || text[i - 1] === '$')) { if (text[i + 1] === '(') { open.push('sum', 'sum'); i++; } else open.push('('); continue; }
    if (c === ')' && (top === '(' || top === 'sum')) open.pop();
    if (c === '#' && top !== '"' && (i === 0 || /[\s;&|(]/.test(text[i - 1]))) return true;
  }
  return false;
}

function cutHeredocs(text: string): { text: string; bodies: HeredocBody[] } {
  spend(2 * text.length);
  const lines = text.split('\n');
  const lastAt = new Map(lines.map((line, i) => [line.trim(), i] as const));
  const out: string[] = [];
  const bodies: HeredocBody[] = [];
  let open: { delimiter: string; feeder: string; lines: string[]; quoted: boolean; unsure: boolean } | null = null;
  const close = (done: NonNullable<typeof open>) => {
    const body = done.lines.join('\n');
    bodies.push({ body, feeder: done.feeder, ...(!done.quoted && SHELL_FEEDERS.has(done.feeder) ? { filled: true } : {}) });
    if (SHELL_FEEDERS.has(done.feeder)) return;
    if (done.unsure) bodies.push({ body, feeder: 'bash' });
    // After a plain `<<EOF` the shell runs the `$(…)` in the text; after `<<'EOF'` it does not.
    else if (!done.quoted) for (const inner of substitutionsIn(body)) bodies.push({ body: inner, feeder: 'bash' });
  };
  const quotes: string[] = []; // still open where the next line starts
  let tangled = false; // a `case` in `$(…)`: its `a)` looks like the end
  let kept = 0;
  let inString = false;
  for (const [i, line] of lines.entries()) {
    if (open) {
      if (line.trim() === open.delimiter) { close(open); open = null; }
      else open.lines.push(line);
      continue;
    }
    out.push(line);
    const m = line.match(/(?<!<)<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/);
    if (!m || m.index === undefined) { followQuotes(line, quotes); tangled ||= hasCaseInside(line, quotes); continue; }
    const front = line.slice(0, m.index);
    const comment = followQuotes(front, quotes);
    const within = quotes.at(-1);
    tangled ||= hasCaseInside(line, quotes);
    if (!comment) followQuotes(line.slice(m.index), quotes);
    const behind = line.slice(m.index + m[0].length);
    const more = /^[^\s;&|<>()`]*/.exec(behind)![0]; // `<<E"O"F` ends at `EOF`
    const delimiter = (m[2] + more).replace(/['"\\]/g, '');
    // The feeder is the last simple command before `<<` on this line; with the redirect typed first (`<<EOF bash`) it stands behind.
    const before = front.split(/[;&|(`]|\$\(/).pop() ?? '';
    const simple = (part: string): Word[] => { const all = tokenize(part, true).tokens; const end = all.findIndex((t) => t.op !== undefined); return all.slice(0, end === -1 ? undefined : end) as Word[]; };
    const typed = tokenize(before, true).tokens.filter((t): t is Word => !(t as Op).op);
    const words = commandIndex(typed) < typed.length ? typed : [...typed, ...simple(behind.slice(more.length))];
    const names = readAs(words).map((form) => { const w = commandIndex(form); return w < form.length ? baseName(form[w].value) : ''; });
    const name = names.find((n) => SHELL_FEEDERS.has(n)) ?? names[0];
    // `cat <<EOF | bash`: the shell is what runs the text.
    const feeder = name === 'cat' && pipedIntoShell(behind) ? 'bash' : name;
    const sure = !comment && !tangled && within !== '"' && within !== "'" && within !== "$'" && within !== 'sum' && !/(?:^|[^\\])(?:\\\\)*\\$/.test(front.slice(-20)) && !inSum(front);
    if (sure && (lastAt.get(delimiter) ?? -1) > i) {
      open = { delimiter, quoted: m[1] !== '' || /['"\\]/.test(more), lines: [], unsure: line.includes('<<<'), feeder };
      continue;
    }
    // No here-document (`$((1<<n))`, `echo "a << b"`), or its end never comes: the lines below stay where they are and are read as the
    // commands they may be. WHY not as a script of their own: a `cd` above this line counts for them.
    const string = !inString && (quotes.at(-1) === '"' || quotes.at(-1) === "'"); // inside a text of several lines only this shows them
    if (kept++ > 20 || (SHELL_FEEDERS.has(feeder) && !string)) continue;
    const end = lines.findIndex((x, k) => k > i && x.trim() === delimiter);
    const body = lines.slice(i + 1, end === -1 ? undefined : end).join('\n');
    spend(lines.length + body.length);
    if (!SHELL_FEEDERS.has(feeder)) bodies.push({ body, feeder }); // an interpreter's code is looked through for file names
    if (string) { inString = true; bodies.push({ body, feeder: 'bash' }); }
  }
  return { text: out.join('\n'), bodies };
}
const hasCaseInside = (line: string, quotes: string[]): boolean => /\bcase\s/.test(line) && (quotes.length > 0 || line.includes('$(') || line.includes('`'));
/** Does this piece of a line end inside `[ … ]` or `let …`, where `<<` is a sum? */
function inSum(front: string): boolean {
  const text = front.replace(/'[^']*'|"[^"]*"/g, '');
  if (text.lastIndexOf('[') > text.lastIndexOf(']')) return true;
  return /^\s*(?:(?:then|do|else)\s+)?let\s/.test(front.slice(Math.max(front.lastIndexOf(';'), front.lastIndexOf('&'), front.lastIndexOf('|')) + 1));
}

/** The rest of a word from character `from` on, as a word of its own (`<.env` → `.env`). */
export function wordTail(word: Word, from: number): Word {
  const moved = <T extends { start: number; end: number }>(spans: T[]): T[] => spans.filter((s) => s.start >= from).map((s) => ({ ...s, start: s.start - from, end: s.end - from }));
  spend(word.value.length);
  return { ...word, slashes: word.slashes?.filter((i) => i >= from).map((i) => i - from), value: word.value.slice(from), glob: word.glob.slice(from), bare: word.bare?.slice(from), vars: moved(word.vars), subs: moved(word.subs), tilde: word.value[from] === '~' };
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

let judged: { command: string; posix: boolean; hard: boolean; unread: boolean } | null = null;
/**
 * Too long, or commands inside commands too deep, to be read. (How much WORK a command may take is work-limit.ts.)
 * The floors then say nothing, EXCEPT the saved-permissions one, which is asked last and stops with "can't be confirmed".
 */
export const tooHardToRead = (command: string, posix: boolean): boolean => judge(command, posix).hard;
/** Does a shell run text here that nobody can read beforehand: a download, a file, a variable? */
export const runsUnreadText = (command: string, posix: boolean): boolean => judge(command, posix).unread;

function judge(command: string, posix: boolean): { hard: boolean; unread: boolean } {
  if (judged?.command === command && judged.posix === posix) return judged;
  let unread = false;
  /** The `$…` that the shell in front writes out in this script before it runs; 'all' for a here-document. 'sum': numbers or a list, no commands. */
  type Filled = 'all' | Set<string> | 'sum' | undefined;
  const visit = (typed: Word[], depth: number, reading: Reading, filled?: Filled): boolean => readAs(typed).some((words) => visitForm(words, depth, reading, filled));
  const visitForm = (words: Word[], depth: number, reading: Reading, filled: Filled): boolean => {
    if (depth > MAX_NESTING) return true;
    const w = commandIndex(words);
    if (w >= words.length) return false;
    const lead = words[w];
    // `$(curl …)` as the command itself, also in `eval "x=1; $(curl …)"`
    // Not in a sum, where it is a number: `$(( $(cat a) / 2 ))`.
    if (filled !== 'sum' && lead.subs[0]?.start === 0 && handsOnText(subText(lead), true)) unread = true;
    // `$CMD` is all there is: in a script that was written out first, it can be any commands. `$PY main.py` is a program's name.
    if (filled && filled !== 'sum' && isOneExpansion(lead) && (filled === 'all' || filled.has(lead.value.trim())) && withoutRedirects(words.slice(w), ANY_REDIRECT).length === 1) unread = true;
    const name = baseName(lead.value);
    const args = words.slice(w + 1);
    const script = inlineShellScript(name, args);
    if (script !== null) {
      if (name !== 'eval' && args.some((a) => a.value === script && isOneExpansion(a))) unread = true; // `bash -c "$(curl …)"`
      // `eval "$(tool init)"` is judged by what stands in it, see `handsOnText`.
      const out = args.flatMap((a) => (name === 'eval' ? a.vars : a.value === script ? [...a.vars, ...a.subs] : []).map((x) => a.value.slice(x.start, x.end)));
      return measure(script, depth + 1, reading, out.length > 0 ? new Set(out) : undefined);
    }
    const code = inlineInterpreterScript(name, args);
    const at = code === null ? -1 : args.findIndex((a) => a.value === code);
    if (at !== -1 && args[at].subs.length > 0 && isOneExpansion(args[at]) && args.slice(0, at).every((x) => x.value.startsWith('-')) && handsOnText(subText(args[at]), false)) unread = true; // `python3 -c "$(curl …)"`
    if (name !== 'find') return false;
    for (let i = 0; i < args.length; i++) {
      if (!FIND_EXEC.has(args[i].value)) continue;
      const from = ++i;
      while (i < args.length && args[i].value !== ';' && args[i].value !== '+') i++;
      if (visit(args.slice(from, i), depth + 1, reading)) return true;
    }
    return false;
  };
  const measure = (source: string, depth: number, reading: Reading, filled?: Filled): boolean => {
    if (depth > MAX_NESTING) return true;
    const { text, bodies } = splitHeredocs(source);
    const { tokens, nested, unread: here } = tokenize(text, posix, reading);
    unread ||= here;
    let words: Word[] = [];
    let opened = text.includes('((') ? 0 : -1; // `((` starts a sum
    let list = false; // `X=( … )`
    for (const token of [...tokens, { op: 'end' } as Op]) {
      if ((token as Op).op === undefined) { words.push(token as Word); continue; }
      if (visit(words, depth, reading, list || opened > 1 ? 'sum' : filled)) return true;
      if ((token as Op).op === '(') list = words.at(-1)?.value.endsWith('=') === true;
      else if ((token as Op).op === ')') list = false;
      if (opened !== -1) opened = (token as Op).op === '(' ? (words.length ? 1 : opened + 1) : 0;
      words = [];
    }
    return nested.some((inner) => measure(inner, depth + 1, reading, inner[0] === '(' && parenEnd(inner, 0) === inner.length ? 'sum' : undefined)) || bodies.some((h) => SHELL_FEEDERS.has(h.feeder) && measure(h.body, depth + 1, reading, h.filled && h.feeder !== 'ssh' ? 'all' : undefined));
  };
  const hard = command.length > MAX_COMMAND || readingsOf(command).some((reading) => measure(command, 0, reading));
  judged = { command, posix, hard, unread };
  return judged;
}

/** The command in the first `$(…)` or backticks of a word. */
const subText = (word: Word): string => word.value.slice(word.subs[0].start, word.subs[0].end).replace(/^(?:\$\(|`)|[)`]$/g, '');
/** Programs whose output comes from elsewhere or was packed: a download, another computer, base64. */
const FETCHERS = new Set(['curl', 'wget', 'wget2', 'aria2c', 'http', 'https', 'xh', 'fetch', 'lynx', 'nc', 'ncat', 'netcat', 'socat', 'ssh', 'base64', 'base32', 'xxd', 'uudecode', 'openssl', 'gpg', 'gunzip', 'zcat', 'gzip', 'bzcat', 'xzcat', 'zstdcat']);
/** Programs that hand on a file's text. They count where they start the line; behind a tool (`tool init | sed …`) its output is what matters. */
const TEXT_READERS = new Set(['cat', 'bat', 'tac', 'rev', 'sed', 'head', 'tail', 'awk', 'gawk', 'grep', 'cut', 'tr', 'echo', 'printf', 'jq']);
/**
 * Is what this command writes a text from elsewhere, which nobody can read beforehand? Asked where that text is about to be run.
 * WHY not every program: `eval "$(direnv hook bash)"` and `source <(kubectl completion bash)` are how tools set themselves up.
 * `typedToo`: a here-document counts as well, because its lines are not read as commands.
 */
function handsOnText(command: string | Token[], typedToo: boolean): boolean {
  const tokens = typeof command === 'string' ? cutIntoWords(command, true, 'plain').tokens : command;
  let words: Word[] = [];
  let piped = false;
  for (const token of [...tokens, { op: 'end' } as Op]) {
    if (token.op === undefined) { words.push(token); continue; }
    const typed = words;
    words = [];
    const found = typed.length > 0 && readAs(typed).some((form) => {
      const bare = withoutRedirects(form, ANY_REDIRECT);
      const w = commandIndex(bare);
      if (w >= bare.length) return bare.length === 0 && namesItsInput(form); // `$(<file)`
      const name = baseName(bare[w].value);
      if (name === 'cat' && bare.length === w + 1 && namesItsInput(form) && !typedToo) return false;
      return FETCHERS.has(name) || (!piped && TEXT_READERS.has(name));
    });
    if (found) return true;
    piped = token.op === '|';
  }
  return false;
}

/** The command's own name, as the shell finds it: `/usr/bin/sudo` → `sudo`. */
export function baseName(value: string): string {
  // WHY the last answer is kept: every check asks it for the same word many times, and a long word costs its length each time.
  if (value === lastBase.value) return lastBase.name;
  const name = value.slice(Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\')) + 1).toLowerCase();
  lastBase = { value, name: name.endsWith('.exe') ? name.slice(0, -4) : name };
  return lastBase.name;
}
let lastBase = { value: '', name: '' };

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
  const name = baseName(word.value);
  // `bash-5.2`, `mksh` and `$SHELL` are read as `bash`, `$(which sh)` as the program it finds.
  if (/^(?:r?bash|[lm]?ksh|r?ksh|oksh|yash|ash|zsh|dash)(?:-?\d[\d.]*)?$/.test(name) && !SHELL_FEEDERS.has(name)) return 'bash';
  if (word.vars[0]?.start === 0 && /^\$(?:SHELL|BASH|0)$|^\$\{(?:SHELL|BASH|0)(?::?-[^}]*)?\}$/.test(word.value)) return 'bash';
  const asked = word.subs[0]?.start === 0 ? /^(?:\$\(|`)\s*(?:which|command -v|type -P)\s+([\w./-]+)\s*[)`]$/.exec(word.value) : null;
  return asked ? baseName(asked[1]) : name;
}

/** Programs that start another one, beside WRAPPERS. WHY a list of its own: WRAPPERS replaces what is read, and `strace -o .env x` must still be read
 *  as typed. These only add a reading. `sub`: the word that makes it start something (`uv run`). `values`: options with a separate value. `skip`: plain
 *  words in front of the program. `away`: it runs in a container, so it is only looked at for text that comes in. */
const LAUNCHERS: Record<string, { sub?: string[]; values?: RegExp; skip?: number; away?: true }> = {
  setsid: {}, unbuffer: {}, busybox: {}, toybox: {}, uvx: {}, rlwrap: {}, winpty: {}, unshare: {}, ltrace: {}, fakeroot: {},
  strace: { values: /^-[oepPsuEaIbSX]$/ }, caffeinate: { values: /^-[tw]$/ }, chroot: { skip: 1 }, taskset: { skip: 1 }, chrt: { skip: 1 }, flock: { values: /^-[wE]$/, skip: 1 }, arch: {},
  'systemd-run': { values: /^-[pEuGMHt]$|^--(?:unit|property|setenv|slice|working-directory)$/ },
  uv: { sub: ['run'], values: /^(?:-p|--(?:with|with-editable|with-requirements|python|extra|group|package|env-file|directory|project|index))$/ },
  ...Object.fromEntries(['poetry', 'pipenv', 'pdm', 'rye', 'hatch', 'pixi', 'conda', 'mamba', 'micromamba'].map((name) => [name, { sub: ['run'], values: /^(?:-[npCe]|--(?:name|prefix|cwd|environment|directory))$/ }])),
  bundle: { sub: ['exec'] }, npm: { sub: ['exec', 'x'] }, pnpm: { sub: ['exec', 'dlx'] }, yarn: { sub: ['exec', 'dlx'] }, npx: { values: /^(?:-p|--package)$/ }, bunx: {}, pnpx: {},
  mise: { sub: ['exec', 'x'] }, direnv: { sub: ['exec'], skip: 1 },
  ...Object.fromEntries(['docker', 'podman', 'kubectl', 'oc'].map((name) => [name, {
    sub: ['exec', 'run'], skip: 1, away: true as const,
    values: /^(?:-[evuwpcnlh]|--(?:env|env-file|volume|mount|user|workdir|name|network|publish|entrypoint|platform|container|namespace|context|index|label|memory|cpus|gpus))$/,
  }])),
};
/** The command a launcher starts, behind the same wrappers: `nice setsid bash` → `nice bash`. */
function launched(words: Word[], away: boolean): Word[] | null {
  const w = commandIndex(words);
  const name = w < words.length ? baseName(words[w].value) : '';
  const how = Object.hasOwn(LAUNCHERS, name) ? LAUNCHERS[name] : undefined;
  if (!how || (how.away ?? false) !== away) return null;
  let k = w + 1;
  const options = () => { while (k < words.length && words[k].value.startsWith('-') && words[k].value !== '--') k += how.values?.test(words[k].value) ? 2 : 1; };
  options();
  if (how.sub) {
    if (words[k]?.value === 'compose') { k++; options(); }
    if (!how.sub.includes(words[k]?.value)) return null;
    k++;
    options();
  }
  if (words[k - 1]?.value === '-m' || words[k - 1]?.value === '--module') return null; // `uv run -m pytest`
  k += how.skip ?? 0;
  const dashes = words.findIndex((x, i) => i >= k && x.value === '--');
  if (words[k]?.value === '--') k++;
  else if (dashes !== -1 && (name === 'kubectl' || name === 'oc' || name === 'mise')) k = dashes + 1;
  return k < words.length ? [...words.slice(0, w), ...words.slice(k)] : null;
}
/** `env -S "bash -s"`: the text is the command. */
function splitString(words: Word[]): Word[] | null {
  const at = words.findIndex((x) => /^(?:-[iv0]*S|--split-string)/.test(x.value));
  if (at < 1 || at > 12 || !words.slice(0, at).some((x) => baseName(x.value) === 'env')) return null;
  const glued = words[at].value.replace(/^(?:-[iv0]*S|--split-string=?)/, '');
  const text = glued || words[at + 1]?.value;
  return text ? [...cutIntoWords(text, true, 'plain').tokens.filter((t): t is Word => t.op === undefined), ...words.slice(at + (glued ? 1 : 2))] : null;
}

/** `>` and `<` with the file they name, at the start of a word. Without `input`: not `<<EOF` and `<<<`, which hold text and no file name. */
const REDIRECT = /^(?:\d+|&)?(?:>>?[|&]?|<>|<(?![<(]))/;
const ANY_REDIRECT = /^(?:\d+|&)?(?:>>?[|&]?|<>|<<<|<<-?|<&?)/;

/** `>/dev/null rm -rf x` runs rm, and so does `rm >/dev/null -rf x`: the words that are not redirects. */
function withoutRedirects(words: Word[], sign = REDIRECT): Word[] {
  spend(4 * words.length);
  const left: Word[] = [];
  for (let i = 0; i < words.length; i++) {
    const found = words[i].bare?.[0] ? sign.exec(words[i].value) : null;
    if (!found) left.push(words[i]);
    else if (found[0] === words[i].value) i++; // `> file` is two words
  }
  return left.length === words.length ? words : left;
}

const plainWord = (value: string): Word => ({ value, glob: Array.from({ length: value.length }, () => false), vars: [], subs: [], tilde: false });

/**
 * One command as typed, and as it runs when that is not plain to see: without its redirects, and with a program typed as a
 * wildcard written out. WHY the typed form stays: each check asks if ANY form makes it ask, so a second look can only add a question.
 */
export function readAs(words: Word[], wanted: Iterable<string> = []): Word[][] {
  const forms = [words];
  const bare = withoutRedirects(words);
  if (bare !== words) forms.push(bare);
  const first = words.indexOf(bare[0]);
  if (first > 0 && words.length - first !== bare.length) forms.push(words.slice(first)); // redirects in front and behind: `>a rm >b`
  if (bare[commandIndex(bare)]?.value === 'function') forms.push(bare.slice(commandIndex(bare) + 2)); // `function f { rm x`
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
  // What a launcher starts is read as well, and so is what that starts (`setsid uv run python`).
  for (const form of [...forms]) {
    let inner = form;
    for (let tries = 0; tries < 64; tries++) {
      const next = launched(inner, false) ?? splitString(inner);
      if (!next) break;
      inner = next;
      spend(inner.length);
    }
    if (inner === form) continue;
    forms.push(inner);
    const w = commandIndex(inner);
    const name = w < inner.length ? programName(inner[w], wanted) : '';
    if (name !== '' && name !== baseName(inner[w].value)) forms.push([...inner.slice(0, w), plainWord(name), ...inner.slice(w + 1)]);
  }
  return forms;
}

/** Programs that run commands from their input when no script is named. */
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'fish', 'csh', 'tcsh', 'pwsh', 'powershell', 'cmd', 'iex', 'invoke-expression']);
/** Interpreters that run code from their input, under the names they are installed with (`python3.12`). */
const CODE_READER = /^(python|pypy|ipython|node|nodejs|tsx|ts-node|ruby|irb|perl|php|deno|bun|lua|luajit|osascript|tclsh)[\d.]*$/;
/** Their options with a separate value: what follows is not the name of a script. */
const READER_VALUES: Record<string, RegExp> = {
  python: /^-[WX]$/, pypy: /^-[WX]$/, node: /^(?:-r|-C|--require|--import|--loader|--conditions)$/, nodejs: /^(?:-r|-C|--require|--import|--loader|--conditions)$/, ruby: /^-[IrCE]$/, perl: /^-I$/, php: /^-[dc]$/,
};
/** Their options with the code or module typed against them (`perl -ne'print'`, `python3 -mjson.tool`). */
const GLUED_CODE: Record<string, RegExp> = {
  python: /^-[bBdEhiIOqsSuvx]*[cm]./, pypy: /^-[bBdEhiIOqsSuvx]*[cm]./, node: /^(?:-(?:e|p|pe)(?!e$).|--(?:eval|print)=)/, nodejs: /^(?:-(?:e|p|pe)(?!e$).|--(?:eval|print)=)/,
  perl: /^-[nplaisw0-9]*[eE]./, ruby: /^-[nplaisw0-9]*e./, php: /^-r./, lua: /^-e./, osascript: /^-e./,
};
/** Options that only check the spelling and run nothing. WHY not perl's `-c`: it still runs the `BEGIN` parts. */
const CHECKS_ONLY: Record<string, RegExp> = { node: /^(?:-c|--check)$/, nodejs: /^(?:-c|--check)$/, ruby: /^-c$/, php: /^-l$/ };
const SHELL_VALUES = /^(?:[-+][a-zA-Z]*[oO]|--rcfile|--init-file)$/;
const SSH_VALUES = /^-[bcDEeFIiJLlmOopQRSWw]$/;
const STDIN_FILE = /^(?:\/dev\/stdin|\/dev\/fd\/\d+|\/proc\/self\/fd\/\d+)$/;
/** The shells first, and `ssh` last: `*h` may be any of them, and a shell here is the strongest reading. */
const READER_NAMES = [...SHELLS, 'python3', 'python', 'node', 'perl', 'ruby', 'ssh'];

/** `ssh host` and `ssh host bash`: the input runs on the other computer. */
function farInput(args: string[], depth: number): 'far shell' | 'other' | null {
  let k = 0;
  while (k < args.length && args[k].startsWith('-')) {
    if (/^-[a-zA-Z]*[NVGOQW]/.test(args[k])) return null; // a tunnel or a question, no shell
    k += SSH_VALUES.test(args[k]) ? 2 : 1;
  }
  if (k + 1 >= args.length) return args[k]?.startsWith('git@') ? null : 'far shell'; // `ssh -T git@github.com` only says hello
  const there = cutIntoWords(args.slice(k + 1).join(' '), true, 'plain').tokens;
  const run = there.some((t) => t.op !== undefined) ? null : runsInput(there as Word[], depth + 1);
  return run === 'shell' || run === 'far shell' ? 'far shell' : run && 'other';
}

/** `xargs -I{} sh -c '{}'`: is each line that comes in the command itself? `before`: the words in front of the shell. */
function runsEachLine(script: string, before: string[]): boolean {
  const at = before.findIndex((x) => /^-I/.test(x));
  const mark = at === -1 ? '{}' : before[at].slice(2) || before[at + 1];
  const start = script.replace(/^["'\s]+/, '');
  return start === '' || start.startsWith(mark) || /^\$[@*0-9]/.test(start);
}

/**
 * Does this command run whatever comes in, because it names no script of its own? 'shell': as commands. 'code': as code of another
 * language. 'other': as arguments, or not here. 'far shell': as commands on another computer. null: it names what it runs. Its redirects are not looked at.
 */
function runsInput(typed: Word[], depth = 0): 'shell' | 'far shell' | 'code' | 'other' | null {
  if (depth > MAX_NESTING) return 'shell';
  const words = withoutRedirects(typed, ANY_REDIRECT);
  const w = commandIndex(words);
  const before = words.slice(0, w).map((x) => x.value);
  const names = before.map(baseName);
  if (names.includes('command') && before.some((x) => /^-[pvV]*[vV]$/.test(x))) return null; // only asks where a program is
  if (w >= words.length) {
    const wrapper = names.find((n) => WRAPPER_NAMES.has(n));
    if (wrapper === undefined || wrapper === 'exec' || wrapper === 'command' || wrapper === 'builtin') return null; // `exec 2>&1` runs nothing
    // Alone, `env`, `time` and `nice` only print, and so does `sudo -v`. (`env -S "bash"` is read in `readAs`.)
    if (wrapper === 'env' || wrapper === 'time' || wrapper === 'nice' || ((wrapper === 'sudo' || wrapper === 'doas') && before.some((x) => /^-[vlkKV]$/.test(x)))) return null;
    return wrapper === 'parallel' || ((wrapper === 'sudo' || wrapper === 'doas') && before.some((x) => /^-[a-zA-Z]*[si]$|^--(?:shell|login)$/.test(x))) ? 'shell' : 'other';
  }
  const name = baseName(words[w].value);
  const args = words.slice(w + 1).map((x) => x.value);
  spend(4 * words.length);
  const inside = launched(words, true);
  if (inside) { const run = runsInput(inside, depth + 1); return run?.endsWith('shell') ? 'far shell' : run && 'other'; } // in a container
  if (name === 'script' && !args.some((a) => /^(?:-[a-zA-Z]*c|--command)/.test(a)) && args.filter((a) => !a.startsWith('-')).length < 2) return 'shell'; // `script -q /dev/null` starts one
  if (name === 'source' || name === '.') return args[0] !== undefined && STDIN_FILE.test(args[0]) ? 'shell' : null;
  if (name === 'ssh') {
    if (!/^(?:\/.*)?$/.test(words[w].value.slice(0, -4))) return null; // `./ssh` is the person's own script
    return farInput(args, depth);
  }
  const isShell = SHELLS.has(name);
  const reader = isShell ? undefined : CODE_READER.exec(name)?.[1];
  const runner = names.some((n) => INPUT_RUNNERS.has(n));
  const takesValue = isShell ? SHELL_VALUES : READER_VALUES[reader ?? ''];
  let k = (reader === 'deno' || reader === 'bun') && args[0] === 'run' && args.length > 1 ? 1 : 0;
  for (; k < args.length && args[k] !== '-' && args[k] !== '--' && (args[k].startsWith('-') || (isShell && args[k].startsWith('+'))); k++) if (takesValue?.test(args[k])) k++;
  // Its own options. WHY not everything after it: in `bash -s -- --help` the `--help` is for the script that comes in.
  const options = args.slice(0, k);
  if (options.includes('--version') || options.includes('--help')) return null;
  const commands = isShell ? options.findIndex((a) => /^-[a-z]*c[a-z]*$/.test(a)) : -1;
  const inner = runner || (isShell && commands === -1) ? null : inlineShellScript(name, words.slice(w + 1));
  if (inner !== null) {
    // `bash -c bash` hands its input on to the first command of its script.
    // WHY cutIntoWords: `tokenize` asks this function about every command, so each `eval` in `eval eval eval x` would double the work.
    const { tokens } = cutIntoWords(inner, true, 'plain');
    const end = tokens.findIndex((t) => t.op !== undefined);
    return inner.length < MAX_COMMAND && tokens.length > 0 ? runsInput(tokens.slice(0, end === -1 ? undefined : end) as Word[], depth + 1) : null;
  }
  if (!isShell && reader === undefined) return null;
  if (isShell) {
    if (options.some((a) => /^-[a-z]*n[a-z]*$/.test(a)) && !options.some((a) => a.startsWith('+'))) return null; // `bash -n` only checks the spelling
    if (runner && commands !== -1) return runsEachLine(args[commands + 1] ?? '', before) ? 'shell' : null;
    if (commands === -1 && options.some((a) => /^-[a-z]*s[a-z]*$/.test(a))) return 'shell';
  } else if ((reader !== 'python' && reader !== 'pypy' && options.includes('-v')) || options.some((a) => /^-(?:V+|h)$/.test(a)) || (reader === 'php' && options.some((a) => a === '-m' || a === '-i')) || options.includes('--test') || options.some((a) => GLUED_CODE[reader!]?.test(a) || CHECKS_ONLY[reader!]?.test(a))) return null;
  if (reader === 'php' && args[k] === '--') return runner ? 'other' : 'code'; // `php -- --quiet`: a script never stands there
  if (args[k] === '--' || (isShell && args[k] === '-')) k++; // to a shell a lone `-` only ends its options; to `python3 -` the code comes in
  if (args[k] !== undefined && args[k] !== '-' && !STDIN_FILE.test(args[k])) return null;
  return runner ? 'other' : isShell ? 'shell' : 'code'; // `xargs bash` gets names of files
}

/** Is the input of this command written in the command itself (`<<EOF`, `<<<`) or a named file? */
const namesItsInput = (words: Word[]): boolean => words.some((x) => x.bare?.[0] && /^0?<(?!\()/.test(x.value));

/**
 * One command that runs whatever it is given. WHY it is never remembered: "Always allow" for the `bash` in `echo "ls" | bash` would let any
 * text through after it.
 */
export const runsWhatComesIn = (command: string): boolean => withinLimit(() => {
  if (incoming?.command === command) return incoming.runs;
  const runs = readingsOf(command).some((reading) => {
    const commands: Word[][] = [[]];
    for (const token of tokenize(splitHeredocs(command).text, true, reading).tokens) { if (token.op === undefined) commands.at(-1)!.push(token); else commands.push([]); }
    const typed = commands.filter((words) => words.length > 0);
    return typed.length > 0 && typed.every((words) => readAs(words, READER_NAMES).some((form) => !namesItsInput(words) && runsInput(form) !== null));
  });
  incoming = { command, runs };
  return runs;
}, () => true);
let incoming: { command: string; runs: boolean } | null = null;
forgetAfterwards(() => { judged = null; incoming = null; });

const isKnown = (word: Word, span: { start: number; end: number }): boolean => /^\$\{?(?:HOME|PWD)\}?$/.test(word.value.slice(span.start, span.end));
const isPlainText = (word: Word): boolean => word.subs.length === 0 && !word.glob.includes(true) && word.vars.every((v) => isKnown(word, v));
/** The whole word is one `$(…)` or one variable. */
const isOneExpansion = (word: Word): boolean => [...word.subs, ...word.vars.filter((v) => !isKnown(word, v))].some((x) => word.value.slice(0, x.start).trim() === '' && word.value.slice(x.end).trim() === '');

/** The word as the shell hands it on, with the backslashes it keeps. */
function handedOn(word: Word): string {
  let at = 0;
  const parts = (word.slashes ?? []).map((i) => { const part = word.value.slice(at, i); at = i; return part; });
  return [...parts, word.value.slice(at)].join('\\');
}

const LINE_BREAKS: Record<string, string> = { n: '\n', r: '\n', t: '\t', '\\': '\\', '"': '"', "'": "'" };
/** `\n` and its like written out; null for the ones that spell other characters. */
function escapesOut(text: string): string | null {
  spend(text.length);
  let odd = false;
  const out = text.replace(/\\([\s\S]?)/g, (all, c: string) => { if (/[xuU0-9ce]/.test(c)) odd = true; return LINE_BREAKS[c] ?? all; });
  return odd ? null : out;
}

/** What `printf` writes, or null when it is more than texts put together. */
function printed(format: string, values: string[]): string | null {
  const piece = escapesOut(format);
  let odd = false;
  const spelled = (value: string): string => { const text = escapesOut(value); odd ||= text === null; return text ?? ''; }; // `%b` writes `\n` out
  if (piece === null || /%(?![%sbq])/.test(piece)) return null;
  const room = 4 * (format.length + values.join(' ').length) + 100;
  let out = '';
  let at = 0;
  do {
    const from = at;
    out += piece.replace(/%([%sbq])/g, (_, c: string) => (c === '%' ? '%' : c === 'b' ? spelled(values[at++] ?? '') : values[at++] ?? ''));
    if (odd) return null;
    spend(piece.length);
    if (out.length > room) return null; // a long format repeated for many words
    if (at === from) break;
  } while (at < values.length);
  return out;
}

/** The text in `<<< text`, or undefined. */
function hereString(words: Word[]): Word | undefined {
  const at = words.findIndex((x) => x.bare?.[0] && /^0?<<</.test(x.value));
  if (at === -1) return undefined;
  const from = words[at].value.indexOf('<<<') + 3;
  return words[at].value.length > from ? wordTail(words[at], from) : words[at + 1];
}

/** What this command writes, read as commands: every way to read it. null when that cannot be known. `heredoc`: the text stands below. `typed`: it stands in the command, only spelled in a way that is not worked out. */
function writes(typed: Word[]): { texts: string[] | null; heredoc?: boolean; typed?: boolean } {
  const words = withoutRedirects(typed, ANY_REDIRECT);
  const w = commandIndex(words);
  const name = w < words.length ? baseName(words[w].value) : '';
  let args = words.slice(w + 1);
  if (name === 'cat' && args.length === 0) {
    const text = hereString(typed);
    if (text) return { texts: isPlainText(text) ? [handedOn(text)] : null };
    return typed.some((x) => x.bare?.[0] && /^0?<<(?!<)/.test(x.value)) ? { texts: [], heredoc: true } : { texts: null };
  }
  if ((name !== 'echo' && name !== 'printf') || !args.every(isPlainText)) return { texts: null };
  if (name === 'printf') {
    if (args[0]?.value === '--') args = args.slice(1);
    const text = args.length ? printed(handedOn(args[0]), args.slice(1).map(handedOn)) : '';
    return text === null ? { texts: null, typed: true } : { texts: [text] };
  }
  let from = 0;
  while (from < args.length && /^-[neE]+$/.test(args[from].value)) from++;
  const text = args.slice(from).map(handedOn).join(' ');
  if (!text.includes('\\')) return { texts: [text] };
  const spelled = escapesOut(text);
  // bash writes `\x72` as typed unless told otherwise (`-e`).
  if (spelled === null) return args.slice(0, from).some((a) => a.value.includes('e')) ? { texts: null, typed: true } : { texts: [text] };
  return { texts: [text, spelled] };
}

/** Does what stands right of a heredoc's `<<EOF` hand its text to a shell (`| bash`)? */
function pipedIntoShell(rest: string): boolean {
  if (!rest.includes('|')) return false;
  const { tokens } = cutIntoWords(rest, true, 'plain');
  const pipe = tokens.findIndex((t) => t.op !== undefined);
  if (tokens[pipe]?.op !== '|') return false;
  const after = tokens.slice(pipe + 1);
  const start = after.findIndex((t) => t.op === undefined);
  if (start === -1) return false;
  const end = after.findIndex((t, i) => i > start && t.op !== undefined);
  return readAs(after.slice(start, end === -1 ? undefined : end) as Word[]).some((form) => runsInput(form)?.endsWith('shell'));
}

/**
 * The texts that shells in this line run from their input (`echo "rm x" | bash`, `bash <<< "rm x"`), to be read like any other command.
 * `unread`: one of them runs text that cannot be known. An interpreter without a script (`curl … | python3`)
 * counts too, but text typed in the command is left to it: that is no shell command. `python3 -m json.tool` and `node script.js` read data.
 */
function shellInput(tokens: Token[]): { texts: string[]; unread: boolean } {
  const texts: string[] = [];
  let unread = false;
  let words: Word[] = [];
  let fed: ReturnType<typeof writes> | null = null;
  let held = false; // inside `| ( … )` or `| while …; do … done` every command gets the input
  for (const [i, token] of [...tokens, { op: 'end' } as Op].entries()) {
    if (token.op === undefined) { words.push(token); continue; }
    const op = token.op;
    const typed = words;
    words = [];
    if (typed.length === 0) {
      if (op === '(' && fed) held = true;
      else if (op === ')') { held = false; fed = null; }
      else if (op === '|') fed = { texts: null }; // what a group `( … )` wrote
      else if (op === '\n' && fed?.heredoc) fed = { texts: null }; // the shell stands below the text
      continue;
    }
    if (fed && KEYWORD_GROUPS.has(typed[0].value)) held = true;
    // `source <(curl …)`
    if (op === '(' && typed.at(-1)!.bare?.[0] && /^0?<$/.test(typed.at(-1)!.value) && typed.some((x) => x.value === 'source' || x.value === '.')) {
      let end = i;
      while (end < tokens.length && tokens[end].op !== ')') end++;
      spend(40 * (end - i));
      if (handsOnText(tokens.slice(i + 1, end), true)) unread = true;
    }
    // `curl … | $X`: the variable may well name a shell. With words behind it (`| $JQ .a`) it is a program of its own.
    if (fed?.texts === null && !held && typed[0].vars.length > 0 && isOneExpansion(typed[0]) && typed.slice(1).every((x) => x.value === '-' || x.value === '-s')) unread = true;
    const runs = readAs(typed, READER_NAMES).map((form) => runsInput(form));
    const shell = runs.includes('shell') || runs.includes('far shell');
    const near = runs.includes('shell') || runs.includes('code');
    if (near || shell) {
      // WHY only for a shell on this computer: the files these checks protect are here. What can be read is read either way.
      const cannotKnow = () => { if (near) unread = true; };
      const take = (input: ReturnType<typeof writes>) => {
        if (!shell) { if (input.texts === null && !input.typed) cannotKnow(); } // code of another language, not commands to read
        else if (input.texts === null || input.heredoc) cannotKnow();
        else texts.push(...input.texts);
      };
      const last = typed.at(-1)!;
      const own = [...typed].reverse().find((x) => x.bare?.[0] && /^0?<(?!\()/.test(x.value));
      const text = hereString(typed);
      if (op === '(' && last.bare?.[0] && /^0?<$/.test(last.value)) cannotKnow(); // `bash <(curl …)`
      else if (own === undefined) { if (fed) take(fed.heredoc && !held ? { texts: [] } : fed); }
      else if (text) take({ texts: isPlainText(text) ? [handedOn(text)] : null });
      else if (!/^0?<</.test(own.value) && (own.value.replace(/^0?</, '') || typed[typed.indexOf(own) + 1]?.value) !== '/dev/null') cannotKnow(); // `bash < x.sh`
    }
    if (op === '|') { if (!held) fed = writes(typed); }
    else if (op === '(') { if (typed.at(-1)!.bare?.[0] && />$/.test(typed.at(-1)!.value)) { fed = { texts: null }; held = true; } } // `tee >(bash)`
    else if (op === ')' || !held || GROUP_ENDS.has(typed[0].value)) { fed = null; held = false; }
  }
  return { texts, unread };
}
const KEYWORD_GROUPS = new Set(['{', 'while', 'until', 'for', 'if']);
const GROUP_ENDS = new Set(['}', 'done', 'fi']);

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
    if (name === 'git' && args[0]?.value === 'reset' && args.some((a) => a.value === '--hard')) found.add('git reset --hard'); // also `git reset HEAD~1 --hard`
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

/** What `cmd /c …` and `powershell -Command …` run, or null. WHY (2026-12-21): `cmd /c rmdir /s /q C:\Users\me` removed the home folder with no
 *  question, because nothing looked behind the first word. WHY apart from inlineShellScript: that one also names the command on cards and in
 *  saved answers; this is only for the Windows checks, each of which reads it on top of the command as typed. */
export function windowsScript(name: string, args: Word[]): string | null {
  if (name === 'cmd') {
    const flags = /^(?:\/{1,2}[a-z](?::[a-z]+)?)*?\/{1,2}[ck]/i; // `/c`, `/q/c`, `/c"rd x"`; `//c` is how it is typed in Git Bash
    const at = args.findIndex((a) => flags.test(a.value));
    if (at === -1) return null;
    const tail = args[at].value.slice(flags.exec(args[at].value)![0].length);
    const script = oneLine(args.slice(at + 1));
    return tail || script ? plainCmd([tail, script].filter(Boolean).join(' ')) : null;
  }
  if (name !== 'powershell' && name !== 'pwsh') return null;
  for (let k = 0; k < args.length; k++) {
    const { value } = args[k];
    if (/^[-/]c(?:o(?:m(?:m(?:a(?:nd?)?)?)?)?)?$/i.test(value)) return oneLine(args.slice(k + 1)) || null;
    const joined = /^-c(?:o(?:m(?:m(?:a(?:nd?)?)?)?)?)?:/i.exec(value); // `-Command:"rd x"`
    if (joined) return [value.slice(joined[0].length), oneLine(args.slice(k + 1))].filter(Boolean).join(' ') || null;
    if (/^[-/](?:f(?:i(?:le?)?)?|ec?|en[a-z]*)$/i.test(value)) return null; // a script file, or code nobody can read here
    if (/^[-/](?:ep|ex[a-z]*|v|ve[a-z]*|w[a-z]*|o[a-z]*|i[nf][a-z]*|config[a-z]*|pscons[a-z]*|settings[a-z]*|custom[a-z]*)$/i.test(value)) { k++; continue; } // takes a value
    if (/^[-/][a-z]+$/i.test(value)) continue;
    return /^\S+\.ps1$/i.test(value) ? null : oneLine(args.slice(k)); // `powershell -NoProfile Remove-Item …` needs no -Command
  }
  return null;
}
/** Several words put back into one line: one with a space in it needs its quotes again. */
const oneLine = (words: Word[]): string =>
  words.length === 1 ? words[0].value : words.map((a) => (/\s/.test(a.value) && !a.value.includes('"') ? `"${a.value}"` : a.value)).join(' ');
/** cmd's own ways of writing a command, as the checks read one: no `@`, `call`, `start` or `if exist x` in front, `rd/s` and `cd..` with their space. */
const plainCmd = (script: string): string => script
  .replace(/%(?:SystemRoot|windir)%/gi, 'C:\\Windows').replace(/%SystemDrive%/gi, 'C:')
  .replace(/(^|[&|(])\s*@/g, '$1 ')
  .replace(/\bif (?:not )?(?:exist|defined) (?:"[^"]{0,1000}"|\S+) /gi, ' ')
  .replace(/(^|[&|(])\s*(?:call|start(?: "[^"]{0,200}")?(?: \/[a-z]+)*) /gi, '$1 ')
  .replace(/(^|[\s&|(])(rd|rmdir|del|erase|cd|chdir)(?=[\\/])/gi, '$1$2 ').replace(/(^|[\s&|(])(cd|chdir)(?=\.)/gi, '$1$2 ');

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
  return value.match(/^(\$HOME|\$\{HOME(?::?[-?=+][^}]*)?\}|\$env:USERPROFILE|\$env:HOME|%USERPROFILE%|%HOMEDRIVE%%HOMEPATH%)(?=$|[\\/])/i);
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
const SHELL_KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '{', '!', 'time', 'coproc']);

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
