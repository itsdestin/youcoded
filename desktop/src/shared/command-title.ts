// A command in plain words ("Install packages", "Delete dist"), worked out here with no model involved.
//
// WHY an allowlist of exact shapes: a title that leaves something out is worse than none. An option, redirect,
// variable or extra command this file does not know gives null, and the caller falls back to other words.
import { splitChain } from './bash-chain';

/** Programs that only cut or reorder what the command before them printed, and how many words each takes before one
 *  would name a file. */
const FILTERS: Record<string, number> = { head: 0, tail: 0, wc: 0, sort: 0, uniq: 0, cut: 0, tr: 2, grep: 1, rg: 1, jq: 1, cat: 0, column: 0 };
/** Short options only: `sort -o` writes a file, and long ones can run a program (`rg --pre`). */
export function onlyFilters([program, ...args]: string[]): boolean {
  if (!Object.hasOwn(FILTERS, program) || args.some((a) => a.startsWith('--') || (program === 'sort' && /^-\w*[oT]/.test(a)))) return false;
  return plain(args).filter((a) => !/^\+?\d+$/.test(a)).length <= FILTERS[program];
}
const SCRIPT_NAMES: Record<string, string> = {
  build: 'Build the project', test: 'Run the tests', lint: 'Check the code style', typecheck: 'Check the types',
  dev: 'Start the project', start: 'Start the project', format: 'Tidy the code style',
};
const MAX_NAME = 40;

export const base = (p: string) => p.replace(/\/+$/, '').split('/').pop() || p;
/** `.` and `..` name a folder only by where they stand. */
export const place = (p: string) => ({ '.': 'this folder', '..': 'the folder above this one' })[p.replace(/\/+$/, '')] ?? short(base(p));
export const vague = (p: string) => /\/\.{1,2}\/*$|[^/.]\/+\.\.\//.test(p);
export const short = (s: string) => (s.length > MAX_NAME ? `${s.slice(0, MAX_NAME - 1)}…` : s);
const flagsIn = (args: string[], allowed: RegExp) => args.filter((a) => a.startsWith('-')).every((a) => allowed.test(a));
const plain = (args: string[]) => args.filter((a) => !a.startsWith('-'));

/** Words of one plain command, quotes removed; null when the shell would do something to them first. */
export function words(part: string): string[] | null {
  // Both kinds of quotes are read together: an apostrophe inside "…" opens nothing, and "…" still expands `$`.
  const bare = part.replace(/"[^"]*"|'[^']*'/g, (q) => (q[0] === "'" ? '' : q.replace(/[;|#']/g, '')));
  // A leading `~/` is only the home folder. `;` and `|` here mean a line that could not be split.
  if (/[\\$`<>&(){}*?~[\];|#']/.test(bare.replace(/(^|\s)~\/(?=\w)/g, '$1')) || (bare.match(/"/g)?.length ?? 0) % 2) return null;
  const out = part.match(/(?:[^\s'"]|'[^']*'|"[^"]*")+/g);
  return out?.map((w) => w.replace(/'([^']*)'|"([^"]*)"/g, (_m, a, b) => a ?? b)) ?? null;
}

/** A delete names the folder too: "photos/tmp", not "tmp". A path that climbs out, or is that short anyway, is named whole. */
function lastTwo(p: string): string {
  if (/^[.~/]*$/.test(p) && !/\.\.\/+\.\./.test(p)) return place(p);
  const path = p.replace(/^(?:\.\/+)+/, '').replace(/\/+$/, '');
  const parts = path.split('/').filter((s) => s && s !== '~');
  return short(parts.includes('..') || parts.length <= 2 ? path : parts.slice(-2).join('/'));
}

function things(verb: string, targets: string[], many: string, name = place): string | null {
  if (targets.length === 0 || targets.some(vague)) return null;
  return targets.length === 1 ? `${verb} ${name(targets[0])}` : `${verb} ${targets.length} ${many}`;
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
    case 'ls': return names.length === 1 ? (vague(names[0]) ? null : `List the files in ${place(names[0])}`) : names.length ? null : 'List the files here';
    case 'pwd': return 'Check which folder this is';
    case 'mkdir': return flagsIn(args, /^-p$/) ? things('Create the folder', names, 'folders') : null;
    case 'rm': case 'rmdir': return flagsIn(args, /^-[rRfv]+$/) ? things('Delete', names, 'things', lastTwo) : null;
    case 'cat': return args.length === names.length ? things('Read', names, 'files') : null;
    case 'pytest': case 'vitest': case 'jest': return args.length ? null : 'Run the tests';
    default: return null;
  }
}

/** Where a command goes before it does anything, as written. */
export const startsIn = (command: string): string | undefined => words(/^\s*cd\s+("[^"]*"|'[^']*'|[^\s;&|]+)\s*(?:&&|;)/.exec(command)?.[1] ?? '')?.[0];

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
  let moves = 0;
  for (let i = 0; i < piped.length; i += 2) {
    const w = words(piped[i]);
    if (!w?.length) return null;
    if (w[0] === 'cd' && w.length === 2) { moves++; continue; }
    if (piped[i - 1] === '|' && onlyFilters(w)) continue;
    real.push(piped[i]);
  }
  const title = real.length === 1 && moves <= 1 ? oneTitle(real[0]) : null;
  // After a `cd`, "this folder" is not the chat's.
  return moves > 0 && title && /\bthis folder$|above this one$/.test(title) ? null : title;
}
