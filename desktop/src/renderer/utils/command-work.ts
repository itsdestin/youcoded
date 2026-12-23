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
const PUSH_FAILED = /\[(?:remote )?rejected\]|failed to push|^fatal:|Everything up-to-date/m;

/** The line without what only starts it: `FOO=1 timeout 60 npm test` is `npm test`. */
const bare = (line: string) => line.replace(/\s+/g, ' ').replace(/^(?:(?:\w+=\S*|time|nohup|env|timeout (?:-\S+ )*\S+) )+/, '');

function workOf(line: string): CommandWork | null {
  if (/ --(?:help|version|dry-run)(?= |$)/.test(line)) return null;
  const kind = WORK.find(([, shape]) => shape.test(line))?.[0] ?? null;
  // Taking something down is not pushing it, and after `||` it may never have run.
  return kind === 'push' && (/ (?:-n|-d|--delete)(?= |$)| :\S/.test(line) || line.includes('||')) ? null : kind;
}

/** The kinds of work in one command, each once. Empty for one this does not know, or that never ran. */
export function commandWork(t: ToolCallState): CommandWork[] {
  const command = asString(t.input?.command);
  if (t.toolName !== 'Bash' || !command || command.length > 8000 || didNotRun(t)) return [];
  const lines = commandLines(command).map(bare).filter((l) => !QUIET.test(l));
  const outcome = toolOutcome(t);
  if (outcome !== 'completed') {
    // Only its first part is sure to have started, and a build, install or push that broke off did not happen.
    const first = lines.length ? workOf(lines[0]) : null;
    return first && (outcome === 'running' || first === 'test' || first === 'search' || first === 'find') ? [first] : [];
  }
  const kinds = [...new Set(lines.map(workOf).filter((k): k is CommandWork => k !== null))]
    .filter((k) => k !== 'push' || !PUSH_FAILED.test(t.response ?? ''));
  const results = kinds.filter((k) => k !== 'search' && k !== 'find');
  // A search counts when it is what the command is, not a check along the way.
  return results.length ? results : lines.length && workOf(lines[0]) ? kinds.slice(0, 1) : [];
}

/** Where a push went, when the command names one short branch. */
export function pushedTo(t: ToolCallState): string | null {
  const line = commandLines(asString(t.input?.command)).map(bare).find((l) => workOf(l) === 'push');
  const names = (line ?? '').split(' | ')[0].replace(/^git (?:-C \S+ )?push/, '').split(' ').filter((w) => w && !/^-|[<>&]/.test(w));
  const branch = names.length === 2 ? names[1].replace(/^\+/, '').split(':').pop()! : '';
  return /^[\w./-]{1,24}$/.test(branch) && branch !== 'HEAD' ? branch : null;
}
