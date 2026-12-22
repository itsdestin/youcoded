// Could this command touch agy's settings folders (permissions, hooks, servers)? If so it always gets a card and never "Always
// allow": it could switch off the asking. Anything not knowable for certain counts as yes.
// NOT a sandbox: `cp -r evil/. ~`, names built by a program, or a wildcard through a link are not seen.
import os from 'node:os';
import path from 'node:path';
import { realpathNearestSync } from '../harness/tools/guards';
import { baseName, expandHome, inlineShellScript, tokenize, type Word } from '../../shared/shell-words';

const FOLDERS = ['.gemini', '.agent', '.agents', '.antigravity'];
// Windows drops a trailing dot from a folder name, so `.gemini./` counts; `.agents.md` does not.
const NAMED = /(?:^|[^\w.-])\.(?:gemini|agents?|antigravity)(?![\w-]|\.\w)/i;

/** Normalised: macOS and Windows treat look-alike and invisible letters as the same name. */
export const namesAgySettings = (text: string): boolean => NAMED.test(text) || NAMED.test(text.normalize('NFKC').replace(/\p{Cf}/gu, ''));

/** Quoted and escaped parts become `x`; null when the quoting cannot be read for certain. */
function outsideQuotes(command: string, windows: boolean): string | null {
  let out = '';
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (c === '\\' && !windows) {
      if (command[i + 1] === '\n' || i + 1 === command.length) return null; // joins two lines into one word
      out += 'x'; i++;
    } else if (c === "'" || c === '"') {
      if (out.endsWith('$')) return null; // $'…' and $"…" have spellings of their own (\x2e is a dot)
      let end = i + 1;
      while (end < command.length && command[end] !== c) {
        if (c === '"' && command[end] === '\\') { if (windows || command[end + 1] === '\n') return null; end++; }
        end++;
      }
      if (end >= command.length) return null;
      out += 'x'; i = end;
    } else if (c === '#' && (out === '' || /[\s;()&|]/.test(out[out.length - 1]))) {
      const stop = command.indexOf('\n', i);
      const comment = command.slice(i, stop === -1 ? undefined : stop);
      if (/['"]/.test(comment)) return null; // a lone quote in a comment would shift how everything after it is read
      i += comment.length - 1;
    } else out += c;
  }
  return out;
}

/** Counted because this blocks the main process. `used`: names whose value the reading relied on. */
export interface Work { steps: number; lookups: number; /** Names whose value the reading relied on, in the command or in a script inside it. */ used: Set<string> }
export const newWork = (): Work => ({ steps: 0, lookups: 0, used: new Set() });
/** A longer command always gets a card. The limits below bound the work. */
export const MAX_READ = 2000;
/** Disk lookups per command. */
export const MAX_LOOKUPS = 150;
/** `eval eval eval …` rereads from every word. */
export const MAX_STEPS = 40 * MAX_READ;

/** Can the wildcard text from `start` spell a folder name? Not a regex: many stars take exponential time. */
function canSpell(value: string, start: number, glob: boolean[], strict: boolean, work: Work): boolean {
  return FOLDERS.some((folder) => {
    let matched = new Set([0]);
    for (let i = start; i < value.length && matched.size > 0; i++) {
      const c = value[i];
      if (c === '/' || (strict && c === '\\')) break;
      if (glob[i] && c === '*' && glob[i - 1] && value[i - 1] === '*' && i > start) { work.steps++; continue; } // a run of stars is one star
      work.steps += matched.size;
      if (glob[i] && c === '[') return true; // WHY: sets have too many spellings to read here, so one counts as "anything"
      if (glob[i] && c === '*') { const from = Math.min(...matched); matched = new Set(Array.from({ length: folder.length - from + 1 }, (_, k) => from + k)); continue; }
      const any = glob[i] && c === '?';
      matched = new Set([...matched].filter((at) => at < folder.length && (any || folder[at] === c.toLowerCase())).map((at) => at + 1));
    }
    return matched.has(folder.length);
  });
}

function wildcardCouldName(word: Word, strict: boolean, work: Work): boolean {
  const { value, glob } = word;
  let start = 0; // where the name being read began
  let tried = false;
  for (let i = 0; i < value.length; i++) {
    work.steps++;
    if (glob[i]) {
      // bash matches a dot name only when the dot is typed (PowerShell differs). A run of stars is tried once.
      const repeated = value[i] === '*' && i > 0 && glob[i - 1] && value[i - 1] === '*';
      if (!tried && !(repeated && start === i) && (strict || value[start] === '.') && canSpell(value, start, glob, strict, work)) return true;
      tried = true;
    }
    if (!/[\w.-]/.test(value[i])) { start = i + 1; tried = false; }
  }
  return false;
}

const HOME_ONLY = { posix: /^(?:\$HOME|\$\{HOME\})(?=$|\/)/, strict: /^(?:\$HOME|\$\{HOME\}|\$env:USERPROFILE|\$env:HOME)(?=$|[\\/])/ };
/** Only these spellings, before `/`, `:` or the end: `$(pwd)ini` would make a new name. */
const HERE = /(?:\$PWD|\$\(pwd\))(?=$|[/:])/g;

/** Every variable and substitution has a known value. */
function allKnown(word: Word, cwd: string, strict: boolean, used: Set<string>): boolean {
  const { value } = word;
  return [...word.vars, ...word.subs].every(({ start, end }) => {
    const text = value.slice(start, end);
    if (text === '$?') return true;
    if (start === 0 && (strict ? HOME_ONLY.strict : HOME_ONLY.posix).test(value)) { used.add('HOME'); return true; }
    if ((text !== '$PWD' && text !== '$(pwd)') || !/^(?:$|[/:])/.test(value.slice(end, end + 1)) || /[*?[]/.test(cwd)) return false;
    used.add(text === '$PWD' ? 'PWD' : 'pwd');
    return true;
  });
}

/** HOME/PWD possibly reassigned (`printf -v PWD …`). */
function mayRedefine(words: Word[], used: Set<string>): boolean {
  return words.some((word) => {
    const rest = word.value.replace(/\$\(pwd\)|\$(?:env:)?\w+|\$\{HOME\}/g, ' ');
    return [...used].some((name) => new RegExp(`\\b${name}\\b`).test(rest));
  });
}

export function mayTouchAgySettings(command: string, cwd: string, strict: boolean, work: Work = newWork(), depth = 0): boolean {
  // Long blank runs are slow to check, so they always ask.
  if (command.length > MAX_READ || /\s{50}/.test(command)) return true;
  work.steps += command.length;
  if (work.steps > MAX_STEPS) return true;
  const home = os.homedir();
  const leadsThere = (p: string) => { const at = realpathNearestSync(p); return at !== null && namesAgySettings(at); };
  if (namesAgySettings(command) || namesAgySettings(cwd) || (depth === 0 && leadsThere(cwd))) return true; // from inside one, a plain file name is enough
  const windows = os.platform() === 'win32';
  const read = outsideQuotes(command, windows);
  if (read === null || depth > 3) return true;
  const plain = read.replaceAll('$(pwd)', 'x');
  if (plain.includes('<<')) return true; // text fed to a command: its quotes are not quotes
  // {a,b} writes several words
  if (plain.split(/\s+/).some((run) => { const open = run.indexOf('{'); return open !== -1 && /,|\.\./.test(run.slice(open)); })) return true;
  if (/[?*+@!]\(/.test(plain) || /dotglob|extglob|GLOBIGNORE/.test(command)) return true; // wider wildcards than the ones read below
  if (strict && (/[(^]/.test(plain) || /%\w+%|~\d/.test(command))) return true; // code in brackets, and Windows' short names

  // On Windows quoted wildcards count too.
  const { tokens } = tokenize(command, !windows, windows ? 'powershell' : 'plain');
  const words = tokens.filter((t): t is Word => t.op === undefined);
  const folders = [cwd]; // where a path in the command may start from
  for (const [i, word] of words.entries()) {
    if (!allKnown(word, cwd, strict, work.used) || namesAgySettings(word.value) || wildcardCouldName(word, strict, work) || work.steps > MAX_STEPS) return true;
    const script = inlineShellScript(baseName(word.value), words.slice(i + 1));
    if (script !== null && mayTouchAgySettings(script, cwd, strict, work, depth + 1)) return true;
    if (i > 0 && /^(?:cd|pushd|-C|--chdir)$/.test(words[i - 1].value)) folders.push(path.resolve(folders.at(-1)!, expandHome(word.value.replace(HERE, '.'), word.tilde, home)));
    if (folders.length > 8) return true;
  }
  if (mayRedefine(words, work.used) || (strict && /\$(?:PWD|HOME)\s*=/i.test(command))) return true;

  const places = new Set<string>();
  for (const word of words) {
    const value = word.value.replace(HERE, '.'); // read from each folder the command may be in
    const unflagged = value.replace(/^-[A-Za-z]/, ''); // `-t.agents`: the value is glued to the option
    if (unflagged !== value && namesAgySettings(unflagged)) return true;
    for (const part of new Set([value, unflagged, ...value.split(/[<>=:,&]/)])) {
      if (part === '') continue;
      for (const from of folders) places.add(path.resolve(from, expandHome(part, word.tilde || part.startsWith('~'), home)));
      if (work.lookups + places.size > MAX_LOOKUPS) return true;
    }
  }
  work.lookups += places.size;
  return [...places].some(leadsThere);
}
