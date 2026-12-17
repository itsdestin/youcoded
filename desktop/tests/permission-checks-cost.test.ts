// Every permission check runs on the app's main thread before a card is drawn, on text an assistant wrote. If one takes minutes, every chat
// and window stops and nobody can decline the command. These tests count the characters the checks look at (`cost.steps`), never time.
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cost, wildcardMatches, wildcardParts } from '../src/shared/wildcard-match';
import { ruleMatches, subjectMatches } from '../src/shared/subject-glob';
import { bashGrantOptions } from '../src/shared/bash-grant-shapes';
import { DESTRUCTIVE_DENY_LIST } from '../src/shared/permission-types';
import { adminCommandVerdict, visibleSudoLines } from '../src/main/harness/tools/admin-command';
import { destructiveRmVerdict } from '../src/main/harness/tools/rm-target';
import { secretPathVerdict } from '../src/main/harness/tools/bash-secret-paths';
import { protectedConfigStop } from '../src/main/harness/tools/protected-config-bash';
import { mentionsProtectedConfig } from '../src/main/harness/tools/protected-config';
import { MAX_COMMAND } from '../src/main/harness/tools/shell-words';
import { shouldAutoApprove } from '../src/main/permission-auto-approve';
import { PERMISSION_OVERRIDES_DEFAULT } from '../src/shared/types';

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
      expect(two).toBeLessThanOrEqual(2.6 * one + 5000);
    });
    it.each(CRAFTED)(`${name}: %s filling the longest readable command stays bounded`, (_shape, make) => {
      const command = make(Math.floor((MAX_COMMAND - 100) / make(1).length)).slice(0, MAX_COMMAND - 100);
      expect(stepsOf(check, command)).toBeLessThanOrEqual(120 * MAX_COMMAND);
    });
  }

  it('a saved rule with many stars is matched in one pass', () => {
    const steps = (n: number) => { const before = cost.steps; wildcardMatches(`ls ${'a*'.repeat(n)}b`, `ls ${'a'.repeat(4 * n)}`); return cost.steps - before; };
    expect(steps(400)).toBeLessThanOrEqual(2.2 * steps(200));
  });

  it('one path that names the settings folder over and over is read once', () => {
    expect(mentionsProtectedConfig('.youcoded/sessions/'.repeat(5000))).toBe(false);
    expect(mentionsProtectedConfig(`${'.youcoded/sessions/'.repeat(5000)}..`)).toBe(true);
  });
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
    ...['subject-glob', 'bash-grant-shapes', 'bash-risky-variants', 'bash-chain', 'safe-readonly-commands', 'download-host', 'edit-grants', 'agy-grant-options'].map((f) => `shared/${f}.ts`),
    ...['admin-command', 'rm-target', 'bash-secret-paths', 'protected-config', 'protected-config-bash', 'shell-words', 'wildcard-path', 'readonly-guard', 'guards', 'credential-paths', 'bash'].map((f) => `main/harness/tools/${f}.ts`),
    'main/harness/permission-engine.ts', 'main/harness/admin-approval.ts', 'main/agy/permissions.ts', 'main/agy/grants.ts',
  ];
  for (const file of files) {
    const built = fs.readFileSync(path.join(root, file), 'utf8').match(/new RegExp\(/g)?.length ?? 0;
    expect(built, file).toBe(fixed[file] ?? 0);
  }
});
