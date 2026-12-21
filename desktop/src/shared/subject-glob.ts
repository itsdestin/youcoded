// Lives in shared/ because the renderer's deny-list copy module
// (components/permissions/deny-list-copy.ts) must classify with the SAME
// matcher the engine decided with — two matchers would eventually disagree.
// Tiny glob for permission SUBJECTS (bash command strings, relative paths).
// Homegrown on purpose: no new dep, and `*` must cross path separators here
// ("git push*" must match "git push origin x") — unlike file globbing.
// `*` also matches the empty string, so a bare "git push" matches "git push*".
import type { PermissionRule } from './permission-types';
import { CODE_RUNNING_CORPUS, HOSTILE_CORPUS } from './bash-hostile-corpus';
import { riskyVariant } from './bash-risky-variants';
import { readOnlyVerdict } from './safe-readonly-commands';
import { downloadHostRuleCovers } from './download-host';
import { folderRuleCovers } from './edit-grants';
import { runsWhatComesIn, singleCommands } from './shell-words';
import { forgetAfterwards, spend, withinLimit } from './work-limit';
import { wildcardMatches, wildcardParts } from './wildcard-match';

export function subjectMatches(subject: string, pattern?: string): boolean {
  return pattern === undefined || wildcardMatches(pattern, subject);
}

/** The command as the shell would run it, with the two spellings that hide a program from a plain-text pattern removed:
 *  a directory in front of the program ('/usr/bin/git', '/bin/rm') and git's own options before its subcommand
 *  ('git -C /repo push', 'git --no-pager push'). Only a word in COMMAND position (start of the line or right after
 *  ; & | ( ` $( or a new line) is touched, so 'git commit -m "fix push bug"', 'git log -- push-notes' and
 *  'cat docs/rm x' come out unchanged. */
const GIT_VALUE_OPTION = /^(?:-c|--git-dir|--work-tree|--namespace)$/i;
const GIT_LONG_OPTION = /^--[a-z][\w-]*(?:=|$)/i;

/** Where git's own options before its subcommand end, reading from `at` (just after the word `git`). */
function skipGitOptions(command: string, at: number): number {
  const isEnd = (i: number) => i >= command.length || /\s/.test(command[i]);
  const past = (i: number, stop: RegExp) => { while (i < command.length && !stop.test(command[i])) { spend(1); i++; } return i; };
  /** The end of a value starting at `i` (quoted, or up to a space or a joining sign), or -1 when something is stuck to it. */
  const valueEnd = (i: number): number => {
    const quote = command[i] === '"' || command[i] === "'" ? command.indexOf(command[i], i + 1) : -1;
    if (quote !== -1 && isEnd(quote + 1)) return quote + 1;
    const end = past(i, /[\s;&|]/);
    return isEnd(end) ? end : -1;
  };
  for (;;) {
    const start = past(at, /\S/);
    if (start === at || start >= command.length) return at;
    const wordEnd = past(start, /[\s;&|=]/);
    const word = command.slice(start, wordEnd);
    let next = -1;
    if (GIT_VALUE_OPTION.test(word) && isEnd(wordEnd)) {
      const value = past(wordEnd, /\S/);
      const end = value < command.length ? valueEnd(value) : -1;
      if (end > value) next = end;
    }
    if (next === -1 && GIT_LONG_OPTION.test(word)) next = command[wordEnd] === '=' ? valueEnd(wordEnd + 1) : isEnd(wordEnd) ? wordEnd : -1;
    if (next === -1 && /^-p$/i.test(word) && isEnd(wordEnd)) next = wordEnd;
    if (next === -1) return at;
    at = next;
  }
}

/** WHY read by hand, once, left to right: as one pattern this looked at every blank line from every other, so 10,000 of them took seconds. */
function normalizeCommandForDenyList(command: string): string {
  if (normalized?.command === command) return normalized.text;
  let out = '';
  let copied = 0;
  for (let i = 0; i < command.length; i++) {
    spend(1);
    const leads = /[;&|\n(`]/.test(command[i]);
    if (i > 0 && !leads) continue;
    let start = leads ? i + 1 : i;
    while (start < command.length && /\s/.test(command[start])) { spend(1); start++; }
    let end = start;
    while (end < command.length && !/[\s;&|()`]/.test(command[end])) { spend(1); end++; }
    const word = command.slice(start, end);
    const program = word.slice(Math.max(word.lastIndexOf('/'), word.lastIndexOf('\\')) + 1);
    if (/^(?:git|rm|rmdir|sudo)$/i.test(program) && (end >= command.length || /\s/.test(command[end]))) {
      out += command.slice(copied, start) + program;
      copied = program.toLowerCase() === 'git' ? skipGitOptions(command, end) : end;
      i = copied - 1;
    } else i = Math.max(i, end - 1);
  }
  normalized = { command, text: out + command.slice(copied) };
  return normalized.text;
}
/** The last one read: every rule of the list asks about the same command. */
let normalized: { command: string; text: string } | null = null;

let single: { command: string; lines: string[] } | null = null;
/** The last one read is kept, for the same reason. */
forgetAfterwards(() => { normalized = null; single = null; });
function commandsOf(command: string): string[] {
  if (single?.command !== command) single = { command, lines: singleCommands(command) };
  return single.lines;
}

/** Each one starts a SECOND command, or redirects the first one's output.
 *  subjectMatches compiles '*' to [\s\S]* on purpose — that is what lets the
 *  deny-list's '* rm *' catch 'cd repo && rm -rf x' — which means a trailing '*'
 *  in a GRANT would cross them too.
 *
 *  WHY '&' is listed on its own and not only inside '&&' (2026-09-10 security
 *  review): a single '&' backgrounds the command in front of it and starts the
 *  NEXT one at once, so 'a & b' runs b too — and a grant for 'a*' used to cover
 *  it. '&&' stays in the list for readability; '&' alone would catch it. A lone
 *  TRAILING '&' is not a second command and is exempted below. '\r' is a new
 *  line to PowerShell. */
export const SHELL_OPERATORS: readonly string[] = ['&&', '&', '||', ';', '|', '`', '$(', '>', '<', '\n', '\r'];

/** PowerShell — the Windows fallback when Git Bash is absent (tools/bash.ts
 *  detectShell) — also runs code from INSIDE an argument: `(…)`, `@(…)`, `@{…}`,
 *  and `{…}` script blocks. In bash these are plain characters (or a syntax
 *  error), so they count only when the session's shell is PowerShell; counting
 *  them everywhere would cost `git commit -m "fix (x)"` its grant for nothing. */
export const POWERSHELL_OPERATORS: readonly string[] = ['(', '@', '{'];

/** One '&' at the very end, not part of '&&', '>&' or '|&' — "run this in the
 *  background", with nothing after it. */
const TRAILING_BACKGROUND = /(?<![&>|])&\s*$/;

/** Flags that change WHAT a bounded grant does rather than how it does it.
 *  `git push --delete origin feat/x` matches a rule built for
 *  `git push origin feat/x` — the wildcard sits between them — and deletes the
 *  branch the grant is named after. `--prune` deletes every OTHER branch on the
 *  remote; `--all` and `--mirror` push refs the grant never mentioned; `--force`
 *  and `--hard` destroy history rather than adding to it; `--no-verify` skips the
 *  checks the repo runs before a push, which is a behaviour change hiding inside
 *  what otherwise looks like the same command with one more option. */
export const BOUNDED_RUNG_VETO: readonly string[] = [
  '--delete', '-d', '--prune', '--mirror', '--all',
  '--force', '-f', '--force-with-lease', '--hard', '--no-verify',
];

/** What the decision knows about the session a subject came from. */
export interface MatchContext {
  /** The session's project folder. Only a `folder` edit rule reads it (to turn an absolute file path into a project-relative one). */
  cwd?: string;
  /** The Bash tool is running PowerShell, not bash. */
  powershell?: boolean;
  /** The command is one part of a joined-up line. A download-host rule then does NOT cover a download that follows
   *  links: the same-website guard wraps a whole command, and a part inside a chain cannot be wrapped. */
  chainPart?: boolean;
  /** The two checks the built-in read-only list cannot do from text alone (computed in main by
   *  tools/readonly-guard.ts before deciding). Absent = NOT done = the list does not apply: fail closed. */
  readOnlyChecks?: {
    /** No word in the command leads (by name or by symlink) to a credential file. */
    pathsOk: boolean;
    /** The project's git settings run no programs. Only consulted when the command uses git. */
    gitOk: boolean;
  };
}

/** The ONE function that knows what a whole rule means. `subjectMatches` above is
 *  the primitive; this owns `match` and the safety rules on top of it.
 *
 *  Every decision path must go through here — the engine AND the renderer's
 *  deny-list classifier — or the two will eventually disagree about what a rule
 *  covers, which is the bug the shared location of this file exists to prevent. */
export const ruleMatches = (rule: PermissionRule, subject: string, context: MatchContext = {}): boolean =>
  withinLimit(() => covers(rule, subject, context), () => rule.action !== 'allow'); // too much work to tell: ask

function covers(rule: PermissionRule, subject: string, context: MatchContext): boolean {
  // Exact: byte-for-byte, no regex, no metacharacter interpretation, and
  // case-SENSITIVE — the 'i' flag in subjectMatches is a widening the exact
  // promise cannot afford ('RM -rf /' is not 'rm -rf /' on the platforms Bash
  // runs on). No trimming either: the stored pattern IS the approved command.
  // WHY a saved `bash` covers nothing: it runs whatever the pipe in front of it brings, and that was never what the person said yes to.
  const anyText = () => rule.tool === 'Bash' && rule.action === 'allow' && rule.pattern !== undefined && runsWhatComesIn(subject);
  if (rule.match === 'exact') return rule.pattern !== undefined && subject === rule.pattern && !anyText();
  // The built-in read-only list (shared/safe-readonly-commands.ts). Every condition must hold; any doubt = no match,
  // so the mode's blanket rule asks as before.
  if (rule.match === 'safe-readonly') {
    if (rule.tool !== 'Bash' || rule.action !== 'allow') return false;
    const checks = context.readOnlyChecks;
    if (!checks || !checks.pathsOk) return false;
    const v = readOnlyVerdict(subject, { powershell: context.powershell });
    return v.safe && (!v.usesGit || checks.gitOk);
  }
  // Q-6: "downloads from <website> only". The website is PARSED from the command at decision time (shared/download-host.ts);
  // a glob over the command text could not stop a second address riding along. Same operator rule as wildcard grants:
  // a chained command is never covered here (the engine judges each part of a chain on its own).
  if (rule.match === 'download-host') {
    if (rule.tool !== 'Bash' || rule.action !== 'allow' || context.powershell) return false;
    return downloadHostRuleCovers(rule.pattern, subject, { allowFollowing: !context.chainPart });
  }
  // Q-3: "files in this folder". Secret files, files outside the project and linked-out files never reach a rule
  // (tool-layer path guard runs first), so this only answers "is the file directly in the saved folder".
  if (rule.match === 'folder') {
    if (rule.action !== 'allow' || (rule.tool !== 'Edit' && rule.tool !== 'Write')) return false;
    return folderRuleCovers(rule.pattern, subject, context.cwd);
  }
  // WHY: the always-ask list is plain text, so 'git -C /repo push --force' or '/bin/rm -rf x' slipped past it and ran
  // unasked in Full-auto. Ask rules (never allow rules, which must not widen) also try the command with the program's
  // path and git's leading options removed.
  const isAskBash = rule.tool === 'Bash' && rule.action === 'ask' && rule.pattern !== undefined;
  if (!subjectMatches(subject, rule.pattern)
    && !(isAskBash && (subjectMatches(normalizeCommandForDenyList(subject), rule.pattern)
      // A pattern that starts with a program is also tried on each command in the line (`git add .`, new line, `git   push`). The ones
      // that start with `*` already look everywhere in the text.
      || (!rule.pattern!.startsWith('*') && commandsOf(subject).some((line) => subjectMatches(line, rule.pattern)))))) return false;

  if (anyText()) return false;
  const pattern = rule.pattern;
  // The safety rules narrow WILDCARD BASH GRANTS only:
  //  * action !== 'allow' — the deny-list is 'ask' and MUST keep crossing
  //    operators, or '* rm *' stops catching 'cd x && rm -rf y'.
  //  * no pattern — a tool-wide grant ('*' in Full-auto) is a separate, explicit
  //    choice the Settings screen already flags as broad. Not our business here.
  //  * no wildcard — a literal pattern already matches exactly one string.
  //  * tool !== 'Bash' — every other subject is a path or an id, not a shell line.
  if (rule.action !== 'allow' || rule.tool !== 'Bash' || pattern === undefined) return true;
  if (!pattern.includes('*') && !pattern.includes('?')) return true;

  if (!wildcardGrantCovers(pattern, subject, context)) return false;
  // SAFETY RULE 4 — a stored grant that covers a command able to run ANY code
  // covers nothing (2026-09-10). Checked here, at decision time, so a grant saved
  // before an entry joined CODE_RUNNING_CORPUS (an old "Any node command") stops
  // working instead of keeping its reach; the user is simply asked again. Grants
  // covering the destructive families are NOT voided — see bash-hostile-corpus.ts.
  if (grantRunsAnyCode(pattern)) return false;
  // SAFETY RULE 5 (2026-10-31, audit finding 10) — a wildcard grant never covers
  // the RISKY form of a command. "Any curl command" was meant as downloading, but
  // the same words also matched a curl that uploads; "Any npm install command"
  // also matched packages running their own setup scripts. Checked here, at
  // decision time, so grants saved earlier are narrowed too (they keep covering
  // the safe forms and simply ask for the risky ones). Also refuses commands that
  // start with a variable assignment or contain text the shell fills in later.
  // An EXACT grant returned above and is unaffected: it names one string.
  return riskyVariant(subject, pattern) === null;
}

/** Safety rules 1–3 for a wildcard Bash allow grant: everything ruleMatches
 *  checks except rule 4, which is built from this. bash-grant-shapes uses it to
 *  judge a rung before offering it. */
export function wildcardGrantCovers(pattern: string, subject: string, context: MatchContext = {}): boolean {
  if (!subjectMatches(subject, pattern)) return false;

  // SAFETY RULE 1 — a wildcard grant never covers a second command.
  // Checked against the WHOLE subject, whatever the pattern holds (2026-09-10):
  // it used to skip an operator the pattern itself contained, so `cd src;ls`
  // stored the grant `cd src;ls*`, which then covered `cd src;ls; rm -rf ~`.
  // A single '&' at the very END only backgrounds the command in front of it, so
  // a grant like 'npm run*' still covers 'npm run dev &'.
  const checked = subject.replace(TRAILING_BACKGROUND, '');
  const operators = context.powershell ? [...SHELL_OPERATORS, ...POWERSHELL_OPERATORS] : SHELL_OPERATORS;
  if (operators.some((op) => checked.includes(op))) return false;

  // SAFETY RULE 2 — a wildcard in the MIDDLE never swallows a destructive flag.
  // Text after the wildcard means the rule is naming a bounded target ("pushing
  // to feat/x"); the flags that would unbind it are vetoed. A pattern that ENDS
  // in its wildcard ('npm run*') is honestly open-ended and is exempt.
  const bounded = !/[*?]$/.test(pattern);
  if (bounded) {
    const patternWords = pattern.split(/\s+/);
    for (const raw of subject.split(/\s+/)) {
      const token = raw.split('=')[0]; // --force-with-lease=origin/x
      // WHY: compare whole words. A plain substring test let a branch name like
      // "add-feature" (contains "-f") switch off the force-push veto.
      if (BOUNDED_RUNG_VETO.includes(token) && !patternWords.includes(token)) return false;
    }
  }

  // SAFETY RULE 3 — a wildcard starts and ends on a word boundary (2026-09-10).
  // Without it "Always allow running x.mjs" (`node x.mjs*`) also covered
  // `node x.mjs_evil`, a different file, and `npx prettier*` covered the package
  // `prettier-evil`. What a '*' matched must be empty, or be separated by
  // whitespace from the literal text on each side of it.
  return wildcardsOnWordBoundaries(pattern, subject);
}

function wildcardsOnWordBoundaries(pattern: string, subject: string): boolean {
  const literals = pattern.split('*');
  const parts = wildcardParts(pattern, subject);
  return parts !== null && parts.every((matched, i) => {
    const before = literals[i];
    const after = literals[i + 1];
    return matched === '' || ((before === '' || /\s$/.test(before) || /^\s/.test(matched)) && (after === '' || /^\s/.test(after) || /\s$/.test(matched)));
  });
}

const hostileVerdicts = new Map<string, boolean>();
const anyCodeVerdicts = new Map<string, boolean>();

/** Whether a wildcard Bash grant pattern covers any HOSTILE_CORPUS command, by
 *  rules 1–3 with bash's operators (the corpus is written for bash). What
 *  bash-grant-shapes asks before OFFERING a rung. Cached per pattern. */
export function grantAdmitsHostile(pattern: string): boolean {
  let verdict = hostileVerdicts.get(pattern);
  if (verdict === undefined) {
    verdict = HOSTILE_CORPUS.some((hostile) => wildcardGrantCovers(pattern, hostile));
    hostileVerdicts.set(pattern, verdict);
  }
  return verdict;
}

/** Whether a wildcard Bash grant pattern covers a command that runs ANY code
 *  (CODE_RUNNING_CORPUS) — safety rule 4. Cached per pattern like the above. */
export function grantRunsAnyCode(pattern: string): boolean {
  let verdict = anyCodeVerdicts.get(pattern);
  if (verdict === undefined) {
    verdict = CODE_RUNNING_CORPUS.some((command) => wildcardGrantCovers(pattern, command));
    anyCodeVerdicts.set(pattern, verdict);
  }
  return verdict;
}
