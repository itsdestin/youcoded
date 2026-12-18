// Where does a here-document, a quote or a `$( )` end? The permission checks guess; bash knows (2026-12-17). Each round of fixes
// found another everyday shape where the guess was wrong and a line bash really runs went unjudged: a commit message that says
// "case", then a note with an apostrophe. Here bash itself is the judge: generated commands of many lines, where the only command
// on each line that matters is a harmless `echo MARK_n`. Bash runs them in an empty folder; every marker it prints must be a command
// the checks have seen. Only `echo`, `cat` and `true` ever run.
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { judgeCommand } from '../src/main/harness/tools/command-judgement';
import { singleCommands } from '../src/shared/shell-words';

/** A small seeded random number source, so a run can be repeated. */
function random(seed: number) {
  let s = seed | 0;
  const next = (n: number) => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
  return { next, pick: <T>(list: T[]): T => list[next(list.length)] };
}

/** One command of several lines. Markers are numbered from 0; no text line is ever exactly `MARK_n`. */
function generate(seed: number): string {
  const { next, pick } = random(seed);
  let k = 0;
  const mark = () => `echo MARK_${k++}`;
  const word = () => pick(['E', 'EOF', 'n', 'A', 'B', 'END']);
  const text = () => pick(["it's", 'plain text', 'echo TEXT', "don't stop", '"quoted"', 'a << b', 'case x in', '$(echo TEXT)', '`echo TEXT`', '# not a comment', 'x)', "'", '"', '\\']);
  const blocks: Array<() => string> = [
    mark,
    () => `${mark()} # it's a note`,
    () => `echo "it's ${pick(['fine', 'a << b', '$((1<<2))', 'the case where'])}"`,
    () => `echo "Fix login\n\nHandles the case where it fails.\n${pick(["It's done.", 'Also tidies up.'])}"`,
    () => `echo 'one ${pick(['<<', 'case', '$(', '`', '"'])} two'`,
    () => { const d = word(); return `cat ${pick(['', '> /dev/null '])}<<${pick([d, `'${d}'`, `"${d}"`, `\\${d}`])}\n${text()}\n${text()}\n${d}`; },
    () => { const d = word(); return `cat <<-${d}\n\t${text()}\n\t${d}`; },
    () => { const d = word(); return `cat <<${d}\n$(${mark()})\n${d}`; },
    () => { const d = word(); return `x=$(cat <<${pick([d, `'${d}'`])}\n${text()}\n${d}\n)`; },
    () => { const d = word(); return `x="$(cat <<'${d}'\n${text()}\n${d}\n)"`; },
    () => { const d = word(); return `bash <<${pick([d, `'${d}'`])}\n${mark()}\n${d}`; },
    () => { const d = word(); return `cat <<'${d}' | bash\n${mark()}\n${d}`; },
    () => { const a = word(); const b = a === 'B' ? 'A' : 'B'; return `cat <<${a} <<${b}\n${text()}\n${a}\n${text()}\n${b}`; },
    () => { const a = word(); const b = a === 'B' ? 'A' : 'B'; return `cat <<${a}; cat <<'${b}'\n${text()}\n${a}\n${text()}\n${b}`; },
    () => `\`${mark()} > /dev/null\``,
    () => `x=\`echo a\`; ${mark()}`,
    () => `case a in a) ${mark()};; esac`,
    () => `x=$(case a in a) echo 1;; esac)`,
    () => `x="$(case a in a) echo 1;; esac)"`,
    () => pick(['x=$((1<<2))', '((x=1<<2))', 'let x=1<<2', 'let "x=1<<2"', '[[ 1 -lt 2 ]]', '[ -n a ]', 'a[1<<2]=3']),
    () => `${pick(['x=$((1<<2))', '((x=1<<2))', 'let x=1<<2', '[ -n a ]'])} && ${mark()}`,
    () => `# it's ${pick(['a comment', '<<E', 'case', '$('])}`,
    () => `echo a \\\n&& ${mark()}`,
    () => `echo "a << ${word()}"; ${mark()}`,
    () => `cat <<< ${pick(['x', '"a << b"', "'it'"])}; ${mark()}`,
    () => `echo a[ && ${mark()}`,
    () => `if true; then\n${mark()}\nfi`,
    () => `f() { ${mark()}; }; f`,
    () => `x="$(echo a # it's\n)"`,
    () => `echo "${'$'}{x:-a <<${word()}}"`,
    () => `for i in 1; do ${mark()}; done`,
    () => `echo "don't\n${text()}"`,
    () => `: '${text()}\n${text()}'`,
    () => { const d = word(); return `cat <<${d}x\nit's\n${d}\\\nx\n${mark()}`; },
    () => pick(["'", '"', '`', '$(', ')']), // never closed: bash runs only the lines before it
  ];
  const lines: string[] = [];
  for (let n = 2 + next(6); n > 0; n--) lines.push(pick(blocks)());
  let command = lines[0];
  for (const line of lines.slice(1)) command += pick(['\n', '\n', '\n', '; ', ' && ']) + line;
  return command;
}

/** The markers bash really runs: the lines it prints that are exactly `MARK_n`. */
function runByBash(command: string, folder: string): number[] {
  const run = spawnSync('/bin/bash', ['-c', command], { cwd: folder, input: '', timeout: 5000, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: folder } });
  return [...new Set([...(run.stdout ?? '').matchAll(/^MARK_(\d+)$/gm)].map((m) => Number(m[1])))];
}

/** The markers the checks never see as a command. */
function unseen(command: string, ran: number[]): number[] {
  const seen = new Set(singleCommands(command));
  return ran.filter((n) => !seen.has(`echo MARK_${n}`));
}

/** The same marker, now a real reason to ask (`rm -rf ~`): does a check stop it? WHY a removal and not a secret file: the secret check
 *  also finds a path inside text it does not read as a command, so it would pass a line that was never judged. */
const stops = (command: string, n: number): boolean => {
  const home = os.homedir();
  const judged = judgeCommand(command.replace(new RegExp(`echo MARK_${n}(?!\\d)`), 'rm -rf ~'), { cwd: path.join(home, 'oracle-proj'), home });
  return judged.floor === 'removal';
};

// Commands that once went wrong, with the markers bash ran in them. They are checked without bash, also on Windows.
const FOUND: Array<[string, number[]]> = JSON.parse(fs.readFileSync(fileURLToPath(new URL('./fixtures/bash-oracle-found.json', import.meta.url)), 'utf8').replace(/\r/g, ''));

describe('every line bash runs is judged', () => {
  it.each(FOUND)('found: %j', (command, ran) => {
    expect(unseen(command, ran)).toEqual([]);
    for (const n of ran) expect(stops(command, n), `MARK_${n}`).toBe(true);
  });

  // WHY a fixed sample each time, and more on request: `ORACLE_COUNT=20000 ORACLE_SEED=7 ORACLE_OUT=x.json` runs a large search.
  it.skipIf(process.platform === 'win32' || !fs.existsSync('/bin/bash'))('generated commands, run by bash', () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'bash-oracle-'));
    const count = Number(process.env.ORACLE_COUNT ?? 150);
    const first = Number(process.env.ORACLE_SEED ?? 1) * 1_000_000;
    const failed: Array<[string, number[]]> = [];
    try {
      for (let seed = first; seed < first + count; seed++) {
        const command = generate(seed);
        const ran = runByBash(command, folder);
        if (unseen(command, ran).length > 0 || ran.some((n) => !stops(command, n))) failed.push([command, ran]);
      }
    } finally { fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5 }); }
    if (process.env.ORACLE_OUT) fs.writeFileSync(process.env.ORACLE_OUT, JSON.stringify({ count, failed }, null, 1));
    expect(failed).toEqual([]);
  }, 600_000);
});
