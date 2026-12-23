import { DESTRUCTIVE_DENY_LIST, type PermissionDecision } from '../../shared/permission-types';
import { ruleMatches } from '../../shared/subject-glob';
import { withinLimit, type Allowance } from '../../shared/work-limit';
import { baseName, commandIndex, FIND_EXEC, INTERPRETERS, SHELL_FEEDERS, splitHeredocs, tokenize, type Word } from '../../shared/shell-words';

const SUDO = new Set(['sudo']);

/**
 * A broad admin grant covers one sudo command, not whatever a shell chains onto it:
 * compound or indirect calls still ask.
 */
function canWaiveAdminAsk(command: string): boolean {
  const { text, bodies } = splitHeredocs(command);
  const { tokens, nested } = tokenize(text, process.platform !== 'win32');
  if (bodies.length || nested.length || tokens.some(token => token.op)) return false;
  const words = tokens as Word[];
  const sudo = words[commandIndex(words, SUDO)];
  const index = commandIndex(words);
  const executable = words[index];
  if (!sudo || baseName(sudo.value) !== 'sudo' || !executable || executable.vars.length || executable.subs.length) return false;
  const name = baseName(executable.value);
  const args = words.slice(index + 1);
  // Attached flags (-eCODE, --eval=CODE), stdin and script files all run indirect
  // code. An unrecognized flag does not make an interpreter safe.
  const family = name === 'nodejs' ? 'node' : name.replace(/\d+(?:\.\d+)*$/, '');
  if (INTERPRETERS.has(name) || INTERPRETERS.has(family) || SHELL_FEEDERS.has(family) || name === 'eval') return false;
  if (name === 'find' && args.some(arg => FIND_EXEC.has(arg.value))) return false;
  // Normalize executable paths and wrappers first. Git global options may precede the subcommand.
  if (name === 'git' && (args.some(arg => arg.value === 'push') ||
    (args.some(arg => arg.value === 'reset') && args.some(arg => arg.value === '--hard')))) return false;
  const canonical = [name, ...args.map(arg => arg.value)].join(' ');
  return !DESTRUCTIVE_DENY_LIST.some(rule => !rule.pattern?.includes('sudo ') &&
    (ruleMatches(rule, command) || ruleMatches(rule, canonical)));
}

/**
 * Waives only the admin ask. Explicit denies and protected paths remain; an exact
 * remembered approval may cover a compound command.
 */
export function applyAdminApproval(configured: PermissionDecision, command: string, allowed: boolean, work?: Allowance): PermissionDecision {
  if (!allowed || configured.action === 'deny') return configured;
  return configured.passwordlessAdminExact === true || withinLimit(() => canWaiveAdminAsk(command), () => false, work)
    ? { ...configured, action: 'allow', denyListed: false }
    : { ...configured, action: 'ask', denyListed: true };
}
