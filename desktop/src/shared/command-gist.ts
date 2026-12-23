// What a command does in general words ("Search files, read files and run a Python script"), for one command-title.ts
// does not know and the assistant did not describe. It names kinds of work, never a target, and everything it does not
// recognise is said to be run: it may be vague, but it leaves no part out.
import { commandLines } from './command-lines';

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
/** Said first, whatever the order they run in: a title must not bury them behind "and 3 more". */
const WEIGHTY = ['delete files', 'run something as administrator', ...GROUPS.slice(1, 9).map(([phrase]) => phrase).filter((p) => p !== 'run something as administrator'), 'change files'];
const weight = (phrase: string) => (WEIGHTY.indexOf(phrase) + WEIGHTY.length + 1) % (WEIGHTY.length + 1);
/** Setting up, waiting and printing: true, but not what the command is for. */
const QUIET = new Set(['cd', 'echo', 'printf', 'sleep', 'export', 'set', 'true', 'false', ':', 'test', '[', 'wait', 'date', 'exit', 'pushd', 'popd', 'unset', 'local', 'read']);
const PREFIX = new Set(['time', 'nice', 'nohup', 'command', 'builtin', 'then', 'do', 'else', '!', 'stdbuf', 'setsid']);

/** The parts of one line that each start a program; a part fed by a pipe keeps its `|`. */
function pieces(line: string): string[] {
  const bare = line.replace(/\d?>&\d|&>{1,2}\s*\/dev\/null|\d?>{1,2}\s*\/dev\/null/g, ' ').replace(/\\[\s\S]/g, 'x').replace(/'[^']*'/g, 'x').replace(/"[^"]*"/g, (q) => (/\$\(|`/.test(q) ? ' $(x) ' : 'x'));
  return bare.replace(/\|\|/g, ';').replace(/\|&?/g, ';|').split(/&&?|;|\n/).map((p) => p.trim()).filter((p) => p && p !== '|');
}

function phrasesOf(piece: string): string[] {
  const out: string[] = [];
  const fed = piece[0] === '|';
  let words = piece.replace(/^\|\s*/, '').split(/\s+/);
  while (words.length && (/^\w+\+?=/.test(words[0]) || PREFIX.has(words[0]) || words[0] === 'timeout')) {
    words = words[0] === 'timeout' ? words.slice(1).filter((w, i, all) => !(all.slice(0, i + 1).every((x) => /^-|^[\d.]+[smhd]?$/.test(x)))) : words.slice(1);
  }
  const program = (words[0] ?? '').replace(/^[({]+/, '').split('/').pop() ?? '';
  if (/^(for|while|until|if|case|function|select)$/.test(program) || /\$\(|`|<\(/.test(piece)) out.push('run a script');
  else if (/^(done|fi|esac|\}|\)|)$/.test(program) || QUIET.has(program)) { /* nothing of its own */ }
  else if ((program === 'sed' || program === 'perl') && words.some((w) => /^-\w*i/.test(w))) out.push('change files');
  // After a pipe these only trim what the part before them printed.
  else if (fed && (program === 'sed' || program === 'grep' || program === 'rg' || PHRASE.get(program) === 'read files')) { /* nothing of its own */ }
  else if (program === 'sed') out.push('read files');
  else out.push(PHRASE.get(program) ?? (/^[\w.+-]{1,24}$/.test(program) ? `run ${program}` : 'run a script'));
  if (/(^|[^>])>{1,2}\s*[^\s>&]/.test(piece)) out.push('write files');
  if (/\s-delete\b|\s-exec\b/.test(piece) && program === 'find') out.push(/-delete\b|\brm\b/.test(piece) ? 'delete files' : 'run a script');
  return out;
}

/** Never empty: "Run a command" when nothing in it says more. */
export function commandGist(command: string): string {
  // A document typed into a command is its input, not more commands.
  const text = command.replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?\n\s*\2(?=\n|$)/g, '$3').slice(0, 20_000);
  const seen = new Set(commandLines(text).flatMap(pieces).flatMap(phrasesOf));
  const all = [...seen].sort((a, b) => weight(a) - weight(b));
  if (all.length === 0) return 'Run a command';
  const named = all.length <= 3 ? all : all.slice(0, 2);
  const rest = all.length - named.length;
  const list = rest > 0 ? `${named.join(', ')} and ${rest} other things` : named.length > 1 ? `${named.slice(0, -1).join(', ')} and ${named[named.length - 1]}` : named[0];
  return list.replace(/^./, (c) => c.toUpperCase());
}
