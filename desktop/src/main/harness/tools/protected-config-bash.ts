// The Bash half of the protected-config floor: does this command CHANGE one of the assistant's own
// control files (protected-config.ts), or only look at one?
//
// WHY (2026-12-13, Destin): the old check was one regex over the command text. Any `;`, `|` or
// `2>/dev/null` made a plain `ls` of the assistant's own chat history ask in Full auto, under a card
// that said "this changes a file…". This reads the command the way rm-target.ts and
// bash-secret-paths.ts do — through the shared tokenizer — and judges each simple command by what it
// does. Order matters and is the safety property: redirects and writers are judged BEFORE any
// "this is a reader" shortcut, so a reader can never switch off a write that sits beside it.
//
// 'write'  — a redirect, or a command that changes files, is aimed at a control file.
// 'check'  — a control file is named in a way that cannot be shown to only read it (a script, a
//            program we do not know, `find -exec`, input piped to `xargs`). Both ask, in every mode.
//
// NOT a sandbox (same posture as guards.ts): a path built at run time (variables, base64, a script
// file) passes by construction, and so does a `cd` that depends on CDPATH. Reviewed by two
// independent reviewers 2026-12-13 against the redirect spellings, wrappers, `cd` tracking, heredocs
// and exempt-folder escapes listed in tests/protected-config-bash.test.ts.
import * as os from 'os';
import * as path from 'path';
import {
  tokenize, expandHome, commandIndex, splitHeredocs, inlineShellScript, baseName,
  SHELL_FEEDERS, type Op, type Word,
} from './shell-words';
import { isProtectedConfigPath, isProtectedConfigDir, mentionsProtectedConfig } from './protected-config';

export type BashProtectedVerdict = 'write' | 'check';
interface Ctx { cwd: string; shellCwd?: string; home: string }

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

const REDIRECT = /^(?:\d+|&)?(>>?\|?|<>)(.*)$/;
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
    // `uniq INPUT OUTPUT` writes its second file; any two plain words could be that, so a protected one asks.
    case 'uniq': return vals.filter((v) => !v.startsWith('-')).length >= 2 ? 'write' : false;
    case 'rg': return has(/^--pre(?:=|$)/) || has(/^--hostname-bin/) ? 'run' : false;
    case 'less': case 'more': return 'run'; // can run a viewer/edit through its own keys: not a plain look
    default: return false;
  }
}

/** `>|file` is a redirect (it overrides noclobber), but the tokenizer splits at `|`. Rewrite an UNQUOTED,
 *  UNESCAPED `>|` to `>` first, so it reads as the redirect it is and a real pipe is never mistaken for one
 *  (`echo a > '>' | tee f` keeps its pipe: that `>` is quoted). */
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
function analyse(source: string, startBase: string | null, ctx: Ctx, depth: number, found: { write: boolean; check: boolean; inProtectedDir: boolean }): void {
  if (depth > 6 || found.write) return;
  const { text, bodies } = splitHeredocs(source);
  const { tokens, nested } = tokenize(unwrapClobber(text), process.platform !== 'win32');
  let base: string | null = startBase;
  const stack: Array<string | null> = [];
  let words: Word[] = [];

  const resolve = (w: { value: string; tilde: boolean }): string | null => {
    const v = expandHome(w.value, w.tilde, ctx.home);
    if (/[$`]/.test(v)) return null;
    if (path.isAbsolute(v)) return v;
    return base === null ? null : path.resolve(base, v);
  };
  /** Does this word name a control file? As a path (relative to where the shell is, links followed for a write
   *  target) AND as text — a word like `open('~/.youcoded/permissions.json')` is not a path but still names one. */
  const hits = (w: { value: string; tilde: boolean }, follow: boolean): boolean => {
    const abs = resolve(w);
    if (abs !== null && isProtectedConfigPath(abs, ctx.cwd, follow)) return true;
    return mentionsProtectedConfig(expandHome(w.value, w.tilde, ctx.home));
  };
  /** The value after `=` in `of=…`, `--output=…`: the same word can name a path in its tail. */
  const hitsAny = (w: Word, follow: boolean): boolean => {
    if (hits(w, follow)) return true;
    const eq = w.value.indexOf('=');
    return eq > 0 && hits({ value: w.value.slice(eq + 1), tilde: w.value[eq + 1] === '~' }, follow);
  };
  /** A target we cannot resolve (`$D/permissions.json`, or a relative name after a `cd` we could not follow) is not
   *  a path we can judge — but when the command's own text names a control folder anywhere (`D=~/.youcoded; rm "$D/x"`)
   *  the old check asked, and so does this. Only a target that is really unresolvable counts. */
  const unresolved = (w: { value: string; tilde: boolean }): boolean => resolve(w) === null;
  const markDir = () => { if (base !== null && isProtectedConfigDir(base, ctx.cwd)) found.inProtectedDir = true; };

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
      if (target.startsWith('&')) { // `2>&1`, `>&-` duplicate a descriptor; `>&file` writes the file
        if (/^&(?:\d+|-)$/.test(target)) continue;
        target = target.slice(1);
      }
      if (target === '') { const next = cmd[i + 1]; if (!next) continue; target = next.value; tilde = next.tilde; i++; }
      else tilde = target.startsWith('~');
      if (hits({ value: target, tilde }, true)) { found.write = true; return; }
      if (unresolved({ value: target, tilde }) && mentionsProtectedConfig(source)) found.check = true;
    }
    const w0 = commandIndex(clean);
    if (w0 >= clean.length) return;
    const name = baseName(clean[w0].value);
    const args = clean.slice(w0 + 1);
    const prefix = clean.slice(0, w0).map((p) => baseName(p.value));
    const isFed = fed || prefix.some((p) => FEEDERS.has(p)) || FEEDERS.has(name);

    const script = inlineShellScript(name, args);
    if (script !== null) { analyse(script, base, ctx, depth + 1, found); return; }
    if (CHANGE_DIR.has(name)) {
      const dest = args.find((a) => !a.value.startsWith('-') || a.value === '-');
      if (name === 'popd' || dest?.value === '-') base = null;
      else if (!dest) base = ctx.home;
      else {
        const abs = resolve(dest);
        base = abs;
      }
      markDir();
      return;
    }
    if (NEUTRAL.has(name)) return;

    const plain = args.filter((a) => !a.value.startsWith('-'));
    const wholeMentions = isFed && mentionsProtectedConfig(source);
    const flagged = READERS.has(name) ? readerWrites(name, args) : false;
    if (READERS.has(name) && !flagged) return;
    markDir();

    if (MUTATORS.has(name) || flagged) {
      // `sort -o f`, `find -exec rm {}`: a flagged reader. Every word is a possible target.
      const target = args.some((a) => hitsAny(a, true));
      if (target) { if (flagged === 'run') found.check = true; else found.write = true; return; }
      if ((wholeMentions || args.some((a) => !a.value.startsWith('-') && unresolved(a))) && mentionsProtectedConfig(source)) found.check = true;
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
      if (dests.some((d) => hitsAny(d, true))) { found.write = true; return; }
      if ((wholeMentions || dests.some(unresolved)) && mentionsProtectedConfig(source)) found.check = true;
      return;
    }
    if (ARCHIVERS.has(name)) {
      if (args.some((a) => hitsAny(a, true))) found.check = true;
      return;
    }
    // Everything else: interpreters, git, programs we do not know. It asks when it names a control
    // file, or when it runs from inside a control folder (it could open a file there by its bare name).
    if (args.some((a) => hitsAny(a, false)) || (base !== null && isProtectedConfigDir(base, ctx.cwd))) found.check = true;
  };

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const op = (tok as Op).op;
    if (!op) { words.push(tok as Word); continue; }
    run(false);
    if (found.write) return;
    if (op === '(') stack.push(base);
    else if (op === ')' && stack.length) base = stack.pop()!;
  }
  run(false);
  if (found.write) return;
  for (const inner of nested) { analyse(inner, startBase, ctx, depth + 1, found); if (found.write) return; }
  for (const h of bodies) {
    if (SHELL_FEEDERS.has(h.feeder)) { analyse(h.body, startBase, ctx, depth + 1, found); if (found.write) return; continue; }
    if (READERS.has(h.feeder) || MUTATORS.has(h.feeder) || DEST_ONLY.has(h.feeder)) continue; // text handed to cat/tee/…: inert
    if (mentionsProtectedConfig(h.body) || (found.inProtectedDir && !NEUTRAL.has(h.feeder))) found.check = true;
  }
}

/** The verdict for one Bash command: 'write', 'check', or null (nothing to stop). */
export function bashProtectedConfigVerdict(command: string, ctx: Ctx): BashProtectedVerdict | null {
  const found = { write: false, check: false, inProtectedDir: false };
  const start = ctx.shellCwd ?? ctx.cwd;
  analyse(command, start, ctx, 0, found);
  return found.write ? 'write' : found.check ? 'check' : null;
}

/** The floor stop for one tool call, or undefined. WHY here and not in harness-session.ts: that file is
 *  budgeted; the reasoning lives next to the paths it protects. Write/Edit are judged by their file path
 *  (links followed). Bash is judged by what each command in it does. `shellCwd` is where the next Bash
 *  call starts. */
export function protectedConfigStop(
  toolName: string, subject: string | undefined, cwd: string, isBash: boolean, shellCwd?: string,
): 'protected-config' | 'protected-config-check' | undefined {
  if (subject === undefined) return undefined;
  if (toolName === 'Write' || toolName === 'Edit') return isProtectedConfigPath(subject, cwd) ? 'protected-config' : undefined;
  if (!isBash) return undefined;
  const v = bashProtectedConfigVerdict(subject, { cwd, shellCwd, home: os.homedir() });
  return v === 'write' ? 'protected-config' : v === 'check' ? 'protected-config-check' : undefined;
}
