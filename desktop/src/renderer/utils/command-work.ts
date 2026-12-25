// What a finished or running command was FOR, for the one line that sums up a reply's steps: tests, a build, a push.
import type { ToolCallState } from '../../shared/types';
import { commandLines } from '../../shared/command-lines';
import { asString } from './tool-input';
import { didNotRun, toolOutcome } from './tool-outcome';

export type CommandWork = 'test' | 'build' | 'install' | 'push' | 'search' | 'find';

const RUNNER = '(?:npm|pnpm|yarn|bun)';
const WORK: Array<[CommandWork, RegExp]> = [
  ['test', new RegExp(`^${RUNNER} (?:run )?test(?::\\S+)?(?= |$)`)],
  ['test', /^(?:npx |bunx |pnpm exec |python3? -m )?(?:vitest|jest|mocha|pytest|unittest|playwright test)(?= |$)/],
  ['test', /^(?:cargo|go|dotnet|mvn|gradle|\S*gradlew) (?:\S+ )*test\w*(?= |$)/],
  ['build', new RegExp(`^${RUNNER} run build(?::\\S+)?(?= |$)`)],
  ['build', /^(?:(?:npx |bunx )?(?:vite|next|astro) build|(?:cargo|go|dotnet|swift) build|(?:gradle|\S*gradlew) (?:\S+ )*(?:build|assemble\w*))(?= |$)/],
  ['install', new RegExp(`^${RUNNER} (?:install|i|ci|add)(?= |$)`)],
  ['install', /^(?:pip3?|uv pip|python3? -m pip|brew) install(?= |$)/],
  ['push', /^git (?:-C \S+ )?push(?= |$)/],
  ['search', /^(?:rg|grep|ag|git grep)(?= |$)/],
  ['find', /^(?:find|fd)(?= |$)/],
];
const QUIET = /^(?:cd|echo|export|set|sleep|printf|true)(?= |$)/;
const NOTHING_RAN = / (?:--(?:help|version|dry-run|no-run|collect-only|co|list|listTests)|list)(?= |$)/;
/** Said by git and the package tools themselves when it worked. */
const WORKED: Partial<Record<CommandWork, RegExp>> = {
  push: /^\s*[+*]?\s*(?:[0-9a-f]{7,}\.{2,3}[0-9a-f]{7,}|\[new (?:branch|tag)\])\s/m,
  install: /^(?:added \d|up to date|changed \d|Successfully installed|Done in )/m,
};
const NOT_PUSHED = /\[(?:remote )?rejected\]|failed to push|^fatal:|Everything up-to-date/m;

/** The line without what only starts it: `FOO=1 timeout 60 npm test` is `npm test`. */
const bare = (line: string) => line.replace(/\s+/g, ' ').replace(/^(?:(?:\w+=\S*|time|nohup|env|timeout (?:-\S+ )*\S+) )+/, '');

function workOf(line: string): CommandWork | null {
  if (NOTHING_RAN.test(line)) return null;
  const kind = WORK.find(([, shape]) => shape.test(line))?.[0] ?? null;
  // A trial run, or taking something down, is not pushing it.
  return kind === 'push' && / (?:-[a-z]*[nd][a-z]*|--d[a-z-]*)(?= |$)| :\S/.test(line) ? null : kind;
}

/** Whether a finished push or install worked. The command's own success only says so when nothing after it could hide
 *  a failure: a pipe, `||`, or a later command after `;`. Then its output has to say it. */
function worked(kind: CommandWork, lines: readonly string[], command: string, output: string): boolean {
  const proof = WORKED[kind];
  if (!proof) return true;
  if (kind === 'push' && NOT_PUSHED.test(output)) return false;
  // Found in order: the same words can stand again in a later message or comment.
  let end = 0;
  let after = '';
  let piped = false;
  for (const line of lines) {
    end = command.indexOf(line, end) + line.length;
    if (workOf(bare(line)) === kind) { after = command.slice(end); piped ||= line.includes('|'); }
  }
  if (!piped && !/[;\n]/.test(after.trimEnd())) return true;
  // A fetch prints the same kind of line, so a push beside one needs its own heading too.
  return proof.test(output) && (kind !== 'push' || !/\bgit\b.*\b(?:fetch|pull|remote update)\b/s.test(command) || /^To \S/m.test(output));
}

/** The kinds of work in one command, each once. Empty for one this does not know, or that never ran. */
export function commandWork(t: ToolCallState): CommandWork[] {
  const command = asString(t.input?.command);
  if (t.toolName !== 'Bash' || !command || command.length > 8000 || didNotRun(t)) return [];
  const all = commandLines(command);
  const lines = all.map(bare).filter((l) => !QUIET.test(l));
  const outcome = toolOutcome(t);
  if (outcome !== 'completed') {
    // Only its first part is sure to have started, and an install or push that broke off did not happen.
    const first = lines.length ? workOf(lines[0]) : null;
    return first && (outcome === 'running' || first === 'test' || first === 'build' || first === 'search' || first === 'find') ? [first] : [];
  }
  const kinds = [...new Set(lines.map(workOf).filter((k): k is CommandWork => k !== null))]
    .filter((k) => worked(k, all, command, t.response ?? ''));
  const results = kinds.filter((k) => k !== 'search' && k !== 'find');
  // A search counts when it is what the command is, not a check along the way.
  return results.length ? results : lines.length && workOf(lines[0]) ? kinds.slice(0, 1) : [];
}

/** Where a push went, when the command names one short branch; a version tag is not a branch. */
export function pushedTo(t: ToolCallState): string | null {
  const pushes = commandLines(asString(t.input?.command)).map(bare).filter((l) => workOf(l) === 'push');
  if (pushes.length !== 1) return null;
  const names = pushes[0].split(' | ')[0].replace(/^git (?:-C \S+ )?push/, '').replace(/ (?:-o|--push-option) \S+/g, '').split(' ').filter((w) => w && !/^-|[<>&]/.test(w));
  const branch = names.length === 2 ? names[1].replace(/^\+/, '').split(':').pop()! : '';
  return /^[\w./-]{1,24}$/.test(branch) && branch !== 'HEAD' && !/^v?\d/.test(branch) ? branch : null;
}
