import type { PermissionRule } from '../../../shared/permission-types';
import { describeBashRule } from '../../../shared/bash-grant-shapes';
import { narrowedGrantNote } from '../../../shared/bash-risky-variants';
import { runsWhatComesIn } from '../../../shared/shell-words';
import { wildcardGrantCovers } from '../../../shared/subject-glob';
import { wildcardMatches } from '../../../shared/wildcard-match';

export interface RuleDescription {
  /** Plain-language action. A scoped Bash grant carries the whole sentence and no `subject`. */
  verb: string;
  subject?: string;
  /**
   * 'exact' = one literal command or path; 'wide' = a pattern; 'tool-wide' = every use of the
   * tool, which the UI must show as visibly broader.
   */
  width: 'exact' | 'wide' | 'tool-wide';
}

// Tool ids are turned into sentences: the users are non-developers.
const VERBS: Record<string, string> = {
  Bash: 'Run',
  AdminFullAuto: 'Run passwordless admin commands in Full Auto',
  Edit: 'Edit',
  Write: 'Create or overwrite',
  Read: 'Read',
  Glob: 'Search for files in',
  Grep: 'Search the contents of',
  WebFetch: 'Visit',
  WebSearch: 'Search the web for',
  Skill: 'Load the skill',
  NotebookEdit: 'Edit the notebook',
  TodoWrite: 'Update the to-do list',
  // '*' is rule syntax and is never rendered.
  '*': 'Do anything',
};

// Mirrors SpecialistDefinition.displayName (specialists/registry.ts in main), which the
// renderer cannot import at runtime.
const SPECIALIST_DISPLAY_NAMES: Record<string, string> = {
  explorer: 'Explorer',
  researcher: 'Researcher',
  reviewer: 'Reviewer',
  worker: 'Worker',
};

/** An unmirrored specialist still reads as a capitalized name. */
function specialistDisplayName(agentType: string): string {
  return SPECIALIST_DISPLAY_NAMES[agentType] ?? agentType.charAt(0).toUpperCase() + agentType.slice(1);
}

export function describeRule(rule: PermissionRule): RuleDescription {
  const described = describeRuleBody(rule);
  // A specialist-keyed rule is a specialist's grant, not the assistant's: say so.
  if (rule.specialist === undefined) return described;
  const lowered = described.verb.charAt(0).toLowerCase() + described.verb.slice(1);
  return { ...described, verb: `Let the ${specialistDisplayName(rule.specialist)} specialist ${lowered}` };
}

function describeRuleBody(rule: PermissionRule): RuleDescription {
  // A missing `match` is a legacy rule, which PermissionStore reads as 'exact'.
  const width: RuleDescription['width'] =
    rule.pattern === undefined ? 'tool-wide'
      : rule.match === 'glob' || rule.match === 'download-host' || rule.match === 'folder' ? 'wide' : 'exact';

  // MCP: `mcp__{server}__{tool}`, split on the FIRST '__'. Never 'tool-wide': MCP has no
  // pattern axis, so a missing pattern is not a widening.
  const mcp = /^mcp__(.+?)__(.+)$/.exec(rule.tool);
  if (mcp) {
    return { verb: `Use the ${mcp[2]} tool from the ${mcp[1]} connection`, width: 'exact' };
  }

  // Task's pattern is `${charter}:${work_dir}` (task.ts permissionSubject): strip the charter
  // and say "specialists", never raw syntax or "Task".
  if (rule.tool === 'Task') {
    if (rule.pattern === undefined) {
      return { verb: 'Let specialists work anywhere in this project', width: 'tool-wide' };
    }
    // A file-defined helper's subject is `charter:[dir:]file:<id>@<hash>`. Handled first, or it
    // reads as a directory. `[^@]+` for the hash, which can be the literal 'unverified'.
    const filed = /^(read-only|read-write):(?:(.*):)?file:([^@]+)@[^@]+$/.exec(rule.pattern);
    if (filed) {
      const [, charter, dir, id] = filed;
      const verb = charter === 'read-write'
        ? `Let the ${id} specialist edit files`
        : `Let the ${id} specialist work`;
      // No directory in the pattern IS the all-projects grant.
      return dir
        ? { verb: `${verb} in`, subject: dir, width: 'exact' }
        : { verb: `${verb} in every project`, width: 'exact' };
    }
    if (rule.pattern.startsWith('read-only:')) {
      return { verb: 'Let a read-only specialist work in', subject: rule.pattern.slice('read-only:'.length), width: 'exact' };
    }
    if (rule.pattern.startsWith('read-write:')) {
      return { verb: 'Let a specialist edit files in', subject: rule.pattern.slice('read-write:'.length), width: 'exact' };
    }
    // Only for an unresolvable agent name, which execute() refuses; still render something sane.
    return { verb: 'Let a specialist work in', subject: rule.pattern, width: 'exact' };
  }

  // A scoped Bash grant already is a sentence. A pattern that module did not produce falls
  // through, rather than getting an invented one.
  if (rule.tool === 'Bash' && width === 'wide' && rule.pattern !== undefined) {
    const phrase = describeBashRule(rule);
    if (phrase) return { verb: phrase, width };
  }
  // A folder-wide edit grant ('.' = the project folder) needs a sentence, not a path.
  if (rule.match === 'folder' && rule.pattern !== undefined && (rule.tool === 'Edit' || rule.tool === 'Write')) {
    const where = rule.pattern === '.' ? 'the project folder' : rule.pattern;
    return { verb: rule.tool === 'Edit' ? `Edit files directly in ${where}` : `Create files directly in ${where}`, width };
  }

  const base = VERBS[rule.tool] ?? `Use ${rule.tool}`;
  // Nothing writes deny rules today, but the type allows one: show it as a block.
  const verb = rule.action === 'deny' ? (rule.tool === 'Bash' ? 'Never run' : `Never ${base.toLowerCase()}`) : base;
  return { verb, subject: rule.pattern, width };
}

// Grouping lives here so there is one table of tool ids.

/**
 * Settings → Permissions files approvals by what they let the assistant DO; `other` catches
 * new tools so none vanish.
 */
export type RuleKind = 'commands' | 'files' | 'connections' | 'other';

/** Broadest consequence first. */
export const RULE_KIND_ORDER: readonly RuleKind[] = ['commands', 'files', 'connections', 'other'];

export const RULE_KIND_LABEL: Record<RuleKind, string> = {
  commands: 'Commands',
  files: 'File changes',
  connections: 'Connections',
  other: 'Other',
};

const KIND_BY_TOOL: Record<string, RuleKind> = {
  Bash: 'commands',
  AdminFullAuto: 'commands',
  Edit: 'files',
  Write: 'files',
  NotebookEdit: 'files',
  WebFetch: 'connections',
  WebSearch: 'connections',
  // A specialist can run commands and edit files, so it ranks with Bash.
  Task: 'commands',
  // Read-only tools fall to `other`. The comment-writing tools are `files`: any remembered rule
  // for them means writing into a real Word or Excel file.
  ReplyToComment: 'files',
  ResolveComment: 'files',
  ReopenComment: 'files',
  AddComment: 'files',
  MoveComment: 'files',
};

export function ruleKind(rule: PermissionRule): RuleKind {
  // Every MCP tool is an outside connection.
  if (rule.tool.startsWith('mcp__')) return 'connections';
  return KIND_BY_TOOL[rule.tool] ?? 'other';
}

/** What a pattern-less grant covers; `describeRule` only reports that it is tool-wide. */
export function broadNote(tool: string): string {
  if (tool === '*') return 'Covers everything the assistant can do, not just the one thing it first asked about.';
  if (tool === 'Bash') return 'Covers every command, not just the one it first asked about.';
  if (tool === 'AdminFullAuto') return 'Covers passwordless admin commands in every project, only in Full Auto. Password entry still prompts when needed.';
  if (KIND_BY_TOOL[tool] === 'files' || tool === 'Read') {
    return 'Covers every file, not just the one it first asked about.';
  }
  return 'Covers every use of this tool, not just the one it first asked about.';
}

/**
 * Grants saved before this date also covered uploads and setup scripts. A date, not a flag:
 * the engine narrows at decision time, and a grant with no grantedAt is older still.
 */
const GRANT_NARROWING_DATE = '2026-10-31';

/** The sentence for an older grant that now covers less, or null. */
export function narrowedNote(rule: PermissionRule & { grantedAt?: string }): string | null {
  if (rule.tool !== 'Bash' || rule.match !== 'glob' || rule.action !== 'allow' || rule.pattern === undefined) return null;
  if (rule.grantedAt && rule.grantedAt >= GRANT_NARROWING_DATE) return null;
  return narrowedGrantNote(rule.pattern, (pattern, subject) => wildcardGrantCovers(pattern, subject));
}

/** A saved bare `bash` or `python3` runs any text, so it no longer counts (subject-glob.ts). */
export function anyTextNote(rule: PermissionRule): string | null {
  if (rule.tool !== 'Bash' || rule.action !== 'allow' || rule.pattern === undefined) return null;
  if (rule.match === 'exact') return runsWhatComesIn(rule.pattern) ? 'No longer used. This runs whatever it is given, so it now asks each time.' : null;
  if (rule.match !== 'glob') return null;
  // A wildcard still counts, but not for a program it names with no script.
  const front = rule.pattern.endsWith('*') ? rule.pattern.slice(0, -1).trimEnd() : null;
  if (front === null) return null;
  // `-i` first: python reads code as typed with -i, php with -a.
  const example = [`${front} -i`, `${front} -a`, front, ...['python', 'bash', 'python3', 'node', 'sh'].map((name) => `${front} ${name}`.trim())]
    .find((command) => command !== '' && wildcardMatches(rule.pattern!, command) && runsWhatComesIn(command));
  return example ? `Still used, except for commands like “${example}”: those run any text they are given, so they now ask each time.` : null;
}

/** Older curl/wget "Always allow" rows still cover any website (new ones cover one); say so. */
export function wideDownloadNote(rule: PermissionRule): string | null {
  if (rule.tool !== 'Bash' || rule.match !== 'glob' || rule.action !== 'allow') return null;
  if (rule.pattern !== 'curl*' && rule.pattern !== 'wget*') return null;
  return 'Covers downloads from any website. New download choices cover one website only. Remove this to be asked again.';
}
