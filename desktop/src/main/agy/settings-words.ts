// Could this command touch Antigravity's own settings folders (its permissions, hooks and connected servers)? Asked before an
// "Always allow" is offered or used: such a command could switch off the asking itself, so it always gets a card.
// The words are read by the shared tokenizer, so quotes and backslashes cannot hide a name. Where the words cannot be known for certain
// (a variable, a substitution, a brace list, an unfinished quote) the answer is yes.
// WHAT it is not: a sandbox. A command that names nothing (`cp -r evil/. ~`), a program that builds a name itself (`python -c`, `find`,
// `printf … | xargs`), or a wildcard that happens to pass through a link is not seen here.
import os from 'node:os';
import path from 'node:path';
import { realpathNearestSync } from '../harness/tools/guards';
import { baseName, expandHome, inlineShellScript, tokenize, type Word } from '../harness/tools/shell-words';

const FOLDERS = ['.gemini', '.agent', '.agents', '.antigravity'];
// WHY `.agents.md` is not one of them but `.gemini./` is: Windows drops a trailing dot from a folder's name.
const NAMED = /(?:^|[^\w.-])\.(?:gemini|agents?|antigravity)(?![\w-]|\.\w)/i;

/** A path or text that spells one of the folders. WHY normalised: macOS and Windows treat look-alike and invisible letters as the same name. */
export const namesAgySettings = (text: string): boolean => NAMED.test(text) || NAMED.test(text.normalize('NFKC').replace(/\p{Cf}/gu, ''));

/** The command with every quoted or escaped part replaced by `x`, or null when its quoting cannot be read with certainty. */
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
    } else if (c === '#' && (out === '' || /[\s;()&|]$/.test(out))) {
      const stop = command.indexOf('\n', i);
      const comment = command.slice(i, stop === -1 ? undefined : stop);
      if (/['"]/.test(comment)) return null; // a lone quote in a comment would shift how everything after it is read
      i += comment.length - 1;
    } else out += c;
  }
  return out;
}

/** Could an unquoted wildcard in this word spell one of the folders? */
function wildcardCouldName(word: Word, strict: boolean): boolean {
  return word.glob.some((isGlob, at) => {
    if (!isGlob) return false;
    let start = at;
    while (start > 0 && /[\w.-]/.test(word.value[start - 1])) start--;
    // WHY: bash only lets a wildcard match a dot name when the dot itself is typed. PowerShell does not need it.
    if (!strict && word.value[start] !== '.') return false;
    const segment = word.value.slice(start).split(strict ? /[\\/]/ : '/')[0];
    const open = segment.indexOf('['); // WHY everything after a `[` counts as "anything": sets have too many spellings to read here
    const pattern = (open === -1 ? segment : segment.slice(0, open)).replace(/[\\^$.|+(){}\]]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
    const spells = new RegExp(`^${pattern}${open === -1 ? '' : '.*'}$`, 'i');
    return FOLDERS.some((folder) => spells.test(folder));
  });
}

const HOME_ONLY = { posix: /^(?:\$HOME|\$\{HOME\})(?=$|\/)/, strict: /^(?:\$HOME|\$\{HOME\}|\$env:USERPROFILE|\$env:HOME)(?=$|[\\/])/ };
/** More than this is not read: every word is also looked up on disk. */
const MAX_WORDS = 500;

export function mayTouchAgySettings(command: string, cwd: string, strict: boolean, depth = 0): boolean {
  const home = os.homedir();
  const real = (p: string) => realpathNearestSync(p);
  const leadsThere = (p: string) => { const at = real(p); return at !== null && namesAgySettings(at); };
  if (namesAgySettings(command) || namesAgySettings(cwd) || leadsThere(cwd)) return true; // from inside one, a plain file name is enough
  const windows = os.platform() === 'win32';
  const plain = outsideQuotes(command, windows);
  if (plain === null || depth > 3) return true;
  if (/<</.test(plain)) return true; // text fed to a command: its quotes are not quotes
  if (/\{\S*(?:,|\.\.)/.test(plain)) return true; // {a,b} writes several words
  if (/[?*+@!]\(/.test(plain) || /dotglob|extglob|GLOBIGNORE/.test(command)) return true; // wider wildcards than the ones read below
  if (strict && (/[(^]/.test(plain) || /%\w+%|~\d/.test(command))) return true; // code in brackets, and Windows' short names

  const { tokens, nested } = tokenize(command, !windows);
  if (nested.length > 0) return true;
  const words = tokens.filter((t): t is Word => t.op === undefined);
  if (words.length > MAX_WORDS) return true;
  const folders = [cwd]; // where a path in the command may start from
  for (const [i, word] of words.entries()) {
    const known = (strict ? HOME_ONLY.strict : HOME_ONLY.posix).test(word.value) ? 1 : 0;
    if (word.vars.length > known || namesAgySettings(word.value) || wildcardCouldName(word, strict)) return true;
    const script = inlineShellScript(baseName(word.value), words.slice(i + 1));
    if (script !== null && mayTouchAgySettings(script, cwd, strict, depth + 1)) return true;
    if (i > 0 && /^(?:cd|pushd|-C|--chdir)$/.test(words[i - 1].value)) folders.push(path.resolve(folders.at(-1)!, expandHome(word.value, word.tilde, home)));
  }
  if (folders.length > 8) return true;
  return words.some((word) => {
    const unflagged = word.value.replace(/^-[A-Za-z]/, ''); // `-t.agents`: the value is glued to the option
    if (unflagged !== word.value && namesAgySettings(unflagged)) return true;
    const parts = new Set([word.value, unflagged, ...word.value.split(/[<>=:,&]/)]);
    return [...parts].some((part) => part !== '' && folders.some((from) => leadsThere(path.resolve(from, expandHome(part, word.tilde || part.startsWith('~'), home)))));
  });
}
