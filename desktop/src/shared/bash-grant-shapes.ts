// The grant options offered when the user picks "Always allow" on a Bash command.
//
// In shared/ so the sentence the user reads and the rule the engine stores come from ONE function; two
// derivations would drift into a grant wider than its sentence.
import { runsWhatComesIn } from './shell-words';
import { DESTRUCTIVE_DENY_LIST, sameRule } from './permission-types';
import type { PermissionRule } from './permission-types';
import { grantAdmitsHostile, ruleMatches } from './subject-glob';
import { spend, withinLimit } from './work-limit';
import { EXACT_ONLY_REASON, riskyVariant, safeFamilyOf, type SafeFamily } from './bash-risky-variants';
import { splitChain, plainCdTarget } from './bash-chain';
import { downloadHostPattern, downloadHostVerdict } from './download-host';
import { readOnlyVerdict } from './safe-readonly-commands';

/** 'folder' is an EDIT choice ("files in this folder", shared/edit-grants.ts); bashGrantOptions never produces it. */
export type GrantScope = 'exact' | 'wide' | 'folder';

export interface GrantOption {
  scope: GrantScope;
  /** Exactly what gets persisted. The renderer never constructs this — it sends
   *  the `scope` selector and the main process re-derives from the tool call. */
  rule: PermissionRule;
  /** Only on a joined-up command's "each part on its own" choice: one saved rule per part that needs one
   *  (`rule` is the first). The renderer never reads it; main stores them all. */
  rules?: PermissionRule[];
  /** The same parts in plain words, listed on the card under the choice. */
  parts?: string[];
  /** Plain-English label. MUST NOT contain '*' or '?' — this string is rendered
   *  in the confirm and in Settings, on a screen written for people who have
   *  never seen a glob. */
  label: string;
  /** What this grant will NOT cover, in the user's words, shown under the choice.
   *  LOAD-BEARING: a later re-ask is not explained, so this is the only warning. Do not trim it for space. */
  limits: string;
}

// The default limits sentence; a shape may override it with one naming what it scoped to.
const GENERIC_LIMITS =
  "Doesn't cover this command chained onto another one, or run with different options.";

// Commands a wide rung must never admit, one per destructive deny-list family (pinned by a test).
//
// WHY: isDenyListed() only judges the command in front of the user, but the rung covers untested ones
// (`git --no-pager log` derives `git*`, which would cover reset --hard and, stored, OUTRANK the deny-list).
// A plain `git push origin master` is deliberately not in it: the user may grant that.
// The list lives in bash-hostile-corpus.ts because subject-glob.ts reads it too and cannot import this module.
export { HOSTILE_CORPUS } from './bash-hostile-corpus';

/** A stored Bash pattern back as the sentence the confirm showed, or null when this module did not produce it.
 *  Lives beside bashGrantOptions so the two directions agree (round-trip test). */
export function describeBashPattern(pattern: string): string | null {
  const push = /^git push\*(\S+) (.+)$/.exec(pattern);
  if (push) return `Pushing to ${refDestination(push[2])}`;
  // A script-run rung (`node scripts/x.mjs*`) reads as the file it runs, decided by the same scriptIndex as the
  // offer, so a `node*` grant with no file still reads "Any node command".
  if (/^[^*?]+\*$/.test(pattern)) {
    const tokens = pattern.slice(0, -1).split(' ');
    const i = scriptIndex(tokens);
    if (i >= 0 && i === tokens.length - 1) return `Running ${tokens[i]}`;
  }
  // A split program's wide grant (including a stored `curl*`) reads as what it covers, not "Any curl command".
  const fetch = /^(curl|wget)\*$/.exec(pattern);
  if (fetch) return `Downloading with ${fetch[1]} (any website)`;
  const install = /^(npm|pnpm|yarn|bun|cnpm) (\S+)\*$/.exec(pattern);
  if (install && safeFamilyOf(`${install[1]} ${install[2]}`)) return `Installing with ${install[1]}, without package setup scripts`;
  const pip = /^(pip3?) (\S+)\*$/.exec(pattern);
  if (pip && safeFamilyOf(`${pip[1]} ${pip[2]}`)) return `Installing ready-made packages with ${pip[1]}`;
  const generic = /^([^*?]+?)\*$/.exec(pattern);
  if (generic) return `Any ${generic[1].trim()} command`;
  return null;
}

/** A saved Bash rule in plain words, covering the rule kinds this module and download-host produce. Null = not ours. */
export function describeBashRule(rule: PermissionRule): string | null {
  if (rule.pattern === undefined) return null;
  if (rule.match === 'download-host') {
    const m = /^(curl|wget) (\S+)$/.exec(rule.pattern);
    return m ? `Downloading from ${m[2]} only` : null;
  }
  return rule.match === 'glob' ? describeBashPattern(rule.pattern) : null;
}

interface CommandShape {
  /** Matched against `${program} ${subcommand}`. */
  key: string;
  /** False → NO "Always allow", not even exact. Only for a command whose text does not say what it acts on
   *  because that resolves when it RUNS (bare `git push`). Merely complex commands keep their exact rung. */
  rememberable(tokens: string[]): boolean;
  /** Why nothing may be remembered, shown on the card instead of "Always allow". Shape-specific on purpose. */
  noGrantNote: string;
  /** The scoped wide rung, or null for "exact only". Never fall back to the generic rung: a shape exists
   *  because the generic one is too wide, so falling back grants MORE. */
  scope(tokens: string[]): { pattern: string; label: string; limits: string } | null;
}

/** `git push` positionals (remote and refspecs), flags removed. A `--opt value` form leaves `value` looking
 *  positional, so the branch rung is produced only at exactly two positionals. */
function pushPositionals(tokens: string[]): string[] {
  return tokens.slice(2).filter((t) => !t.startsWith('-'));
}

/** The branch a refspec ends up writing to, ignoring decoration. `HEAD:feat/x`
 *  and `+feat/x` and `:feat/x` all end at feat/x. */
function refDestination(refspec: string): string {
  const afterColon = refspec.includes(':')
    ? refspec.slice(refspec.indexOf(':') + 1)
    : refspec.replace(/^\+/, '');
  return afterColon.replace(/^refs\/heads\//i, '');
}

/** Does the command TEXT fix where this ref goes? `HEAD` and `@` resolve at run time, so nothing about them
 *  can be remembered. */
function namesItsTarget(refspec: string): boolean {
  const dest = refDestination(refspec);
  return dest.length > 0 && !/^(HEAD|@)$/i.test(dest);
}

const COMMAND_SHAPES: CommandShape[] = [
  {
    key: 'git push',
    noGrantNote:
      "Nothing to remember here — this pushes whichever branch is checked out at the time, so next time it could be a different one.",
    // A bare `git push` (also `git push origin`, `origin HEAD`) pushes whatever is checked out AT RUN TIME, so a
    // grant made on a feature branch could later push master: allow-once only. Anything that names its targets
    // is remembered, at least exactly.
    rememberable: (tokens) => {
      const pos = pushPositionals(tokens);
      return pos.length >= 2 && pos.slice(1).every(namesItsTarget);
    },
    scope: (tokens) => {
      const pos = pushPositionals(tokens);
      // Exactly one remote + one refspec; three or more cannot be bounded to one branch.
      if (pos.length !== 2) return null;
      const [remote, refspec] = pos;
      // '*' or '?' would become a WILDCARD in the stored pattern; git forbids both in refs, so refuse to widen.
      if (/[*?]/.test(remote) || /[*?]/.test(refspec)) return null;
      // '+feat/x' force-pushes and ':feat/x' DELETES the branch: exact only.
      if (refspec.startsWith('+') || refspec.startsWith(':')) return null;
      // WHY the remote is in the pattern: `git push*feat/x` also matches `git push origin master feat/x`, which
      // pushes master too (git takes any number of refspecs). Pinning the preceding token bounds it to one ref.
      // The text after the wildcard also makes safety rule 2 keep --delete / --prune / --force out.
      return {
        pattern: `git push*${remote} ${refspec}`,
        label: `Always allow pushing to ${refDestination(refspec)}`,
        // Names what safety rule 2 keeps out of this grant; the generic sentence would not say branch deletion.
        limits: "Doesn't cover deleting or force-pushing the branch, or this command chained onto another one.",
      };
    },
  },
];

/** Whitespace split that keeps quoted runs together. */
function tokenize(command: string): string[] {
  return command.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
}

/** Plausibly a subcommand, not a flag, path or quoted argument (`echo "hi there"` must not derive a rung for it). */
function isSubcommand(token: string | undefined): boolean {
  // '=': `env FOO=1 ls` is an assignment; as a subcommand it derived `env FOO=1*`, covering any program.
  return !!token && !token.startsWith('-') && !/^["']/.test(token) && !/[/\\.=]/.test(token);
}

/** `program sub` when the second token is a verb, else `program`. */
function shapeKey(tokens: string[]): string {
  return isSubcommand(tokens[1]) ? `${tokens[0]} ${tokens[1]}` : tokens[0];
}

function isDenyListed(command: string): boolean {
  return DESTRUCTIVE_DENY_LIST.some((r) => ruleMatches(r, command));
}

function wideRule(pattern: string): PermissionRule {
  return { tool: 'Bash', pattern, action: 'allow', match: 'glob' };
}

// What a split program's wide choice says it grants: the grant is only honoured for the safe form (SAFETY RULE 5,
// subject-glob.ts), so the label must name that form, never "any".
const SAFE_FAMILY_COPY: Record<SafeFamily, (program: string) => { label: string; limits: string }> = {
  download: (program) => ({
    label: `Always allow downloading with ${program}`,
    limits: "Doesn't cover sending data or files out, or this command chained onto another one.",
  }),
  'node-install': (program) => ({
    label: `Always allow installing with ${program}, without running package setup scripts`,
    limits: "Doesn't cover installs that let packages run their own setup scripts, or this command chained onto another one.",
  }),
  'pip-install': (program) => ({
    label: `Always allow installing ready-made packages with ${program}`,
    limits: "Doesn't cover packages that need building first, or this command chained onto another one.",
  }),
};

function deriveWide(command: string, tokens: string[]): GrantOption | null {
  // WHY first: a RISKY form (upload, install scripts, variable set first, text filled in later) is exact-only. The
  // engine refuses any wide rung for it (SAFETY RULE 5), so offering one saves a grant that never fires.
  if (riskyVariant(command) !== null) return null;
  const key = shapeKey(tokens);
  const shape = COMMAND_SHAPES.find((s) => s.key === key);
  if (shape) {
    const scoped = shape.scope(tokens);
    return scoped
      ? { scope: 'wide', rule: wideRule(scoped.pattern), label: scoped.label, limits: scoped.limits }
      : null;
  }

  // A deny-listed family with no shape row gets no widening: for rm / sudo / format / reset --hard the varying
  // part IS the dangerous part.
  if (isDenyListed(command)) return null;

  // A script run gets a rung bound to that file (SCRIPT_RUNNERS). `python -c` / `node -e` fall to the generic rung,
  // which postcondition 2 refuses. Programs that run code handed to them get none (NO_WIDE_RUNG).
  if (NO_WIDE_RUNG.has(tokens[0]) || NO_WIDE_RUNG.has(key)) return null;

  const run = scriptRunScope(tokens);
  if (run) return { scope: 'wide', rule: wideRule(run.pattern), label: run.label, limits: run.limits };

  const family = safeFamilyOf(command);
  // A plain download is remembered for ONE website. Whatever the parser will not vouch for is exact-only:
  // return null, never an "any download" rung.
  if (family?.family === 'download') {
    const v = downloadHostVerdict(command);
    if (!v || !v.ok) return null;
    return {
      scope: 'wide',
      rule: { tool: 'Bash', pattern: downloadHostPattern(v.program, v.host), action: 'allow', match: 'download-host' },
      label: `Always allow downloads from ${v.host} only`,
      // A link-following download is safe only because main/harness/download-guard.ts keeps every hop on this website.
      limits: v.followsRedirects
        // Kept short so it fits the card; the stop itself explains a cross-site link.
        ? `Links it follows must stay on ${v.host}. Doesn't cover sending files out, or joined-up commands.`
        : "Doesn't cover other websites, following redirects, sending data or files out, or this command chained onto another one.",
    };
  }
  if (family) {
    const copy = SAFE_FAMILY_COPY[family.family](family.program);
    return { scope: 'wide', rule: wideRule(`${key}*`), label: copy.label, limits: copy.limits };
  }
  return { scope: 'wide', rule: wideRule(`${key}*`), label: `Any ${key} command`, limits: GENERIC_LIMITS };
}

/** Programs that run a FILE of code: `python build.py`, `node scripts/x.mjs`.
 *
 *  WHY: their generic rung ("Any python command") also covers `python -c …`, so HOSTILE_CORPUS
 *  refuses it. So a script run is offered a rung bound to that one file instead; it trusts whatever the file
 *  contains when it runs, like approving the run itself.
 *
 *  Not here: `tsx`/`ts-node` (a bare word may be a verb such as `watch`, and both take `-e`) and Windows
 *  PowerShell 5.1's `powershell`, which reads its first bare argument as a COMMAND (`pwsh` reads it as a file). */
const SCRIPT_RUNNERS = new Set([
  'python', 'python3', 'py', 'node', 'bun', 'deno',
  'bash', 'sh', 'zsh', 'perl', 'ruby', 'pwsh',
]);

/** Programs, or `program subcommand` keys, never offered a wide rung.
 *
 *  WHY: each runs code, or another program, handed to it in its arguments (`sed`'s `e`, `tar --to-command`,
 *  `rg --pre`, `timeout 10 <program>`), so "Any sed command" would mean "any command". HOSTILE_CORPUS alone
 *  cannot catch these when offering (`timeout 10*` is not the corpus's `timeout 5 …`). The exact rung is still
 *  offered. A block-list, not an allow-list, so ordinary programs keep "Any … command". Package runners bound to
 *  a named package (`npx prettier*`) stay widenable: safety rule 3 keeps them off other packages. */
const NO_WIDE_RUNG: ReadonlySet<string> = new Set([
  // Interpreters that take code as an argument (script runs have their own rung).
  'tsx', 'ts-node', 'powershell', 'cmd', 'awk', 'gawk',
  // Launchers: the next word is itself a program.
  'find', 'xargs', 'env', 'eval', 'exec', 'command', 'nohup', 'nice', 'time', 'watch', 'timeout',
  'doas', 'su', 'ssh', 'script', 'strace', 'setsid', 'stdbuf', 'parallel',
  'npm exec', 'npm x', 'pnpm dlx', 'pnpm exec', 'yarn dlx', 'yarn exec', 'bun x', 'uv run',
  'docker run', 'docker exec',
  // Everyday tools with an option that runs a command.
  'sed', 'tar', 'sort', 'rg', 'git grep', 'sqlite3', 'rsync', 'zip',
]);

/** `python -m <module>` is widened only for modules whose arguments are options, never code
 *  (`python -m timeit "<code>"` and `python -m pdb` run what they are handed). */
const PYTHON_MODULE_RUNGS: ReadonlySet<string> = new Set([
  'pytest', 'unittest', 'mypy', 'black', 'ruff', 'flake8', 'pylint', 'isort', 'venv', 'build',
]);

/** bun and deno take verbs of their own (`bun test`, `deno fmt`), so a bare word
 *  after them is a subcommand, not a file: only `run <file>` or a path-shaped
 *  token is a script. */
const SUBCOMMAND_RUNNERS = new Set(['bun', 'deno']);

const SCRIPT_LIMITS = "Doesn't cover other files, or this command chained onto another one.";

/** Where the script sits in a runner command, or -1 when the command is not "run
 *  this file" — a flag first (`-c`, `-e`), or a name that is quoted or carries a
 *  '*'/'?' (which would become a wildcard in the stored pattern). Shared by the
 *  offer and by describeBashPattern so the two directions cannot disagree. */
function scriptIndex(tokens: string[]): number {
  if (!SCRIPT_RUNNERS.has(tokens[0])) return -1;
  let i = 1;
  if (SUBCOMMAND_RUNNERS.has(tokens[0])) {
    if (tokens[1] === 'run') i = 2;
    else if (!/[/\\.]/.test(tokens[1] ?? '')) return -1;
  }
  const script = tokens[i];
  if (!script || script.startsWith('-') || /^["']/.test(script) || /[*?]/.test(script)) return -1;
  return i;
}

function scriptRunScope(tokens: string[]): { pattern: string; label: string; limits: string } | null {
  const [program, flag, module] = tokens;
  // `python -m pytest` can be bounded like a subcommand, for PYTHON_MODULE_RUNGS only.
  if (/^(python3?|py)$/.test(program) && flag === '-m' && PYTHON_MODULE_RUNGS.has(module ?? '')) {
    return { pattern: `${program} -m ${module}*`, label: `Any ${program} -m ${module} command`, limits: GENERIC_LIMITS };
  }
  const i = scriptIndex(tokens);
  if (i < 0) return null;
  return {
    pattern: `${tokens.slice(0, i + 1).join(' ')}*`,
    label: `Always allow running ${tokens[i]}`,
    limits: SCRIPT_LIMITS,
  };
}

/** Why this command may not be remembered at any width, in the user's words —
 *  or null if it can be. The card shows this in place of the missing button, so
 *  a vanished "Always allow" reads as a decision rather than a bug. */
export function bashNoGrantNote(command: string): string | null {
  const tokens = tokenize(command);
  if (tokens.length === 0) return null;
  if (runsWhatComesIn(command)) return 'Nothing to remember here — this runs any text it is given, so next time it could do something else.';
  const shape = COMMAND_SHAPES.find((s) => s.key === shapeKey(tokens));
  return shape && !shape.rememberable(tokens) ? shape.noGrantNote : null;
}

/** Grant options for a Bash command, narrowest first.
 *
 *  An EMPTY array means no "Always allow" may be offered at all — the caller must
 *  suppress the button, not fall back to something. */
export const bashGrantOptions = (command: string, opts: { chains?: boolean; sites?: boolean } = {}): GrantOption[] =>
  // `sites` false = the shell is PowerShell, where a saved "this website only" never applies
  // (subject-glob.ts), so offering it would only bring the same card back (card #66).
  withinLimit(() => grantOptions(command, opts).filter((o) => opts.sites !== false || o.rule.match !== 'download-host'), () => []);

function grantOptions(command: string, opts: { chains?: boolean }): GrantOption[] {
  spend(command.length);
  const tokens = tokenize(command);
  if (tokens.length === 0) return [];

  // A joined-up command is offered word for word, or each part on its own. `chains: false`: where the engine will
  // not split it (PowerShell, unknown shell), per-part rules would never fire.
  const chain = splitChain(command);
  if (chain) return chainGrantOptions(command, opts.chains === false ? [] : chain);

  const shape = COMMAND_SHAPES.find((s) => s.key === shapeKey(tokens));
  if ((shape && !shape.rememberable(tokens)) || runsWhatComesIn(command)) return [];

  // Stored VERBATIM, never trimmed: the engine matches args.command unchanged.
  const options: GrantOption[] = [
    {
      scope: 'exact',
      rule: { tool: 'Bash', pattern: command, action: 'allow', match: 'exact' },
      label: command,
      // A risky command says why nothing wider is offered.
      limits: ((r) => (r ? EXACT_ONLY_REASON[r] : downloadExactReason(command) ?? GENERIC_LIMITS))(riskyVariant(command)),
    },
  ];
  const wide = deriveWide(command, tokens);
  if (wide) options.push(wide);

  const offered = options.filter((o) => {
    // POSTCONDITION 1: never offer a rung that cannot cover the command in front of the user (`npm run build > log.txt`
    // would be refused by safety rule 1, so the saved grant would ask again with no explanation).
    if (!ruleMatches(o.rule, command)) return false;
    // POSTCONDITION 2: never offer a rung that admits a known-destructive command. An exact rung is exempt.
    if (o.scope === 'exact') return true;
    // grantAdmitsHostile, not ruleMatches: ruleMatches VOIDS a hostile grant (rule 4), so it would say no.
    return !grantAdmitsHostile(o.rule.pattern!);
  });

  // A SHAPED rung's exact twin differs only by options whose effect the user cannot see (-u, -q), so offering both
  // would show two sentences meaning the same thing and two identical Settings rows. The GENERIC rung is not
  // collapsed: "only this command" vs "any npm run command" is a real difference in trust.
  if (shape && offered.some((o) => o.scope === 'wide')) {
    return offered.filter((o) => o.scope === 'wide');
  }
  return offered;
}

/** Why a plain download has no "this website only" choice — shown under its single, word-for-word choice. */
function downloadExactReason(command: string): string | null {
  const v = downloadHostVerdict(command);
  if (!v || v.ok) return null;
  return v.reason === 'redirects'
    ? 'Only this exact command is remembered, because its links to other websites could not be limited.'
    : 'Only this exact command is remembered, because the website could not be read plainly from it.';
}

/** The choices for a joined-up command: the whole line word for word; plus, when every part can be remembered,
 *  "each part on its own". No rule is needed for a plain `cd` below the project or a built-in look-only command;
 *  one unrememberable part (a push naming no branch) removes the per-part choice. */
function chainGrantOptions(command: string, parts: string[]): GrantOption[] {
  // No parts to offer (the engine will not honour them here): just the whole line, word for word.
  const exact: GrantOption = {
    scope: 'exact',
    rule: { tool: 'Bash', pattern: command, action: 'allow', match: 'exact' },
    label: command,
    limits: GENERIC_LIMITS,
  };
  const rules: PermissionRule[] = [];
  const sentences: string[] = [];
  for (const part of parts) {
    if (plainCdTarget(part) !== null) continue;
    if (readOnlyVerdict(part).safe) continue;
    const options = bashGrantOptions(part);
    if (options.length === 0) return [exact]; // a part that can never be remembered (bare `git push`) blocks the choice
    // A `cd` that leaves the project is never widened to "any cd command".
    const pick = /^cd(\s|$)/.test(part) ? options[0] : options.find((o) => o.scope === 'wide') ?? options[0];
    if (rules.some((r) => sameRule(r, pick.rule))) continue;
    rules.push(pick.rule);
    sentences.push(pick.scope === 'wide' ? describeBashRule(pick.rule) ?? pick.label : `Exactly: ${part}`);
  }
  if (rules.length === 0) return [exact];
  return [
    exact,
    {
      scope: 'wide',
      rule: rules[0],
      rules,
      parts: sentences,
      label: 'Each part on its own',
      limits: "Deleting, uploading and installs with setup scripts are remembered word for word. Doesn't cover other commands, or these with different options.",
    },
  ];
}
