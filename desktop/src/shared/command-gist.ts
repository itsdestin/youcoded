// What a command does in general words ("Search files, read files and run a Python script"), for one command-title.ts
// does not know and the assistant did not describe. It names kinds of work, never a target, and everything it does not
// recognise is said to be run: it may be vague, but it leaves no part out.
import { commandLines, withoutComments } from './command-lines';

const GROUPS: Array<[phrase: string, programs: string]> = [
  ['delete files', 'rm rmdir unlink shred'],
  ['move files', 'mv rename'],
  ['copy files', 'cp rsync install ln'],
  ['stop a program', 'kill pkill killall'],
  ['change who can use files', 'chmod chown chgrp'],
  ['use the internet', 'curl wget http'],
  ['connect to another computer', 'ssh scp sftp'],
  ['run something as administrator', 'sudo doas pkexec su'],
  ['write files', 'tee touch mkdir truncate dd'],
  ['search files', 'grep rg find fd ag ack'],
  ['read files', 'cat head tail less more bat jq yq awk cut sort uniq wc diff file strings column tr nl'],
  ['look at folders', 'ls tree du df stat pwd realpath dirname basename readlink'],
  ['look at what is running', 'ps top htop pgrep lsof ss netstat uptime free journalctl'],
  ['work with the project’s history', 'git'],
  ['use GitHub', 'gh'],
  ['run the project’s tools', 'npm npx pnpm yarn bun make cargo gradle gradlew mvn go tsc vitest jest pytest eslint'],
  ['manage packages', 'pip pip3 uv apt apt-get dnf pacman paru brew'],
  ['run a Python script', 'python python3'],
  ['run a JavaScript script', 'node deno'],
  ['run a script', 'bash sh zsh fish source . eval exec xargs env perl ruby php'],
  ['manage background services', 'systemctl service launchctl'],
  ['use containers', 'docker podman kubectl'],
];
const PHRASE = new Map(GROUPS.flatMap(([phrase, programs]) => programs.split(' ').map((p) => [p, phrase] as const)));
/** Said first, whatever the order they run in: a title must not bury them behind "and 3 other things". */
const WEIGHTY = ['delete files', 'throw away changes', 'overwrite published code', 'delete something on GitHub', 'remove containers', 'run something as administrator',
  'push code', 'publish a package', 'install packages', 'use the internet', 'connect to another computer', 'move files', 'copy files', 'stop a program', 'change who can use files', 'write files', 'change files'];
const weight = (phrase: string) => (WEIGHTY.indexOf(phrase) + WEIGHTY.length + 1) % (WEIGHTY.length + 1);
/** Setting up, waiting and printing: true, but not what the command is for. */
const QUIET = new Set(['cd', 'echo', 'printf', 'sleep', 'export', 'set', 'true', 'false', ':', 'test', '[', 'wait', 'date', 'exit', 'pushd', 'popd', 'unset', 'local', 'read']);
/** Programs that start the one written after them, with the options of theirs that take a separate value. */
const WRAPPERS = new Map<string, string>([
  ['if', ''], ['elif', ''], ['while', ''], ['until', ''], ['time', '-f -o'], ['nice', '-n'], ['ionice', '-c -n'], ['nohup', ''], ['command', ''], ['builtin', ''], ['then', ''], ['do', ''], ['else', ''], ['!', ''], ['stdbuf', '-i -o -e'], ['setsid', ''],
  ['timeout', '-s -k --signal --kill-after'], ['env', '-u -C'], ['xargs', '-n -P -I -L -d -s -a -E'], ['sudo', '-u -g -h -p -C'], ['doas', '-u'], ['(', ''], ['{', ''],
]);
const INSTALLS = /^(install|i|add|ci|-S\w*)$/;

/** Text handed to awk or sed that starts programs or writes files. */
const SCRIPT_INSIDE = /\bsystem\s*\(|\bgetline\b|\bprintf?\b[^}]*[|>]\s*["\w]|^[\d,$]*[ew]\s|^s(\W).*\1[gpiI\d]*[ew]\b/s;

/** The parts of one line that each start a program; a part fed by a pipe keeps its `|`. */
function pieces(line: string): string[] {
  const bare = line.replace(/\d?>&\d|&>{1,2}\s*\/dev\/null|\d?>{1,2}\s*\/dev\/null/g, ' ')
    // One pass, left to right: an apostrophe inside "…" and a backslash inside '…' open nothing. `\rm` and `"rm"` still run rm.
    .replace(/\\([\s\S])|'([^']*)'|"((?:\\[\s\S]|[^"\\])*)"/g, (_q, escaped?: string, single?: string, double?: string) => {
      if (escaped !== undefined) return /[A-Za-z]/.test(escaped) ? escaped : 'x';
      const inner = single ?? double ?? '';
      if (/^[\w./+-]+$/.test(inner)) return inner;
      const inside = double === undefined ? [] : [...double.matchAll(/(?:\$\(|`)\s*([\w./-]*)/g)];
      if (inside.length > 0) return ` ${inside.map((m) => `$(${m[1] || 'x'})`).join(' ')} `;
      return SCRIPT_INSIDE.test(inner) ? ' $(x) ' : 'x';
    });
  return bare.replace(/\|\|/g, ';').replace(/\|&?/g, ';|').split(/&&?|;|\n/).map((p) => p.trim()).filter((p) => p && p !== '|');
}

/** What a program's own second word makes of it: `git push`, `npm publish`. */
function byVerb(program: string, words: string[]): string | undefined {
  const at = words.findIndex((w, i) => i > 0 && !w.startsWith('-') && !/^-[Cc]$/.test(words[i - 1]));
  const verb = words[at] ?? '';
  const has = (pattern: RegExp) => words.some((w) => pattern.test(w));
  if (program === 'git') {
    if (verb === 'push') return has(/^(--force\S*|-f|--delete|-d|--mirror|\+\S+|:\S+)$/) ? 'overwrite published code' : 'push code';
    if (verb === 'clean' || (verb === 'reset' && has(/^--hard$/)) || verb === 'restore' || (verb === 'checkout' && has(/^(--|\.|-f|--force)$/))
      || (verb === 'branch' && has(/^(-D|-d|--delete)$/)) || (verb === 'stash' && has(/^(drop|clear)$/))) return 'throw away changes';
  }
  if (program === 'gh' && has(/^delete$/)) return 'delete something on GitHub';
  if (/^(npm|pnpm|yarn|bun|cargo|uv|twine)$/.test(program) && /^(publish|upload)$/.test(verb)) return 'publish a package';
  if (/^(npm|pnpm|yarn|bun|cargo|go|pip3?|uv|apt|apt-get|dnf|brew)$/.test(program) && INSTALLS.test(verb)) return 'install packages';
  if (/^(pacman|paru)$/.test(program) && INSTALLS.test(words[1] ?? '')) return 'install packages';
  if (/^(docker|podman|kubectl)$/.test(program) && has(/^(rm|rmi|prune|delete)$/)) return 'remove containers';
  return undefined;
}

function phrasesOf(piece: string): string[] {
  const out: string[] = [];
  const fed = piece[0] === '|';
  let words = piece.replace(/^\|\s*/, '').replace(/^([({])(?=\S)/, '$1 ').split(/\s+/);
  let handsOver = false;
  for (;;) {
    if (/^\w+\+?=/.test(words[0] ?? '')) { words = words.slice(1); continue; }
    const wrapper = words[0] ?? '';
    const valued = WRAPPERS.get(wrapper);
    if (valued === undefined) break;
    if (wrapper === 'sudo' || wrapper === 'doas') out.push('run something as administrator');
    handsOver = true;
    words = words.slice(1);
    while (/^-/.test(words[0] ?? '')) words = words.slice(valued.split(' ').includes(words[0]) ? 2 : 1);
    if (wrapper === 'timeout') words = words.slice(1);
  }
  const program = (words[0] ?? '').split('/').pop() ?? '';
  const known = PHRASE.get(program);
  if (/^(for|case|function|select)$/.test(program)) out.push('run a script');
  else if (/^(done|fi|esac|\}|\)|)$/.test(program) || QUIET.has(program)) { /* nothing of its own */ }
  else if ((program === 'sed' || program === 'perl') && words.some((w) => /^-\w*i/.test(w))) out.push('change files');
  // After a pipe these only trim what the part before them printed.
  else if (fed && !handsOver && (program === 'sed' || program === 'grep' || program === 'rg' || known === 'read files')) { /* nothing of its own */ }
  else if (program === 'sed') out.push('read files');
  else out.push(byVerb(program, words) ?? known ?? (/^[\w.+-]{1,24}$/.test(program) ? `run ${program}` : 'run a script'));
  // What another part's text is made from runs too.
  const made = [...piece.matchAll(/(?:\$\(|`|<\()\s*([\w./-]*)/g)].map((m) => PHRASE.get(m[1].split('/').pop() ?? ''));
  if (made.length > 0) out.push('run a script', ...made.filter((p): p is string => !!p && WEIGHTY.includes(p)));
  // Switches that turn a reader into something else.
  if ((program === 'rg' && words.some((w) => /^--pre(=|$)/.test(w))) || (program === 'sort' && words.some((w) => /^--compress-program/.test(w)))) out.push('run a script');
  if ((program === 'sort' && words.some((w) => /^(-[A-Za-z]*o|--output)/.test(w))) || (program === 'uniq' && words.slice(1).filter((w) => !w.startsWith('-')).length > 1)) out.push('write files');
  if (program === 'yq' && words.some((w) => /^(-\w*i|--inplace)/.test(w))) out.push('change files');
  if (/(^|[^>])>{1,2}\s*[^\s>&]/.test(piece)) out.push('write files');
  if (program === 'find' && /\s-(delete|exec|execdir|ok|okdir)\b/.test(piece)) out.push(/\s-delete\b|\brm\b/.test(piece) ? 'delete files' : 'run a script');
  if ((program === 'rsync' && /\s--(delete|remove-source)/.test(piece)) || (program === 'ssh' && /\brm\b/.test(piece))) out.push('delete files');
  return out;
}

/** Never empty: "Run a command" when nothing in it says more. */
export function commandGist(written: string): string {
  const command = withoutComments(written);
  // A document typed into a command is its input, not more commands, unless the shell runs part of it first.
  const text = command.replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n([\s\S]*?)\n\s*\2(?=\n|$)/g, (all, quote: string, _end, after: string, body: string, at: number) => {
    const before = command.slice(command.lastIndexOf('\n', at) + 1, at);
    if ((before.match(/"/g)?.length ?? 0) % 2 || (before.match(/'/g)?.length ?? 0) % 2 || /(^|\s)#/.test(before)) return all;
    return !quote && /\$\(|`/.test(body) ? `${after}; $(x)` : after;
  }).slice(0, 20_000);
  const seen = new Set(commandLines(text).flatMap(pieces).flatMap(phrasesOf));
  const all = [...seen].sort((a, b) => weight(a) - weight(b));
  if (all.length === 0) return 'Run a command';
  const named = all.length <= 3 ? all : all.slice(0, 2);
  const rest = all.length - named.length;
  const list = rest > 0 ? `${named.join(', ')} and ${rest} other things` : named.length > 1 ? `${named.slice(0, -1).join(', ')} and ${named[named.length - 1]}` : named[0];
  return list.replace(/^./, (c) => c.toUpperCase());
}
