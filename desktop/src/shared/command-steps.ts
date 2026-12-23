// A long command as a list of plain sentences, one for each thing it does. For DISPLAY only.
//
// Every part gets a line. One this file has no exact words for is described by command-gist.ts, which may be vague but
// leaves nothing out; a command that cannot be cut up safely gives null, and the card shows the command itself.
import { splitChain } from './bash-chain';
import { commandGist } from './command-gist';
import { commandUnits } from './command-lines';
import { base, commandTitle, onlyFilters, place, short, vague, words } from './command-title';

export interface CommandStep { words: string; command: string }
export interface CommandSteps {
  steps: CommandStep[];
  /** The one folder all of it runs in. */
  folder?: string;
}

const lower = (s: string) => s.replace(/^./, (c) => c.toLowerCase());
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
const SCRIPT = /^[\w./~-]+\.(?:py|m?js|cjs|m?ts|sh|rb|pl|php)$/;

/** One program and its arguments, in words that leave out none of what it does; null when that needs more than this. */
function simple([program, ...args]: string[], counted: boolean): string | null {
  const flags = args.filter((a) => a.startsWith('-'));
  const names = args.filter((a) => !a.startsWith('-'));
  const only = (allowed: RegExp) => flags.every((f) => allowed.test(f));
  if (names.some(vague)) return null;
  switch (program) {
    case 'rg': case 'grep': {
      const [what, ...where] = names;
      if (!what || !only(/^-[nrRilswEFoHh]+$/)) return null;
      return `Look for “${short(what)}” in ${where.length === 0 ? 'the files here' : where.length === 1 ? place(where[0]) : plural(where.length, 'place')}`;
    }
    case 'du': return names.length === 1 && only(/^-[shac]+$/) ? `Check how big ${place(names[0])} is` : null;
    case 'ls': return counted && names.length <= 1 && only(/^-\w+$/) ? `Count the files in ${names.length ? place(names[0]) : 'this folder'}` : null;
    case 'cp': case 'mv': return names.length === 2 && only(/^-[rRafnpv]+$/) ? `${program === 'cp' ? 'Copy' : 'Move'} ${place(names[0])} to ${place(names[1])}` : null;
    case 'cd': return names.length === 1 && args.length === 1 ? `Go to ${place(names[0])}` : null;
    case 'sleep': return args.length === 1 && /^\d+$/.test(args[0]) ? `Wait ${plural(Number(args[0]), 'second')}` : null;
    case 'echo': case 'printf': return 'Show a message';
    default: {
      const runner = /^(?:python3?|node|bash|sh|zsh|ruby|perl|php|deno|bun)$/.test(program);
      const [script, ...rest] = runner ? args : [program, ...args];
      if (!SCRIPT.test(script ?? '')) return null;
      const extra = rest.join(' ');
      return `Run ${short(base(script))}${extra ? (extra.length <= 40 ? ` with ${extra}` : ' with extra options') : ''}`;
    }
  }
}

function plain(command: string): string {
  // A count is the point of `| wc -l`; every other filter only trims what is printed.
  const known = /\| wc -l$/.test(command) ? null : commandTitle(command);
  if (known) return known;
  const cleaned = command.replace(/ (?:2>&1|2>\/dev\/null)(?=\s|$)/g, '');
  // `||` and `|` look alike once split, so only a pipe may be there.
  if (!/\|\|/.test(cleaned)) {
    const parts = (splitChain(cleaned) ?? [cleaned]).map(words);
    const [first, ...filters] = parts;
    if (first?.length && filters.every((w) => w && onlyFilters(w))) {
      const said = simple(first, filters.length === 1 && filters[0]!.join(' ') === 'wc -l');
      if (said) return said;
    }
  }
  return commandTitle(command) ?? commandGist(command);
}

/** What a loop runs over, when a person would know it by name. */
function each(list: string): string | null {
  const glob = /^([\w./~-]+\/)?\*(\.\w+)?$/.exec(list);
  if (glob) return `each ${glob[2] ?? 'file'}${glob[1] ? ` in ${place(glob[1])}` : ''}`;
  const items = /^[\w./\s-]+$/.test(list) ? list.trim().split(/\s+/) : [];
  return items.length > 1 ? `each of ${items.length} things` : null;
}

function sayUnit(unit: string[]): string {
  if (unit.length === 1) {
    const saved = /^(.*[^\s\\>&\d])\s*(>>?)\s*([\w./~-]+)(?: 2>&1)?$/s.exec(unit[0]);
    if (saved && saved[3] !== '/dev/null' && !saved[1].includes('>')) {
      const file = short(base(saved[3]));
      const said = plain(saved[1]);
      if (said === 'Show a message') return `${saved[2] === '>' ? 'Write' : 'Add to'} ${file}`;
      return `${said} and ${saved[2] === '>' ? 'save the result as' : 'add the result to'} ${file}`;
    }
    return plain(unit[0]);
  }
  const over = /^for \w+ in (.+)$/.exec(unit[0]);
  const things = over && unit.at(-1) === 'done' ? each(over[1]) : null;
  if (!things) return commandGist(unit.join('; '));
  const body = commandGist(unit.slice(1, -1).map((l) => l.replace(/^do\s+/, '')).join('; '));
  return `${body} ${/^Run \S+$/.test(body) ? 'on' : 'for'} ${things}`;
}

/** Null when there is only one thing to say, or the command cannot be cut up without misleading. */
export function commandSteps(command: string): CommandSteps | null {
  if (command.length > 8000) return null;
  const units = commandUnits(command)?.filter((u) => !(u.length === 1 && u[0].startsWith('#')));
  if (!units) return null;
  const moves = units.filter((u) => /^cd\s/.test(u[0]));
  const to = moves.length === 1 && moves[0] === units[0] && units[0].length === 1 ? words(units[0][0]) : null;
  const folder = to?.length === 2 && !/^-|^[.~/]*$/.test(to[1]) && !vague(to[1]) ? place(to[1]) : undefined;
  const steps = (folder ? units.slice(1) : units).map((u) => ({ words: sayUnit(u), command: u.join('; ') }));
  return steps.length > 1 ? { steps, folder } : null;
}

/** The question a list of steps asks, led by the part that matters most. */
export function stepsTitle(lead: CommandStep, steps: readonly CommandStep[]): string {
  const others = steps.filter((s) => s !== lead);
  return `${lead.words} and ${others.length === 1 ? lower(others[0].words) : `do ${others.length} other things`}`;
}
