// Every permission check runs on the app's main thread before a card is drawn, on text an assistant wrote. If one takes minutes, every chat
// and window stops and nobody can decline the command. These tests count the characters the checks look at (`cost.steps`), never time.
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { wildcardMatches, wildcardParts } from '../src/shared/wildcard-match';
import { cost, WORK_LIMIT } from '../src/shared/work-limit';
import { ruleMatches, subjectMatches } from '../src/shared/subject-glob';
import { bashGrantOptions } from '../src/shared/bash-grant-shapes';
import { DESTRUCTIVE_DENY_LIST } from '../src/shared/permission-types';
import { adminCommandVerdict, visibleSudoLines } from '../src/main/harness/tools/admin-command';
import { destructiveRmVerdict } from '../src/main/harness/tools/rm-target';
import { secretPathVerdict } from '../src/main/harness/tools/bash-secret-paths';
import { protectedConfigStop } from '../src/main/harness/tools/protected-config-bash';
import { mentionsProtectedConfig } from '../src/main/harness/tools/protected-config';
import { MAX_COMMAND, tokenize } from '../src/shared/shell-words';
import { shouldAutoApprove } from '../src/main/permission-auto-approve';
import { PERMISSION_OVERRIDES_DEFAULT } from '../src/shared/types';
import { judgeCommand } from '../src/main/harness/tools/command-judgement';
import { decidePermission } from '../src/main/harness/permission-engine';
import { splitChain } from '../src/shared/bash-chain';
import { readOnlyVerdict } from '../src/shared/safe-readonly-commands';
import { agyGrantOptions } from '../src/shared/agy-grant-options';
import { fileGlobMatcher } from '../src/main/harness/tools/file-glob';

const cwd = path.join(os.tmpdir(), 'permission-cost-proj');
const where = { cwd, home: os.homedir() };
const CHECKS: Record<string, (command: string) => unknown> = {
  'admin commands': (c) => [adminCommandVerdict(c), visibleSudoLines(c)],
  'removals': (c) => destructiveRmVerdict(c, where),
  'secret files': (c) => secretPathVerdict(c, where),
  'saved permissions': (c) => protectedConfigStop('Bash', c, cwd, true),
  'the always-asks list': (c) => DESTRUCTIVE_DENY_LIST.some((rule) => ruleMatches(rule, c)),
  'the Always allow choices': (c) => bashGrantOptions(c),
};
/** [name, the command at size n] */
const CRAFTED: Array<[string, (n: number) => string]> = [
  ['stars in a name', (n) => `cat .env${'*'.repeat(n)}zq`],
  ['letters between stars', (n) => `cat .${'*e'.repeat(n)}zq`],
  ['stars in a find name', (n) => `find . -name '${'*a'.repeat(n)}zq' -exec cat {} +`],
  ['sets', (n) => `cat .${'[a-z]*'.repeat(n)}zq`],
  ['commands inside commands', (n) => '$('.repeat(n)],
  ['eval of eval', (n) => `${'eval '.repeat(n)}x`],
  ['find that runs find', (n) => `${'find . -exec '.repeat(n)}x`],
  ['blank lines', (n) => `ls${'\n'.repeat(n)}x`],
  ['open braces', (n) => `ls ${'{'.repeat(n)}`],
  ['braces, then commas', (n) => `ls ${'{'.repeat(n)}${','.repeat(n)}`],
  ['lists side by side', (n) => `ls ${'{a,b}'.repeat(n)}`],
  ['lists in separate words', (n) => `ls ${'{1..60} '.repeat(n)}`],
  ['slashes', (n) => `rm -rf ~${'/'.repeat(n)}`],
  ['variables', (n) => `rm -rf ${'$a'.repeat(n)}/x`],
  ['redirects', (n) => '>$a '.repeat(n)],
  ['redirect signs', (n) => `cat ${'<'.repeat(n)}`],
  ['folders', (n) => 'cd a/'.repeat(n)],
  ['texts piped into a shell', (n) => 'echo ls | bash; '.repeat(n)],
  ['one long text piped into a shell', (n) => `echo "${'ls; '.repeat(n)}" | bash`],
  ['a format repeated for every word', (n) => `printf '${'a'.repeat(n)}%s' ${'b '.repeat(n)} | bash`],
  ['shells that start shells', (n) => `echo ls | ${'bash -c '.repeat(n)}bash`],
  ['shells in a pipe', (n) => `echo ls ${'| bash '.repeat(n)}`],
  ['texts that are never ended', (n) => 'cat <<E\n'.repeat(n)],
  ['commands in a text', (n) => `cat <<E\n${'$(ls) `ls` '.repeat(n)}\nE`],
  ['here-documents on one line', (n) => `cat ${'<<A '.repeat(n)}\n${'x\nA\n'.repeat(n)}ls`],
  ['here-documents never ended, one per line', (n) => `${'cat <<A\n'.repeat(n)}ls`],
  ['cases never ended', (n) => `${'case x in '.repeat(n)}\nls`],
  ['subscripts never closed', (n) => `${'a[1<<2 '.repeat(n)}\nls`],
  ['interpreters that name interpreters', (n) => 'python3 -c '.repeat(n)],
  ['launchers that start launchers', (n) => `${'setsid uv run '.repeat(n)}x`],
  ['env that splits env', (n) => `${'env -S '.repeat(n)}x`],
  ['sums that look like texts', (n) => `${'x=$((1<<n))\n'.repeat(n)}ls`],
  ['strings that look like texts', (n) => `${'echo "<<n\n"\n'.repeat(n)}ls`],
  ['quotes and brackets never closed', (n) => `ls ${'"$( '.repeat(n)}\nls`],
  ['apostrophes in comments', (n) => `${"ls $(a # it's\n)\n".repeat(n)}ls`],
  ['lists of lists', (n) => `source <(${'ls; '.repeat(n)}`],
  ['open quotes before a text', (n) => `ls ${'"a\n'.repeat(n)} <<E`],
];
/** Shapes for the limit on the whole judgement only: several grow with the length of the folder names they build. */
const LONGER: typeof CRAFTED = [
  ...CRAFTED,
  // Found by the review of the first fix: each freed one check and left another, up to two minutes for one command.
  ['letters in a find set', (n) => `find . -path '*[${'q'.repeat(n)}]*é'`],
  ['letters in a nested find set', (n) => `${'find . -exec '.repeat(14)}find . -path '*[${'q'.repeat(n)}]*é' {a,b} | xargs cat`],
  ['nested find paths', (n) => `${'find . -exec '.repeat(14)}find . ${'-path "*a*/b?*" '.repeat(n)}`],
  ['letters in a set', (n) => `cat ~/.*[${'q'.repeat(n)}]*[!q]*`],
  ['short scripts', (n) => "eval 'ls a'; ".repeat(n)],
  ['cd after cd', (n) => 'cd a; '.repeat(n)],
  ['cd with a wildcard', (n) => 'cd ~/.c*; '.repeat(n)],
  ['names in a folder deep down that does not exist', (n) => `cd ${'a/'.repeat(1900)}; tee ${Array.from({ length: n }, (_, i) => `n${i}`).join(' ')}`],
  ['find by wildcard', (n) => `/b/fin? . ${'-exec /b/fin? . '.repeat(n)}`],
];

/** The characters looked at by one check. The command is made unique so no check can answer from its last one. */
let unique = 0;
function stepsOf(check: (command: string) => unknown, command: string): number {
  const before = cost.steps;
  check(`${command} #${unique++}`);
  return cost.steps - before;
}

describe('no command makes a permission check slow', () => {
  // WHY twice the size and not a fixed number: before, two more stars took four times as long, and twice the blank lines four times.
  for (const [name, check] of Object.entries(CHECKS)) {
    it.each(CRAFTED)(`${name}: twice as many %s is about twice the work`, (_shape, make) => {
      const [one, two] = [stepsOf(check, make(600)), stepsOf(check, make(1200))];
      if (two < WORK_LIMIT) expect(two).toBeLessThanOrEqual(2.6 * one + 5000); // past the limit the work stops: see below
    });
  }

  it('cutting a command into words is quick by itself, also where no limit stops it (agy/grants.ts)', () => {
    const steps = (text: string) => { const before = cost.steps; tokenize(text, true); return cost.steps - before; };
    for (const piece of ['eval ', 'bash -c ', 'ssh h ', "echo ls | eval ", 'cat <<E | eval ']) expect(steps(`${piece.repeat(18)}x`), piece).toBeLessThan(200_000);
  });

  it('a saved rule with many stars is matched in one pass', () => {
    const steps = (n: number) => { const before = cost.steps; wildcardMatches(`ls ${'a*'.repeat(n)}b`, `ls ${'a'.repeat(4 * n)}`); return cost.steps - before; };
    expect(steps(400)).toBeLessThanOrEqual(2.2 * steps(200));
  });

  it('one path that names the settings folder over and over is read once', () => {
    expect(mentionsProtectedConfig('.youcoded/sessions/'.repeat(5000))).toBe(false);
    expect(mentionsProtectedConfig(`${'.youcoded/sessions/'.repeat(5000)}..`)).toBe(true);
  });
});

/** Everything the app works out about one Bash command before a card is drawn, as harness-session.ts and the host do it. */
function judgeAll(command: string) {
  const judged = judgeCommand(command, where);
  const layers = { presetRules: [], modeRules: [{ tool: '*', action: 'allow' as const }], denyList: DESTRUCTIVE_DENY_LIST, rememberedRules: [] };
  const decision = decidePermission('Bash', command, layers, { cwd }, judged.work);
  for (const part of splitChain(command, judged.work) ?? []) decidePermission('Bash', part, layers, { cwd }, judged.work);
  readOnlyVerdict(command, {}, judged.work);
  return { judged, decision };
}
/** What one command cost, and the answer it must get when that was everything it may. */
function costOf(command: string): number {
  const before = cost.steps;
  const { judged } = judgeAll(command);
  const used = cost.steps - before;
  if (judged.work.used >= WORK_LIMIT && judged.admin?.kind !== 'refuse') {
    expect(judged.floor, command.slice(0, 80)).toBeDefined();
    if (judged.floor !== 'protected-config-check') expect(judged.floor, command.slice(0, 80)).toMatch(/^(?:secret|removal|protected)/); // found before the work ran out: as strong, and nothing is remembered either
  }
  return used;
}
/** A single step of work may be one pass over the command, so a judgement can end a little past its limit. */
const MOST = WORK_LIMIT + 8 * MAX_COMMAND;

describe('one command has one limit, whatever is in it', () => {
  it.each(LONGER)('%s, up to the longest command', (_shape, make) => {
    for (const size of [2_000, 20_000, MAX_COMMAND - 100]) expect(costOf(make(Math.ceil(size / make(1).length) + 1).slice(0, size))).toBeLessThanOrEqual(MOST);
    const long = make(MAX_COMMAND).slice(0, MAX_COMMAND - 100);
    expect(costOf(long)).toBeLessThanOrEqual(MOST);
  });

  // WHY generated: each slow spelling that was found and fixed left another. This builds new ones out of the pieces that were slow.
  it('spellings nobody thought of', () => {
    const pieces = ['cat ', 'rm -rf ', 'cp ', 'tee ', 'find . ', '-name ', "-path '*", '-exec ', 'cd ', 'bash -c ', 'eval ', 'git -c ', 'sudo ', 'xargs ', '~/', '/', '../', '.env', '.ssh', '.youcoded', '*', '?', '[a-z]', '[[:a:]]', '[', ']', '{', '}', '{a,b}', ',', '{1..60}',
      '"', "'", "$'", '$x', '$(', '(', ')', '`', '\\', ' ', '\n', ';', '|', '>', '<<EOF\n', '\nEOF\n', 'D=', '#', 'a', 'é', '*a ', '/b/s? ', 'cd ~/.c*; ', '$PWD/'];
    let seed = 20261216;
    const next = (n: number) => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return (seed >> 8) % n; };
    const some = () => Array.from({ length: next(4) + 1 }, () => pieces[next(pieces.length)]).join('');
    for (let i = 0; i < 70; i++) {
      const size = [3_000, 30_000, MAX_COMMAND - 10][next(3)];
      const [start, first, second] = [some(), some(), next(2) ? some() : ''];
      const half = Math.floor(size / (second ? 2 : 1));
      const command = (start + first.repeat(Math.ceil(half / first.length)) + (second ? second.repeat(Math.ceil(half / second.length)) : '')).slice(0, size);
      expect(costOf(command), JSON.stringify([start, first, second, size])).toBeLessThanOrEqual(MOST);
    }
  }, 60_000);

  it('when the work runs out: the strongest warning, and nothing to remember', () => {
    const command = 'cd ~/.c*; '.repeat(12_000);
    const { judged, decision } = judgeAll(command);
    expect(judged).toMatchObject({ admin: null, floor: 'protected-config-check' });
    expect(decision).toEqual({ action: 'ask', denyListed: true });
    expect(decidePermission('Bash', command, { presetRules: [], modeRules: [], denyList: [], rememberedRules: [{ tool: 'Bash', action: 'allow', pattern: command, match: 'exact' }] }, {}, judged.work).action).toBe('ask');
    const heavy = `ls ${'$(rm '.repeat(16)}${"'a' ".repeat(30_000)}`;
    expect([bashGrantOptions(heavy), agyGrantOptions(heavy)]).toEqual([[], []]);
  });

  it('a command with many stars that is read to the end keeps its choices', () => {
    for (const command of [`ls ${'*a'.repeat(300)}`, `cat ${'src/*.ts '.repeat(200)}`]) {
      expect(judgeCommand(command, where).floor).toBeUndefined();
      expect(agyGrantOptions(command).length).toBeGreaterThan(0);
    }
  });
});

describe('file name patterns', () => {
  it('the Glob tool reads a path once, whatever the pattern', () => {
    const steps = (stars: number) => { const matches = fileGlobMatcher(`**/${'*a'.repeat(stars)}b`); const before = cost.steps; expect(matches(`x/${'a'.repeat(200)}`)).toBe(false); return cost.steps - before; };
    expect(steps(80)).toBeLessThan(100_000);
  });
  it.each([
    ['**/*.ts', 'a/b.ts', true], ['**/*.ts', 'b.ts', true], ['src/*.ts', 'src/a/b.ts', false], ['src/**', 'src/a/b', true], ['*.{ts,tsx}', 'a.TSX', true], ['*.{ts,tsx}', 'a.js', false], ['a?c', 'a/c', false], ['{a*,b}/c', 'ax/c', true],
    ['{a', '{a', true], ['a.b', 'axb', false], ['[a]', '[a]', true], ['[a]', 'a', false], ['**', 'a\nb', false], ['*', 'a\nb', true], ['{,x}a', 'a', true], ['***/a', 'b/c/a', true], ['**/**/a', 'a', true], ['É', 'é', true], ['ß', 'SS', false],
  ])('%j against %j', (pattern, name, expected) => { expect(fileGlobMatcher(pattern)(name)).toBe(expected); });
});

describe('a command nobody can read in a moment', () => {
  it.each([
    ['longer than a command can be', `ls ${'a'.repeat(MAX_COMMAND)}`],
    ['commands inside commands', '$('.repeat(5000)],
    ['eval of eval', `${'eval '.repeat(5000)}x`],
    ['find that runs find', `${'find . -exec '.repeat(5000)}x`],
  ])('%s: stops with the "can\'t be confirmed" card', (_name, command) => {
    expect(protectedConfigStop('Bash', command, cwd, true)).toBe('protected-config-check');
    for (const check of Object.values(CHECKS)) expect(() => check(command)).not.toThrow(); // an error here left the chat without any answer
  });

  it('an everyday long command is still read: a 60,000-character file written from the chat asks nothing', () => {
    const command = `cat > notes.md <<'EOF'\n${'A line of ordinary text (with *stars*, {braces} and $money).\n'.repeat(1000)}EOF`;
    expect(protectedConfigStop('Bash', command, cwd, true)).toBeUndefined();
    expect(secretPathVerdict(command, where)).toBeNull();
    expect(destructiveRmVerdict(command, where)).toBeNull();
  });
});

describe('one-pass matching gives the answers the patterns gave', () => {
  it.each([
    ['git *', 'git status', true], ['git *', 'gitk', false], ['*push*', 'git push -f', true], ['a?c', 'abc', true], ['a?c', 'a\nc', false], ['a*c', 'a\n\nc', true],
    ['A*', 'abc', true], ['', '', true], ['*', '', true], ['a*a', 'a', false], ['ls (x)*', 'ls (x) y', true], ['é*', 'É', true], ['ß', 'SS', false], ['a*b*c', 'abcabc', true], ['a*b*c', 'acb', false],
  ])('%j against %j', (pattern, subject, expected) => {
    expect(subjectMatches(subject, pattern)).toBe(expected);
    const rx = new RegExp(`^${pattern.split('*').map((s) => s.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\?/g, '.')).join('([\\s\\S]*)')}$`, 'i').exec(subject);
    expect(wildcardParts(pattern, subject)).toEqual(rx ? rx.slice(1) : null);
  });
});

it('Claude Code side: titles and cd chains', () => {
  const ok = (command: string) => shouldAutoApprove('Bash', { command }, PERMISSION_OVERRIDES_DEFAULT);
  expect(ok(`echo a${' '.repeat(100_000)}b!`)).toBe(false);
  expect(ok(`${'cd '.repeat(40_000)}`)).toBe(false);
  expect(ok('echo Fix  Login Bug > ~/.claude/topics/topic-1')).toBe(true);
});

it('no permission check builds a pattern out of command text', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
  // A pattern here is made of fixed text only. Anything else belongs in shared/wildcard-match.ts, which cannot go back over its input.
  const fixed: Record<string, number> = { 'main/harness/tools/credential-paths.ts': 1 }; // built from that file's own list
  const files = [
    ...['subject-glob', 'bash-grant-shapes', 'bash-risky-variants', 'bash-chain', 'safe-readonly-commands', 'download-host', 'edit-grants', 'agy-grant-options', 'shell-words', 'wildcard-match', 'work-limit'].map((f) => `shared/${f}.ts`),
    ...['admin-command', 'rm-target', 'bash-secret-paths', 'protected-config', 'protected-config-bash', 'command-judgement', 'wildcard-path', 'readonly-guard', 'guards', 'credential-paths', 'bash', 'glob', 'file-glob'].map((f) => `main/harness/tools/${f}.ts`),
    'main/harness/injection/path-triggers.ts', 'main/harness/permission-engine.ts', 'main/harness/admin-approval.ts', 'main/agy/permissions.ts', 'main/agy/grants.ts',
  ];
  for (const file of files) {
    const built = fs.readFileSync(path.join(root, file), 'utf8').match(/new RegExp\(/g)?.length ?? 0;
    expect(built, file).toBe(fixed[file] ?? 0);
  }
});
