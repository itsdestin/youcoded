// The Bash half of the protected-config floor: does this command CHANGE one of the
// assistant's own control files (protected-config.ts), or only look at one?
// Each simple command from the shared tokenizer is judged by what it does.
// Order is the safety property: redirects and writers are judged BEFORE any
// "this is a reader" shortcut, so a reader cannot switch off a write beside it.
//
// 'write': a redirect or file-changing command is aimed at a control file.
// 'check': one is named in a way not provably read-only (a script, unknown
//          program, `find -exec`, piped `xargs`). Both ask, in every mode.
//
// NOT a sandbox: a path built at run time passes, as does a CDPATH-dependent `cd`.
// Cases: tests/protected-config-bash.test.ts.
import * as os from 'os';
import * as path from 'path';
import {
  tokenize, expandHome, commandIndex, fromHere, splitHeredocs, inlineShellScript, windowsScript, baseName, readAs, readingsOf,
  runsUnreadText, tooHardToRead, wordTail, SHELL_FEEDERS, type Op, type Reading, type Word,
} from '../../../shared/shell-words';
import { homeForms, isPluginFile, isProtectedConfigPath, isProtectedConfigDir, mentionsProtectedConfig, PROTECTED_PLACES } from './protected-config';
import { foldersAfter, onTheWayTo, wildcardPaths, type WildcardPlaces } from './wildcard-path';
import { spend, withinLimit } from '../../../shared/work-limit';

export type BashProtectedVerdict = 'write' | 'check' | 'unread';
interface Ctx { cwd: string; shellCwd?: string; home: string }
/** What stays the same for one whole command. `seen` holds each word's answer, `folders` where each folder really is. */
interface Run extends Ctx { homes: string[]; reading: Reading; places: WildcardPlaces; onTheWay: WildcardPlaces; dotglob: boolean; seen: Map<string, boolean>; folders: Map<string, string | null>; climbs: boolean }
/** Where the shell may be. The first is the folder as typed; the others are what a wildcard in a `cd` could stand for. Empty: unknown. */
type Folders = readonly string[];

/** Commands that only look. Anything here is let through UNLESS a flag below makes it write or run something. */
const READERS = new Set([
  'ls', 'cat', 'tac', 'head', 'tail', 'wc', 'stat', 'du', 'df', 'tree', 'file', 'grep', 'egrep', 'fgrep', 'rg', 'diff', 'cmp',
  'comm', 'cut', 'tr', 'uniq', 'nl', 'fold', 'column', 'paste', 'rev', 'sort', 'jq', 'echo', 'printf', 'date', 'pwd', 'which',
  'basename', 'dirname', 'realpath', 'readlink', 'find', 'sed', 'md5sum', 'sha1sum', 'sha256sum', 'sha512sum', 'b2sum', 'cksum',
  'base64', 'od', 'hexdump', 'strings', 'less', 'more', 'id', 'whoami', 'uname', 'hostname', 'uptime', 'free', 'ps', 'test', '[',
]);
/** Shell syntax and built-ins that do nothing to a file by themselves (their arguments are lists or tests). */
const NEUTRAL = new Set([
  'for', 'case', 'select', 'done', 'fi', 'esac', 'in', 'function', '}', ']]', '[[', 'export', 'set', 'unset', 'true', 'false', ':',
  'read', 'local', 'declare', 'readonly', 'wait', 'sleep', 'exit', 'return', 'break', 'continue', 'shift', 'umask', 'type', 'hash',
]);
const CHANGE_DIR = new Set(['cd', 'pushd', 'popd', 'chdir']);
/** Commands that change the files they are given: EVERY plain word is a target. */
const MUTATORS = new Set([
  'rm', 'rmdir', 'mv', 'tee', 'touch', 'chmod', 'chown', 'chgrp', 'chattr', 'truncate', 'shred', 'unlink', 'patch', 'mkdir', 'mkfifo',
  'sponge', 'setfacl', 'setcap', 'dd', 'curl', 'wget',
]);
/** Commands whose DESTINATION is what they change; their sources are only read. */
const DEST_ONLY = new Set(['cp', 'rsync', 'scp', 'install', 'ln']);
/** Archive tools: which words are targets depends on flags, so a hit asks as 'check', not as a proven write. */
const ARCHIVERS = new Set(['tar', 'unzip', '7z', '7za', 'bsdtar']);
/** Wrappers whose arguments arrive on stdin. */
const FEEDERS = new Set(['xargs', 'parallel']);
/** A sed script that only prints, deletes or quits on a range, or makes one plain substitution. */
const PLAIN_SED = /^(?:\d+|\$)?(?:,(?:\d+|\$))?!?[pdq=]$|^s(.)(?:(?!\1).)*\1(?:(?!\1).)*\1[gIiMmp0-9]*$/;

const REDIRECT = /^((?:\d+|&)?(?:>>?\|?|<>))(.*)$/;
const HEREDOC_WORD = /^\d*<<-?/;

/** A reader that carries a flag which makes it write or run something is treated like a writer:
 *  'write' = it edits the file it is given (`sort -o`, `sed -i`); 'run' = it can write or run anything
 *  (`sed -f`, a sed `w`, `find -exec`); false = it only looks. */
function readerWrites(name: string, args: Word[]): 'write' | 'run' | false {
  const vals = args.map((a) => a.value);
  const has = (re: RegExp) => vals.some((v) => re.test(v));
  switch (name) {
    case 'sort': return has(/^-[A-Za-z]*o/) ? 'write' : has(/^--output/) ? 'write' : has(/^--compress-program/) ? 'run' : false;
    case 'sed': {
      if (has(/^-[A-Za-z]*i/) || has(/^--in-place/)) return 'write';
      if (has(/^-[A-Za-z]*f/) || has(/^--file/)) return 'run';
      // Only a plain print/delete/quit range or one substitution is "just looking" (`s` can still carry `w file` or
      // `e` flags: the substitution form below allows only g/I/M/p/digits).
      const explicit = vals.filter((v, i) => i > 0 && /^(-e|--expression)$/.test(vals[i - 1]));
      const first = vals.find((v) => !v.startsWith('-'));
      const scripts = explicit.length ? explicit : (first !== undefined ? [first] : []);
      return scripts.every((sc) => PLAIN_SED.test(sc)) ? false : 'run';
    }
    case 'find': return has(/^-(?:delete|fprint|fprint0|fprintf|fls)$/) ? 'write' : has(/^-(?:exec|execdir|ok|okdir)$/) ? 'run' : false;
    case 'tree': case 'base64': return has(/^-[A-Za-z]*o$/) || has(/^--output/) ? 'write' : false;
    case 'file': return has(/^-[A-Za-z]*C/) || has(/^--compile/) ? 'write' : false;
    // `uniq INPUT OUTPUT` writes its second file.
    case 'uniq': return vals.filter((v) => !v.startsWith('-')).length >= 2 ? 'write' : false;
    case 'rg': return has(/^--pre(?:=|$)/) || has(/^--hostname-bin/) ? 'run' : false;
    case 'less': case 'more': return 'run'; // can run a viewer/edit through its own keys: not a plain look
    default: return false;
  }
}

/** The tokenizer splits `>|` at the pipe: rewrite an UNQUOTED, UNESCAPED `>|` to
 *  `>` so it reads as a redirect and a real pipe is not mistaken for one. */
function unwrapClobber(text: string): string {
  let out = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) { out += c; if (c === '\\' && quote === '"') { out += text[++i] ?? ''; continue; } if (c === quote) quote = null; continue; }
    if (c === '\\') { out += c + (text[++i] ?? ''); continue; }
    if (c === '"' || c === "'") { quote = c; out += c; continue; }
    if (c === '>' && text[i + 1] === '|' && text[i - 1] !== '>') { out += '>'; i++; continue; }
    out += c;
  }
  return out;
}

/** Run the whole analysis for one command text. */
function analyse(source: string, startBase: Folders, ctx: Run, found: { write: boolean; check: boolean; inProtectedDir: boolean }): void {
  if (found.write) return;
  const { text, bodies } = splitHeredocs(source);
  const { tokens, nested } = tokenize(unwrapClobber(text), process.platform !== 'win32', ctx.reading);
  let bases: Folders = startBase;
  const stack: Folders[] = [];
  let words: Word[] = [];

  /** Every path the word may be; empty when it cannot be known. */
  const resolve = (w: { value: string; tilde: boolean }): string[] => {
    const v = expandHome(fromHere(w.value, w.tilde), w.tilde, ctx.home);
    if (/[$`]/.test(v)) return [];
    spend(40);
    return path.isAbsolute(v) ? [v] : bases.map((folder) => { spend((folder.length + v.length) / 2); return path.resolve(folder, v); });
  };
  const judged = (key: string, judge: () => boolean): boolean => {
    let hit = ctx.seen.get(key);
    if (hit === undefined) { hit = judge(); ctx.seen.set(key, hit); }
    return hit;
  };
  /** Does this word name a control file, as a path (links followed for a write
   *  target) or as text (`open('~/.youcoded/permissions.json')`)? 'maybe': only
   *  through an earlier wildcard `cd`. */
  const hits = (w: { value: string; tilde: boolean }, follow: boolean): 'yes' | 'maybe' | null => {
    const named = (abs: string) => judged(`${follow} ${abs}`, () => isProtectedConfigPath(abs, ctx.cwd, follow, ctx.homes, ctx.folders));
    const [typed, ...others] = resolve(w);
    if (typed !== undefined && named(typed)) return 'yes';
    const text = expandHome(w.value, w.tilde, ctx.home);
    if (judged(`text ${text}`, () => mentionsProtectedConfig(text))) return 'yes';
    return others.some(named) ? 'maybe' : null;
  };
  /** The value after `=` in `of=…`, `--output=…`: the same word can name a path in its tail. */
  const hitsAny = (w: Word, follow: boolean): 'yes' | 'maybe' | null => {
    const eq = w.value.indexOf('=');
    return hits(w, follow) ?? (eq > 0 ? hits({ value: w.value.slice(eq + 1), tilde: w.value[eq + 1] === '~' }, follow) : null);
  };
  /** The strongest answer among these words. */
  const anyHit = (words: Word[], follow: boolean): 'yes' | 'maybe' | null => {
    let found: 'maybe' | null = null;
    for (const w of words) { const hit = hitsAny(w, follow); if (hit === 'yes') return hit; found ??= hit; }
    return found;
  };
  /** Only ever a 'check': the text does not prove which file a wildcard is. */
  const wildcardHit = (w: Word): boolean => w.glob.includes(true) && (bases.length > 0 ? bases : [null]).some((folder) =>
    wildcardPaths(w, folder, ctx.home, ctx.places, ctx.dotglob).some((p) => hits({ value: p, tilde: false }, false) !== null));
  /** Does this command's text name a control file anywhere? Computed once. */
  let named: boolean | undefined;
  const sourceNames = (): boolean => (named ??= mentionsProtectedConfig(source) || tokens.some((t) => {
    if (t.op !== undefined) return false;
    const eq = /^[A-Za-z_]\w*=/.exec(t.value)?.[0].length ?? 0;
    // A wildcard kept in a variable works when the variable is used.
    return wildcardHit(eq === 0 ? t : { ...wordTail(t, eq), glob: [...t.value.slice(eq)].map((c) => '*?['.includes(c)), bare: undefined });
  }));
  /** A target that cannot be resolved (`$D/x`, a relative name after an unfollowed
   *  `cd`) still asks when the command's text names a control folder. */
  const unresolved = (w: { value: string; tilde: boolean }): boolean =>
    resolve(w).length === 0 || /[$`]/.test(expandHome(w.value, w.tilde, ctx.home)); // also `$PWD/x`: this only ever adds a question
  // WHY `climbs`: an automation's own work folder does not count as a control folder, but a program given
  // a path that climbs out of it, written in its own code, would be reached unseen, so ".." gets no such pass.
  const isControlFolder = (folder: string) => judged(`folder ${folder}`, () => isProtectedConfigDir(folder, ctx.climbs ? path.parse(ctx.cwd).root : ctx.cwd, ctx.homes)
    && (ctx.climbs || !isPluginFile(folder, ctx.cwd, ctx.homes)));
  /** A plugin's own file, so a program may be run on it without asking (never written: that is judged above). A word
   *  that names a control folder any other way than as this whole path (`open('…')`, `a=…`) does not count. */
  const ofPlugin = (w: Word): boolean => {
    const flag = /^-[^=]*=/.exec(w.value)?.[0];
    const value = flag ? wordTail(w, flag.length) : w;
    const text = expandHome(value.value, value.tilde, ctx.home);
    if (!path.isAbsolute(text) && mentionsProtectedConfig(text)) return false;
    const paths = resolve(value);
    return paths.length > 0 && paths.every((p) => isPluginFile(p, ctx.cwd, ctx.homes));
  };
  const markDir = () => { if (bases.some(isControlFolder)) found.inProtectedDir = true; };

  const run = (fed: boolean): void => {
    const cmd = words;
    words = [];
    // 1. Redirects, for EVERY command and before anything else.
    const clean: Word[] = [];
    for (let i = 0; i < cmd.length; i++) {
      const w = cmd[i];
      if (HEREDOC_WORD.test(w.value)) continue;
      const m = REDIRECT.exec(w.value);
      if (!m) { clean.push(w); continue; }
      let target = m[2];
      let tilde = false;
      let targetWord = wordTail(w, m[1].length);
      if (target.startsWith('&')) { // `2>&1`, `>&-` duplicate a descriptor; `>&file` writes the file
        if (/^&(?:\d+|-)$/.test(target)) continue;
        target = target.slice(1);
        targetWord = wordTail(targetWord, 1);
      }
      if (target === '') { const next = cmd[i + 1]; if (!next) continue; target = next.value; tilde = next.tilde; targetWord = next; i++; }
      else tilde = target.startsWith('~');
      const hit = hits({ value: target, tilde }, true);
      if (hit === 'yes') { found.write = true; return; }
      if (hit !== null || wildcardHit(targetWord) || (unresolved({ value: target, tilde }) && sourceNames())) found.check = true;
    }
    const w0 = commandIndex(clean);
    if (w0 >= clean.length) return;
    const name = baseName(clean[w0].value);
    const args = clean.slice(w0 + 1);
    // `/bin/bas? -c '…'` runs the script. (Any other program typed as a wildcard is one we do not know: the last rule below.)
    for (const form of readAs(clean).slice(1)) {
      const w = commandIndex(form);
      const script = w < form.length ? inlineShellScript(baseName(form[w].value), form.slice(w + 1)) : null;
      if (script !== null) { analyse(script, bases, ctx, found); if (found.write) return; }
    }
    const prefix = clean.slice(0, w0).map((p) => baseName(p.value));
    const isFed = fed || prefix.some((p) => FEEDERS.has(p)) || FEEDERS.has(name);

    const script = inlineShellScript(name, args);
    if (script !== null) { analyse(script, bases, ctx, found); return; }
    const inner = process.platform === 'win32' ? windowsScript(name, args) : null;
    if (inner !== null) { analyse(inner, bases, ctx, found); if (found.write) return; }
    if (CHANGE_DIR.has(name)) {
      const dest = args.find((a) => (!a.value.startsWith('-') || a.value === '-') && !(process.platform === 'win32' && /^\/d$/i.test(a.value)));
      if (name === 'popd' || dest?.value === '-') bases = [];
      else bases = dest ? foldersAfter(dest, bases, ctx.home, ctx.onTheWay, ctx.dotglob) : [ctx.home];
      markDir();
      return;
    }
    if (NEUTRAL.has(name)) return;

    const plain = args.filter((a) => !a.value.startsWith('-'));
    const wholeMentions = isFed && sourceNames();
    const flagged = READERS.has(name) ? readerWrites(name, args) : false;
    if (READERS.has(name) && !flagged) return;
    markDir();

    if (MUTATORS.has(name) || flagged) {
      // `sort -o f`, `find -exec rm {}`: a flagged reader. Every word is a possible target.
      const target = anyHit(args, true);
      if (target !== 'yes' && (target !== null || args.some(wildcardHit))) found.check = true;
      if (target === 'yes') { if (flagged === 'run') found.check = true; else found.write = true; return; }
      if ((wholeMentions || args.some((a) => !a.value.startsWith('-') && unresolved(a))) && sourceNames()) found.check = true;
      return;
    }
    if (DEST_ONLY.has(name)) {
      const t = args.findIndex((a) => /^(?:-t|--target-directory)$/.test(a.value));
      let dests: Word[];
      if (t !== -1 && args[t + 1]) dests = [args[t + 1]];
      else if (args.some((a) => /^--target-directory=/.test(a.value))) dests = args.filter((a) => /^--target-directory=/.test(a.value));
      else dests = plain.length ? [plain[plain.length - 1]] : [];
      // `rsync --remove-source-files` also removes what it reads.
      if (args.some((a) => a.value === '--remove-source-files')) dests = plain;
      const target = anyHit(dests, true);
      if (target === 'yes') { found.write = true; return; }
      if (target !== null || dests.some(wildcardHit) || (wholeMentions || dests.some(unresolved)) && sourceNames()) found.check = true;
      return;
    }
    if (ARCHIVERS.has(name)) {
      if (args.some((a) => hitsAny(a, true) !== null || wildcardHit(a))) found.check = true;
      return;
    }
    // Anything else asks when it names a control file, or runs from inside a
    // control folder (it could open one by bare name).
    if (args.some((a) => !ofPlugin(a) && (hitsAny(a, false) !== null || wildcardHit(a))) || bases.some(isControlFolder)) found.check = true;
  };

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const op = (tok as Op).op;
    if (!op) { words.push(tok as Word); continue; }
    run(false);
    if (found.write) return;
    if (op === '(') stack.push(bases);
    else if (op === ')' && stack.length) bases = stack.pop()!;
  }
  run(false);
  if (found.write) return;
  for (const inner of nested) { analyse(inner, startBase, ctx, found); if (found.write) return; }
  for (const h of bodies) {
    if (SHELL_FEEDERS.has(h.feeder)) { analyse(h.body, startBase, ctx, found); if (found.write) return; continue; }
    if (READERS.has(h.feeder) || MUTATORS.has(h.feeder) || DEST_ONLY.has(h.feeder)) continue; // text handed to cat/tee/…: inert
    if (mentionsProtectedConfig(h.body) || (found.inProtectedDir && !NEUTRAL.has(h.feeder))) found.check = true;
  }
}

/** The verdict for one Bash command: 'write', 'check', or null (nothing to stop). */
export const bashProtectedConfigVerdict = (command: string, ctx: Ctx): BashProtectedVerdict | null =>
  withinLimit(() => judgeProtectedConfig(command, ctx), () => 'check');

function judgeProtectedConfig(command: string, ctx: Ctx): BashProtectedVerdict | null {
  // This floor is asked last, and its card is true of a command nobody can read.
  if (tooHardToRead(command, process.platform !== 'win32')) return 'check';
  const homeNames = ctx.home.split(/[\\/]/).filter((name) => name !== '');
  const places: WildcardPlaces = {
    // Two typed letters when the folder is not known to be home's: `.*` would otherwise match a project's `.youcoded`.
    anywhere: PROTECTED_PLACES.map((place) => ({ place, letters: 2 })),
    fixed: PROTECTED_PLACES.map((place) => [...homeNames, ...place]),
  };
  const found = { write: false, check: false, inProtectedDir: false };
  const homes = homeForms(ctx.cwd);
  const run: Run = {
    ...ctx, homes, places, climbs: command.includes('..'), reading: 'plain', dotglob: /dotglob|GLOBIGNORE/.test(command), seen: new Map(), folders: new Map(),
    onTheWay: { anywhere: onTheWayTo(PROTECTED_PLACES).map((place) => ({ place })), fixed: onTheWayTo(places.fixed ?? []) },
  };
  for (const reading of readingsOf(command, process.platform !== 'win32')) {
    run.reading = reading;
    analyse(command, [ctx.shellCwd ?? ctx.cwd], run, found);
    if (found.write) break;
  }
  // Downloads or variables handed to a shell get their own verdict so the card says that.
  return found.write ? 'write' : found.check ? 'check' : runsUnreadText(command, process.platform !== 'win32') ? 'unread' : null;
}

/** The floor stop for one tool call, or undefined. Write/Edit are judged by path
 *  (links followed), Bash by what each command does. `shellCwd` is where the next
 *  Bash call starts. */
export function protectedConfigStop(
  toolName: string, subject: string | undefined, cwd: string, isBash: boolean, shellCwd?: string,
): 'protected-config' | 'protected-config-check' | 'runs-unread' | undefined {
  if (subject === undefined) return undefined;
  if (toolName === 'Write' || toolName === 'Edit') return isProtectedConfigPath(subject, cwd) ? 'protected-config' : undefined;
  if (!isBash) return undefined;
  const v = bashProtectedConfigVerdict(subject, { cwd, shellCwd, home: os.homedir() });
  return v === 'write' ? 'protected-config' : v === 'check' ? 'protected-config-check' : v === 'unread' ? 'runs-unread' : undefined;
}
