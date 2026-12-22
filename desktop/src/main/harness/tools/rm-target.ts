// The removal-target floor: a check that sits BELOW every permission rule.
//
// WHY this exists (roadmap: "Once a wide enough Bash approval is saved, a
// destructive `rm` on a workspace or system directory can run without asking").
// The permission engine lets a remembered "Always allow" beat the destructive
// deny-list — deliberately, so a user's own decision is the final word for
// ordinary commands. But nothing sat underneath that for the handful of
// removals no saved rule should ever wave through: the whole workspace, the
// home folder, the disk root, a system folder. Claude Code keeps a target check
// below its rules for exactly this; this is the native harness's equivalent.
//
// What it does: read a Bash command statically, find every `rm`-family call,
// resolve each target, and report when one would remove a protected directory
// (or everything inside one). The caller turns a report into a FORCED approval
// card — it only ever ADDS an ask, it never denies and never allows.
//
// What it is NOT: a sandbox. It reads the command text, so anything that hides
// the target from a reader (a script file, `eval`, base64) passes it by
// construction. Same posture as guards.ts — honest friction, not a boundary.
import * as path from 'path';
import {
  tokenize, expandHome, homeVariable, commandIndex, splitHeredocs, inlineShellScript, windowsScript, baseName, fromHere, knownFolder, readAs, readingsOf, tooHardToRead,
  SHELL_FEEDERS, type Op, type Reading, type Word,
} from '../../../shared/shell-words';
import { foldersAfter, onTheWayTo, wildcardPaths } from './wildcard-path';
import { spend, withinLimit } from '../../../shared/work-limit';

export interface RmTargetContext {
  /** The workspace (session) root. Removing it or any folder above it is protected. */
  cwd: string;
  /** Where the next Bash call starts (the persisted shell cwd); defaults to `cwd`. */
  shellCwd?: string;
  home: string;
  /** Injected for tests; defaults to the running platform. */
  platform?: NodeJS.Platform;
}

const REMOVERS = new Set(['rm', 'remove-item', 'ri', 'del', 'erase', 'rd']);
/** On Windows `rmdir` removes a full folder too (`rmdir /s`, `rmdir -Recurse`); elsewhere only an empty one. */
const WINDOWS_REMOVERS = new Set([...REMOVERS, 'rmdir']);
/** Without `-ErrorAction SilentlyContinue` and the like: that word is no folder. */
const withoutActions = (args: Word[]): Word[] => {
  const action = (a?: Word): boolean => a !== undefined && /^-(?:ea|wa|erroraction|warningaction)$/i.test(a.value);
  return args.filter((a, i) => !action(a) && !action(args[i - 1]));
};
const LISTERS = new Set(['get-childitem', 'gci', 'ls', 'dir', 'get-item', 'gi']);
const CHANGE_DIR = new Set(['cd', 'pushd', 'popd', 'chdir', 'set-location', 'sl']);

const POSIX_SYSTEM_DIRS = [
  '/bin', '/boot', '/dev', '/etc', '/home', '/lib', '/lib32', '/lib64', '/libx32', '/media', '/mnt',
  '/opt', '/proc', '/root', '/run', '/sbin', '/snap', '/srv', '/sys', '/tmp', '/usr', '/var',
  '/usr/bin', '/usr/lib', '/usr/local', '/usr/sbin', '/usr/share', '/var/lib', '/var/log',
  '/Applications', '/Library', '/System', '/Users', '/Volumes', '/private', '/cores',
];
const WINDOWS_SYSTEM_DIRS = [
  'C:\\Windows', 'C:\\Program Files', 'C:\\Program Files (x86)', 'C:\\ProgramData', 'C:\\Users',
];

/** Everything inside a folder: a final segment of only these globs. `*.log`
 *  is NOT here — removing the logs in a folder is not removing the folder. */
const WHOLE_CONTENTS = /^(\*+|\.\*|\*\.\*|\.\[!\.\]\*|\.\?\*)$/;

/** POSIX rm's single-letter flags. A cluster made only of these (`-rf`,
 *  `-rfvI`, `-dfrv`, any length) is POSIX; anything else single-dash is a
 *  PowerShell word (`-Force`, `-Recurse`), where only -Recurse means it. */
const RM_SHORT_FLAGS = /^-[rRfviIdP]+$/;

/** cmd's flags, also typed together (`/s/q`, `/a:h`) or with two slashes (Git Bash). */
const WINDOWS_FLAGS = /^(?:\/{1,2}[a-z](?::-?[a-z]+)?)+$/i;

function isRecursiveFlag(flag: string): boolean {
  const lower = flag.toLowerCase();
  // GNU accepts any unambiguous prefix of a long option: `--rec` is `--recursive`.
  if ((WINDOWS_FLAGS.test(lower) && /\/s(?:\/|$)/.test(lower)) || (lower.length >= 3 && '--recursive'.startsWith(lower))) return true;
  if (RM_SHORT_FLAGS.test(flag)) return /r/i.test(flag);
  return lower.startsWith('-rec');
}

/** How sure the floor is — the card's one line is chosen from this so it is
 *  always true (review N11): 'removal' = the text proves it; 'removal-if-empty'
 *  = only if a variable is empty; 'removal-unknown' = the folder is a command's
 *  output or reached by a cd the text cannot follow.
 *  WHY not exported: only RmVerdict below names it; the export tipped the
 *  combined branches over the knip ratchet (combined-branch fix). */
type RmFloorKind = 'removal' | 'removal-if-empty' | 'removal-unknown';
export interface RmVerdict { reason: string; kind: RmFloorKind }

/** Why `command` would remove a protected directory, or null when it would not.
 *  The text is shown as the reason for the card, so every branch states only
 *  what the command text proves (docs/error-message-standards.md). */
export function destructiveRmReason(command: string, ctx: RmTargetContext): string | null {
  return destructiveRmVerdict(command, ctx)?.reason ?? null;
}

export const destructiveRmVerdict = (command: string, ctx: RmTargetContext): RmVerdict | null => withinLimit(() => judgeRemovals(command, ctx), () => null);

function judgeRemovals(command: string, ctx: RmTargetContext): RmVerdict | null {
  const win = (ctx.platform ?? process.platform) === 'win32';
  // WHY null: a command nobody can read is stopped by the saved-permissions floor instead (shell-words.ts tooHardToRead).
  if (tooHardToRead(command, !win)) return null;
  const P = win ? path.win32 : path.posix;
  const removers = win ? WINDOWS_REMOVERS : REMOVERS;
  const norm = (p: string) => { const r = P.resolve(p); return win ? r.toLowerCase() : r; };
  const home = norm(ctx.home);
  const workspace = norm(ctx.cwd);
  const system = new Set((win ? WINDOWS_SYSTEM_DIRS : POSIX_SYSTEM_DIRS).map(norm));
  const isAncestorOrSelf = (a: string, b: string) => {
    if (a === b) return true;
    const rel = P.relative(a, b);
    return rel !== '' && !rel.startsWith('..') && !P.isAbsolute(rel);
  };
  const protectedReason = (abs: string): string | null => {
    const p = norm(abs);
    if (P.parse(p).root === p) return 'the root of the disk';
    if (isAncestorOrSelf(p, home)) return 'your home folder';
    if (isAncestorOrSelf(p, workspace)) return 'the whole workspace';
    if (system.has(p)) return `the system folder ${abs}`;
    return null;
  };

  const namesOf = (p: string) => p.split(win ? /[\\/]/ : '/').filter((name) => name !== '');
  const parents = (p: string): string[] => { const all = [p]; while (P.dirname(all.at(-1)!) !== all.at(-1)) all.push(P.dirname(all.at(-1)!)); return all.slice(0, -1); };
  const fixed = [...new Set([...system, ...parents(home), ...parents(workspace)])].map(namesOf);
  const onTheWay = { fixed: onTheWayTo(fixed) };
  const dotglob = /dotglob|GLOBIGNORE/.test(command);
  /** The protected folder a wildcard could stand for (`/et?`, `~/proj*` with the workspace in it), or null. */
  const wildcardFolder = (word: Word, base: string | null): string | null =>
    wildcardPaths(word, base, ctx.home, { fixed }, dotglob).find((p) => protectedReason(p) !== null) ?? null;

  /** Judge one target as literally written (variables already resolved or
   *  removed by the caller). `glob` marks unquoted glob characters. */
  const judgeLiteral = (value: string, glob: boolean[], tilde: boolean, recursive: boolean, base: string | null): RmVerdict | null => {
    let raw = value;
    let contentsOnly = false;
    // `~/*/` and `dir/` name the same thing without the trailing slash. Cut once: one slash at a time copied the rest for each of them.
    let length = value.length;
    while (length > 1 && (value[length - 1] === '/' || value[length - 1] === '\\')) length--;
    value = value.slice(0, length);
    glob = glob.slice(0, length);
    if (glob.includes(true)) {
      const segs = value.split(win ? /[\\/]/ : '/');
      const last = segs[segs.length - 1];
      const prefixHasGlob = glob.slice(0, value.length - last.length).includes(true);
      if (prefixHasGlob || !WHOLE_CONTENTS.test(last)) return null; // e.g. `*.log`, `src/*/dist`
      raw = segs.slice(0, -1).join('/') || (value.startsWith('/') ? '/' : '.');
      contentsOnly = true;
    }
    const target = expandHome(raw, tilde, ctx.home);
    // A folder without a recursive flag cannot be removed (rm refuses), so
    // only the glob-contents shape counts there.
    if (!recursive && !contentsOnly) return null;
    if (base === null && !P.isAbsolute(target)) {
      const onlyDots = target.split(/[\\/]/).every((s) => s === '.' || s === '..' || s === '');
      return onlyDots ? { reason: `removes ${value} after changing to a folder that can't be known in advance`, kind: 'removal-unknown' } : null;
    }
    const why = protectedReason(P.resolve(base ?? ctx.cwd, target));
    if (!why) return null;
    return { reason: contentsOnly ? `removes everything inside ${why}` : `removes ${why}`, kind: 'removal' };
  };

  const judgeTarget = (word: Word, recursive: boolean, base: string | null): RmVerdict | null => {
    spend(40 + 2 * word.value.length + (base?.length ?? 0) / 2);
    // `$PWD` / `${PWD}` is the current folder: read it as `.`.
    const pwd = word.value.match(/^(\$PWD|\$\{PWD(?::?[-?=+][^}]*)?\})(?=$|\/)/);
    const t: Word = pwd
      ? {
          bare: word.bare && [true, ...word.bare.slice(pwd[0].length)],
          ...word,
          value: `.${word.value.slice(pwd[0].length)}`,
          glob: [false, ...word.glob.slice(pwd[0].length)],
          vars: word.vars.filter((v) => v.start !== 0).map((v) => ({ ...v, start: v.start - pwd[0].length + 1, end: v.end - pwd[0].length + 1 })),
        }
      : word;
    // A command's output (`rm -rf $(pwd)`) cannot be resolved by reading the
    // text. Ask when it LEADS the path and the removal is recursive or wipes a
    // folder's contents — `rm -f $(find …)` (plain files) stays quiet.
    if (t.subs.some((s) => s.start === 0)) {
      const last = t.value.split(/[\\/]/).pop() ?? '';
      const wipes = t.glob.includes(true) && WHOLE_CONTENTS.test(last);
      return recursive || wipes
        ? { reason: `removes a path given by a command's output (${t.value}), which can't be checked before it runs`, kind: 'removal-unknown' }
        : null;
    }
    // A leading $HOME / ${HOME} is the home folder, not an unknown.
    const hv = homeVariable(t.value);
    const unguarded = t.vars.filter((v) => !v.guarded && !(hv && v.start === 0));
    if (unguarded.length === 0) {
      const why = t.loose ? null : judgeLiteral(t.value, t.glob, t.tilde, recursive, base); // a shortened list is not "everything inside"
      const folder = why || !recursive ? null : wildcardFolder(t, base);
      return folder ? { reason: `could remove ${protectedReason(folder)}: ${t.value} can stand for it`, kind: 'removal-unknown' } : why;
    }
    // A bare variable (`rm "$f"`, `rm -f -- "$@"`) removes NOTHING when empty,
    // so it is never asked about. What is dangerous is text AFTER an empty
    // variable: `"$DIR"/` becomes `/`, `$X*` becomes `*`. Judge that empty
    // reading and, if it lands on a protected folder, say exactly that.
    const only = unguarded.length === 1 && unguarded[0].start === 0 && unguarded[0].end === t.value.length;
    if (only) return null;
    let value = '';
    const glob: boolean[] = [];
    let next = 0; // the variables are in order, so each is passed once
    for (let i = 0; i < t.value.length; i++) {
      while (next < unguarded.length && i >= unguarded[next].end) next++;
      if (next < unguarded.length && i >= unguarded[next].start) continue;
      value += t.value[i];
      glob.push(t.glob[i]);
    }
    if (value === '') return null;
    const why = judgeLiteral(value, glob, t.tilde, recursive, base);
    if (!why) return null;
    const names = unguarded.map((v) => t.value.slice(v.start, v.end)).join(' and ');
    return { reason: `${why.reason} if ${names} is empty (the command reads ${t.value})`, kind: why.kind === 'removal' ? 'removal-if-empty' : why.kind };
  };

  const analyse = (source: string, startBase: readonly string[], reading: Reading): RmVerdict | null => {
    // Heredoc bodies are text unless a shell runs them (review N9).
    const { text, bodies } = splitHeredocs(source);
    const { tokens, nested } = tokenize(text, !win, reading);
    // Where relative targets resolve: the shell's folder, moved by any `cd`
    // earlier in the line. Empty = moved somewhere a reader cannot know; several =
    // a wildcard (`cd ~/proj*`) could stand for any of them, the first as typed.
    // `( … )` is a subshell: a cd inside it does not outlive the `)`.
    let bases = startBase;
    const stack: Array<readonly string[]> = [];
    let words: Word[] = [];
    let listed: Word[] | null = null; // the command left of the `|`
    // Variables this line set to a fresh temp folder (`tmp=$(mktemp -d)`):
    // `cd "$tmp" && rm -rf *` then clears that temp folder, a known place —
    // the everyday idiom must not read as "a folder that can't be known".
    const tempVars = new Set<string>();
    const runCommand = (): RmVerdict | null => {
      const typed = words;
      words = [];
      // `/bin/r?` runs rm, and so does `>/dev/null rm`.
      for (const cmd of readAs(typed, removers)) { const why = runForm(cmd); if (why) return why; }
      return null;
    };
    const runForm = (cmd: Word[]): RmVerdict | null => {
      for (const a of cmd) {
        const m = a.value.match(/^([A-Za-z_][A-Za-z0-9_]*)=\$\(mktemp(\s[^)]*)?\)$/);
        if (m) tempVars.add(m[1]);
      }
      const w = commandIndex(cmd);
      if (w >= cmd.length) return null;
      const name = baseName(cmd[w].value);
      const args = cmd.slice(w + 1);
      // `bash -c 'rm -rf ~'`, `sudo sh -c -- '…'`, `eval "…"`: the script is a
      // command line of its own, run from this folder (review N1).
      const script = inlineShellScript(name, args);
      if (script !== null) return analyse(script, bases, reading);
      const inner = win ? windowsScript(name, args) : null;
      if (inner !== null) return analyse(inner, bases, reading);
      if (CHANGE_DIR.has(name)) {
        const dest = args.find((a) => (!a.value.startsWith('-') || a.value === '-') && !(win && /^\/d$/i.test(a.value))); // `cd /d C:\x` in cmd
        const tempName = dest?.value.match(/^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/)?.[1];
        if (name === 'popd' || dest?.value === '-') bases = []; // the previous folder is not in the text
        else if (!dest) bases = [ctx.home];
        else if (tempName && tempVars.has(tempName)) bases = [P.resolve(P.sep, 'tmp', `mktemp-${tempName}`)];
        else if (dest.vars.length > 0 || dest.subs.length > 0) {
          const to = expandHome(dest.value, dest.tilde, ctx.home);
          bases = to === dest.value && !/^\$(?:PWD|\{PWD\})(?=$|\/)/.test(to) ? [] : bases.flatMap((base) => knownFolder(P.resolve(base, fromHere(to, false))) ?? []);
        } else bases = foldersAfter(dest, bases, ctx.home, onTheWay, dotglob, P);
        return null;
      }
      // `find ~ -type f -delete` removes what it starts in. Once it names or picks what goes (`-name '*.log'`), that is what it removes.
      const search = name === 'find' && args.some((a) => a.value === '-delete') && !args.some((a) => /^-(?!delete$|type$|maxdepth$|mindepth$|depth$|xdev$|mount$|print0?$|[HLPdf]$)[a-z]/i.test(a.value));
      if (!removers.has(name) && !search) return null;
      let recursive = search;
      let endOfFlags = false;
      const targets: Word[] = [];
      const firstFlag = args.findIndex((a) => /^-[^HLP]/.test(a.value));
      for (const a of search ? args.slice(0, firstFlag) : win ? withoutActions(args) : args) {
        if (!endOfFlags && a.value === '--') { endOfFlags = true; continue; }
        if (!endOfFlags && (a.value.startsWith('-') || (win && WINDOWS_FLAGS.test(a.value)))) {
          if (isRecursiveFlag(a.value)) recursive = true;
          continue;
        }
        targets.push(a);
      }
      // PowerShell: `Get-ChildItem ~ | Remove-Item -Recurse` removes all it lists. With a filter, only some of it goes.
      const list = win && targets.length === 0 && listed && LISTERS.has(baseName(listed[0].value)) ? withoutActions(listed.slice(1)) : null;
      if (list && list.every((a) => !a.value.startsWith('-') || /^-(?:force|recurse|directory|file|path|literalpath)$/i.test(a.value))) {
        const from = list.filter((a) => !a.value.startsWith('-'));
        // A second word with no comma before it is a filter: `Get-ChildItem . *.log`.
        if (from.slice(1).every((a) => a.listed)) {
          recursive = true;
          targets.push(...(from.length > 0 ? from : [{ value: '.', glob: [false], vars: [], subs: [], tilde: false }]));
        }
      }
      for (const t of targets) {
        for (const [i, base] of (bases.length > 0 ? bases : [null]).entries()) {
          const why = judgeTarget(t, recursive, base);
          if (why && i > 0 && why.kind === 'removal') return { reason: why.reason.replace(/^removes/, 'could remove'), kind: 'removal-unknown' }; // only if the wildcard led there
          if (why) return why;
        }
      }
      return null;
    };
    for (const tok of tokens) {
      const op = (tok as Op).op;
      if (!op) { words.push(tok as Word); continue; }
      const left = op === '|' && words.length > 0 ? words : null;
      const why = runCommand();
      if (why) return why;
      listed = left;
      if (op === '(') stack.push(bases);
      else if (op === ')' && stack.length) bases = stack.pop()!;
    }
    const last = runCommand();
    if (last) return last;
    // Substitutions run as commands of their own, from the same folder.
    for (const inner of nested) {
      const why = analyse(inner, startBase, reading);
      if (why) return why;
    }
    for (const h of bodies) {
      if (!SHELL_FEEDERS.has(h.feeder)) continue;
      const why = analyse(h.body, startBase, reading);
      if (why) return why;
    }
    return null;
  };

  for (const reading of readingsOf(command, !win)) {
    const why = analyse(command, [ctx.shellCwd ?? ctx.cwd], reading);
    // `rm -rf !(dist)` leaves one folder, so it is never said for certain that everything goes.
    if (why && reading === 'bash-extglob') return { reason: why.reason.replace(/^removes/, 'could remove'), kind: why.kind === 'removal' ? 'removal-unknown' : why.kind };
    if (why) return why;
  }
  return null;
}
