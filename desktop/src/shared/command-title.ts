// A command in plain words ("Install packages", "Delete dist"), worked out here with no model involved.
//
// WHY an allowlist of exact shapes: a title that leaves something out is worse than none. An option, redirect,
// variable or extra command this file does not know gives null, and the caller falls back to other words.
import { splitChain } from './bash-chain';

/** Programs that only cut or reorder what the command before them printed. */
const FILTERS = new Set(['head', 'tail', 'wc', 'sort', 'uniq', 'cut', 'tr', 'grep', 'rg', 'jq', 'cat', 'column']);
const SCRIPT_NAMES: Record<string, string> = {
  build: 'Build the project', test: 'Run the tests', lint: 'Check the code style', typecheck: 'Check the types',
  dev: 'Start the project', start: 'Start the project', format: 'Tidy the code style',
};
const MAX_NAME = 40;

const base = (p: string) => p.replace(/\/+$/, '').split('/').pop() || p;
const short = (s: string) => (s.length > MAX_NAME ? `${s.slice(0, MAX_NAME - 1)}…` : s);
const flagsIn = (args: string[], allowed: RegExp) => args.filter((a) => a.startsWith('-')).every((a) => allowed.test(a));
const plain = (args: string[]) => args.filter((a) => !a.startsWith('-'));

/** Words of one plain command, quotes removed; null when the shell would do something to them first. */
function words(part: string): string[] | null {
  // A leading `~/` is only the home folder.
  if (/[\\$`<>&(){}*?~[\]]/.test(part.replace(/'[^']*'/g, '').replace(/(^|\s)~\/(?=\w)/g, '$1'))) return null;
  const out = part.match(/(?:[^\s'"]|'[^']*'|"[^"]*")+/g);
  return out?.map((w) => w.replace(/'([^']*)'|"([^"]*)"/g, (_m, a, b) => a ?? b)) ?? null;
}

function things(verb: string, targets: string[], many: string): string | null {
  if (targets.length === 0) return null;
  return targets.length === 1 ? `${verb} ${short(base(targets[0]))}` : `${verb} ${targets.length} ${many}`;
}

function gitTitle(args: string[]): string | null {
  const [sub, ...rest] = args;
  const names = plain(rest);
  switch (sub) {
    case 'status': return 'Check what changed';
    case 'diff': return flagsIn(rest, /^--(stat|cached|staged|name-only)$/) ? 'Look at the changes' : null;
    case 'log': case 'show': return flagsIn(rest, /^(--oneline|--stat|-n|-\d+)$/) ? 'Look at the saved history' : null;
    case 'add': return 'Mark changes to save';
    case 'commit': return flagsIn(rest, /^(-m|-am|-a|-q|-qm)$/) ? 'Save the changes to the history' : null;
    case 'fetch': return flagsIn(rest, /^(-q|--quiet|--all)$/) ? 'Check for new changes online' : null;
    case 'pull': return flagsIn(rest, /^(-q|--quiet|--ff-only|--rebase)$/) ? 'Bring in the newest changes' : null;
    case 'clone': return names.length ? `Copy the project ${short(base(names[0]).replace(/\.git$/, ''))}` : null;
    case 'push': {
      // A bare name only: `+branch`, `:branch` and `a:b` overwrite, delete or push somewhere else.
      if (!flagsIn(rest, /^(-q|--quiet|-u|--set-upstream)$/) || names.length > 2 || names.some((n) => /[+:]/.test(n))) return null;
      return names[1] ? `Push code to ${short(names[1])}` : 'Push code';
    }
    default: return null;
  }
}

function oneTitle(part: string): string | null {
  const w = words(part);
  if (!w?.length) return null;
  const [program, ...args] = w;
  const names = plain(args);
  switch (program) {
    case 'npm': case 'pnpm': case 'yarn': case 'bun': {
      const [sub, name, ...more] = args;
      if (['install', 'i', 'ci', 'add'].includes(sub)) {
        if (!flagsIn(args, /^(-D|--save-dev|--silent|--no-audit|--no-fund)$/)) return null;
        return names.length > 1 ? `Install ${names.length === 2 ? short(names[1]) : `${names.length - 1} packages`}` : 'Install the project’s packages';
      }
      const script = sub === 'run' ? name : sub === 'test' || sub === 'start' ? sub : undefined;
      if (!script || script.startsWith('-') || (sub === 'run' ? more : args.slice(1)).length) return null;
      return SCRIPT_NAMES[script] ?? `Run the project’s ${short(script)} script`;
    }
    case 'git': return gitTitle(args);
    case 'ls': return names.length === 1 ? `List the files in ${short(base(names[0]))}` : names.length ? null : 'List the files here';
    case 'pwd': return 'Check which folder this is';
    case 'mkdir': return flagsIn(args, /^-p$/) ? things('Create the folder', names, 'folders') : null;
    case 'rm': case 'rmdir': return flagsIn(args, /^-[rRfv]+$/) ? things('Delete', names, 'things') : null;
    case 'cat': return args.length === names.length ? things('Read', names, 'files') : null;
    case 'pytest': case 'vitest': case 'jest': return args.length ? null : 'Run the tests';
    default: return null;
  }
}

/** One plain sentence for a whole command, or null when any part of it is not known here. */
export function commandTitle(command: string): string | null {
  const text = command.trim();
  if (!text || text.length > 2000 || text.includes('\n')) return null;
  const cleaned = text.replace(/ (?:2>&1|2>\/dev\/null)(?=\s|$)/g, '');
  const parts = splitChain(cleaned);
  if (!parts) return oneTitle(cleaned);
  // Pipes and `&&` look alike once split, so a filter counts only straight after a pipe.
  const piped = cleaned.split(/\|\|/).length === 1 && !/['"]/.test(cleaned) ? cleaned.split(/\s*(&&|;|\|)\s*/) : null;
  if (!piped) return null;
  const real: string[] = [];
  for (let i = 0; i < piped.length; i += 2) {
    const w = words(piped[i]);
    if (!w?.length) return null;
    if (w[0] === 'cd' && w.length === 2) continue;
    // `sort -o file` and `uniq - file` write: a filter may only print.
    const writes = (w[0] === 'sort' && w.some((a) => /^(-\w*o|--output)/.test(a))) || (w[0] === 'uniq' && plain(w).length > 1);
    if (piped[i - 1] === '|' && FILTERS.has(w[0]) && !writes) continue;
    real.push(piped[i]);
  }
  return real.length === 1 ? oneTitle(real[0]) : null;
}
