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

/** Escape a literal run of a pattern for a RegExp, keeping `?` as one character. */
function globLiteral(text: string): string {
  return text
    .replace(/[.+^${}()|[\]\\]/g, '\\$&') // escape regex chars EXCEPT * and ?
    .replace(/\?/g, '.');
}

export function subjectMatches(subject: string, pattern?: string): boolean {
  if (pattern === undefined) return true;
  const rx = new RegExp('^' + pattern.split('*').map(globLiteral).join('[\\s\\S]*') + '$', 'i');
  return rx.test(subject);
}

/** The command as the shell would run it, with the two spellings that hide a program from a plain-text pattern removed:
 *  a directory in front of the program ('/usr/bin/git', '/bin/rm') and git's own options before its subcommand
 *  ('git -C /repo push', 'git --no-pager push'). Only a word in COMMAND position (start of the line or right after
 *  ; & | ( ` $( or a new line) is touched, so 'git commit -m "fix push bug"', 'git log -- push.ts' and
 *  'cat docs/rm x' come out unchanged. */
const GIT_OPTION = String.raw`(?:-[Cc]|--git-dir|--work-tree|--namespace)\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+)|--[A-Za-z][\w-]*(?:=(?:"[^"]*"|'[^']*'|[^\s;&|]*))?|-[pP]`;
const COMMAND_HEAD = new RegExp(
  String.raw`(^|[;&|\n(\`]|\$\()(\s*)(?:[^\s;&|()\`]*[\\/])?(git|rm|rmdir|sudo)((?:\s+(?:${GIT_OPTION}))*)(?=\s|$)`,
  'gi',
);
export function normalizeCommandForDenyList(command: string): string {
  return command.replace(COMMAND_HEAD, (_m, lead: string, ws: string, prog: string, opts: string) =>
    // Git's leading options are dropped; for any other program there are none to drop (the group only captures after git).
    lead + ws + prog + (prog.toLowerCase() === 'git' ? '' : opts));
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
export function ruleMatches(rule: PermissionRule, subject: string, context: MatchContext = {}): boolean {
  // Exact: byte-for-byte, no regex, no metacharacter interpretation, and
  // case-SENSITIVE — the 'i' flag in subjectMatches is a widening the exact
  // promise cannot afford ('RM -rf /' is not 'rm -rf /' on the platforms Bash
  // runs on). No trimming either: the stored pattern IS the approved command.
  if (rule.match === 'exact') return rule.pattern !== undefined && subject === rule.pattern;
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
    && !(isAskBash && subjectMatches(normalizeCommandForDenyList(subject), rule.pattern))) return false;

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
  if (literals.length === 1) return true;
  const match = new RegExp('^' + literals.map(globLiteral).join('([\\s\\S]*)') + '$', 'i').exec(subject);
  if (!match) return false;
  for (let i = 1; i < match.length; i++) {
    const matched = match[i];
    if (matched === '') continue;
    const before = literals[i - 1];
    const after = literals[i];
    if (before !== '' && !/\s$/.test(before) && !/^\s/.test(matched)) return false;
    if (after !== '' && !/^\s/.test(after) && !/\s$/.test(matched)) return false;
  }
  return true;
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
