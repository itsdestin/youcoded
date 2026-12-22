// The admin floor: a check BELOW every permission rule, like rm-target.ts and
// bash-secret-paths.ts. A Bash command that visibly runs `sudo` asks unless the
// user explicitly granted admin consent; broad Bash grants and Full Auto never
// skip it. `doas`, `su`, `pkexec` and `run0` are refused outright: `pkexec`/`run0`
// raise the desktop's own polkit dialog, `doas`/`su` have no askpass hook.
//
// Unlike the other floors this one must see `sudo` AS the command (they treat it
// as a transparent wrapper), so it calls commandIndex with `stopBefore`.
//
// NOT a sandbox: it reads command text, so a script file, an inline execvp or
// base64 passes by construction (e.g. `python3 -c "os.execvp('pkexec', …)"`).
import {
  tokenize, commandIndex, readAs, inlineShellScript, baseName, splitHeredocs, SHELL_FEEDERS, WRAPPERS, FIND_EXEC, readingsOf, tooHardToRead,
  type Op, type Reading, type Word,
} from '../../../shared/shell-words';
import { spend, withinLimit } from '../../../shared/work-limit';

export interface AdminCommandContext {
  /** Injected for tests. On Windows backslash stays a path separator. */
  platform?: NodeJS.Platform;
}

const REFUSE_WORDS = new Set(['doas', 'su', 'pkexec', 'run0']);
/** The set commandIndex must STOP at rather than skip past (see file header). */
const STOP_WORDS = new Set(['sudo', ...REFUSE_WORDS]);
export type AdminVerdict =
  | { kind: 'admin'; word: 'sudo' }
  | { kind: 'refuse'; word: 'doas' | 'su' | 'pkexec' | 'run0' };

/** The one place choosing POSIX vs Windows tokenizing: adminCommandVerdict and
 *  visibleSudoLines must split the same text the same way, or one sees a `sudo`
 *  the other misses. `true` means POSIX. */
function tokenizePosix(ctx?: AdminCommandContext): boolean {
  return (ctx?.platform ?? process.platform) !== 'win32';
}

function verdictForWord(name: string): AdminVerdict | null {
  if (name === 'sudo') return { kind: 'admin', word: 'sudo' };
  if (REFUSE_WORDS.has(name)) return { kind: 'refuse', word: name as 'doas' | 'su' | 'pkexec' | 'run0' };
  return null;
}

/** Refusal cause per word, each the true one (docs/error-message-standards.md). */
const REFUSE_CAUSE: Record<'doas' | 'su' | 'pkexec' | 'run0', string> = {
  pkexec: 'it would open a password window outside YouCoded',
  run0: 'it would open a password window outside YouCoded',
  doas: "it asks for your password in a terminal, which YouCoded can't show",
  su: "it asks for your password in a terminal, which YouCoded can't show",
};

/** Model-facing result for a refused word: denied with no ask at all. */
export function refuseMessage(word: 'doas' | 'su' | 'pkexec' | 'run0'): string {
  return `${word} can't be used here: ${REFUSE_CAUSE[word]}. Use sudo instead — the user is asked for their password in the app.`;
}

/** Whether `command` visibly runs `sudo` or a refused tool, through wrappers,
 *  pipelines, subshells, `-c` scripts, `eval` and substitutions; else null. */
export const adminCommandVerdict = (command: string, ctx?: AdminCommandContext): AdminVerdict | null => withinLimit(() => judgeAdmin(command, ctx), () => null);

function judgeAdmin(command: string, ctx?: AdminCommandContext): AdminVerdict | null {
  // null: a command nobody can read is stopped by the saved-permissions floor (shell-words.ts tooHardToRead).
  if (tooHardToRead(command, tokenizePosix(ctx))) return null;
  const analyse = (source: string, reading: Reading): AdminVerdict | null => {
    // Heredoc bodies are text unless a shell runs them.
    const { text, bodies } = splitHeredocs(source);
    const { tokens, nested } = tokenize(text, tokenizePosix(ctx), reading);
    let words: Word[] = [];
    // `/usr/bin/sud?` runs sudo: a wildcard that could spell one of these names counts as it.
    const verdictForCmd = (typed: Word[]): AdminVerdict | null => {
      for (const cmd of readAs(typed, STOP_WORDS)) { const verdict = verdictForForm(cmd); if (verdict) return verdict; }
      return null;
    };
    const verdictForForm = (cmd: Word[]): AdminVerdict | null => {
      if (cmd.length === 0) return null;
      const w = commandIndex(cmd, STOP_WORDS);
      if (w >= cmd.length) return null;
      const name = baseName(cmd[w].value);
      const verdict = verdictForWord(name);
      if (verdict) return verdict;
      const args = cmd.slice(w + 1);
      // An inline shell script is a command line of its own.
      const script = inlineShellScript(name, args);
      if (script !== null) return analyse(script, reading);
      // `find -exec sudo …` runs what follows as its own process.
      if (name === 'find') {
        spend(6 * args.length);
        for (let i = 0; i < args.length; i++) {
          if (!FIND_EXEC.has(args[i].value)) continue;
          const sub: Word[] = [];
          for (i++; i < args.length && args[i].value !== ';' && args[i].value !== '+'; i++) sub.push(args[i]);
          const hit = verdictForCmd(sub);
          if (hit) return hit;
        }
      }
      return null;
    };
    const runCommand = (): AdminVerdict | null => {
      const cmd = words;
      words = [];
      return verdictForCmd(cmd);
    };
    for (const tok of tokens) {
      const op = (tok as Op).op;
      if (!op) { words.push(tok as Word); continue; }
      const why = runCommand();
      if (why) return why;
    }
    const last = runCommand();
    if (last) return last;
    // Substitutions run as commands of their own.
    for (const inner of nested) {
      const why = analyse(inner, reading);
      if (why) return why;
    }
    // Only a shell-fed heredoc runs its body.
    for (const h of bodies) {
      if (!SHELL_FEEDERS.has(h.feeder)) continue;
      const why = analyse(h.body, reading);
      if (why) return why;
    }
    return null;
  };

  for (const reading of readingsOf(command, tokenizePosix(ctx))) {
    const verdict = analyse(command, reading);
    if (verdict) return verdict;
  }
  return null;
}

/** Skips sudo's own options, shared by shell-text parsing and live process argv
 *  (verify.ts) so both agree: `--` ends flags, a known value flag takes the next
 *  slot, the first non-flag word starts the command. `rest` follows `sudo`. */
function stripSudoOptionsFromArgv(rest: string[]): string[] {
  const valueFlags = WRAPPERS.sudo.valueFlags;
  const argv: string[] = [];
  let endOfFlags = false;
  for (let i = 0; i < rest.length; i++) {
    const v = rest[i];
    if (endOfFlags) { argv.push(v); continue; }
    if (v === '--') { endOfFlags = true; continue; }
    if (v.startsWith('-')) { if (valueFlags.includes(v)) i++; continue; }
    endOfFlags = true;
    argv.push(v);
  }
  return argv;
}

/** The argv a real sudo process (from /proc/<pid>/cmdline) will run. The up-front
 *  ask's match key, compared with `visibleSudoLines` to tell the approved sudo
 *  line from a hidden one in the same call. */
export function sudoRealArgv(sudoArgv: string[]): string[] {
  const rest = sudoArgv.length > 0 && baseName(sudoArgv[0]) === 'sudo' ? sudoArgv.slice(1) : sudoArgv;
  return stripSudoOptionsFromArgv(rest);
}

/** Display only: quotes arguments containing whitespace so a hostile argument
 *  cannot fake a different-looking command. Never re-parsed. */
export function displayCommandFromArgv(argv: string[]): string {
  return argv
    .map((a) => (/\s/.test(a) ? `'${a.replace(/'/g, "'\\''")}'` : a))
    .join(' ');
}

/** The password card's command text, from a real sudo process's argv. */
export function displayCommandFromSudoArgv(sudoArgv: string[]): string {
  return displayCommandFromArgv(sudoRealArgv(sudoArgv));
}

/** The argv each visible `sudo` command in `command` will run. The up-front ask
 *  matches the askpass connection's sudo process against these: a hidden sudo (in
 *  a downloaded script) gets the mid-command card, never this one's password.
 *  Same platform tokenizing as adminCommandVerdict. */
export const visibleSudoLines = (command: string, ctx?: AdminCommandContext): string[][] => withinLimit(() => sudoLines(command, ctx), () => []);

function sudoLines(command: string, ctx?: AdminCommandContext): string[][] {
  const lines: string[][] = [];
  if (tooHardToRead(command, tokenizePosix(ctx))) return lines;

  const pushSudoLine = (rest: Word[]): void => {
    const argv = stripSudoOptionsFromArgv(rest.map((w) => w.value));
    if (argv.length) lines.push(argv);
  };

  const analyse = (source: string): void => {
    // Same heredoc exemption as adminCommandVerdict.
    const { text, bodies } = splitHeredocs(source);
    const { tokens, nested } = tokenize(text, tokenizePosix(ctx));
    let words: Word[] = [];
    const visitCmd = (cmd: Word[]): void => {
      if (cmd.length === 0) return;
      const w = commandIndex(cmd, STOP_WORDS);
      if (w >= cmd.length) return;
      const name = baseName(cmd[w].value);
      const args = cmd.slice(w + 1);
      if (name === 'sudo') { pushSudoLine(args); return; }
      const script = inlineShellScript(name, args);
      if (script !== null) { analyse(script); return; }
      // As in adminCommandVerdict.
      if (name === 'find') {
        for (let i = 0; i < args.length; i++) {
          if (!FIND_EXEC.has(args[i].value)) continue;
          const sub: Word[] = [];
          for (i++; i < args.length && args[i].value !== ';' && args[i].value !== '+'; i++) sub.push(args[i]);
          visitCmd(sub);
        }
      }
    };
    const runCommand = (): void => {
      const cmd = words;
      words = [];
      visitCmd(cmd);
    };
    for (const tok of tokens) {
      const op = (tok as Op).op;
      if (!op) { words.push(tok as Word); continue; }
      runCommand();
    }
    runCommand();
    for (const inner of nested) analyse(inner);
    for (const h of bodies) {
      if (SHELL_FEEDERS.has(h.feeder)) analyse(h.body);
    }
  };

  analyse(command);
  return lines;
}
