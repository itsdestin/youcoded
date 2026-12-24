import { browserToolOf } from '../../shared/browser-types';
import { ToolCallState } from '../../shared/types';
import { didNotRun, toolOutcome } from './tool-outcome';
import { isSessionMessage } from '../components/management-labels';
import { appToolOf } from './app-tool-words';
import { commandWork, pushedTo } from './command-work';

// Plain-language headline for a collapsed tool group (2+ calls in one bubble), e.g.
// "created 2 files and ran 3 commands".

interface KindPhrasing {
  /** Everything in this bucket has finished (success or failure) — past tense. */
  done: (count: number) => string;
  /** At least one item in this bucket is still running — gerund. */
  active: (count: number) => string;
  /** Every item failed or was refused; only kinds whose done words claim a change need it. */
  notDone?: (count: number) => string;
  /** Every item was refused before it ran; a failed one of these kinds still ran. */
  refused?: (count: number) => string;
}

// Friendly MCP server names; unlisted slugs are title-cased.
const FRIENDLY_MCP_SERVER: Record<string, string> = {
  gmail: 'Gmail',
  'google-services': 'Google',
  todoist: 'Todoist',
  'windows-control': 'your computer',
};

function titleCaseServer(slug: string): string {
  return slug.replace(/[-_]/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

const OWN_FILES = 'Looked in its own files';

const KIND_TABLE: Record<string, KindPhrasing> = {
  Bash: {
    done: (n) => (n === 1 ? 'ran a command' : `ran ${n} commands`),
    active: (n) => (n === 1 ? 'running a command' : `running ${n} commands`),
    refused: (n) => (n === 1 ? "didn't run a command" : `didn't run ${n} commands`),
  },
  // What a command was for (command-work.ts).
  'work:test': {
    done: (n) => (n === 1 ? 'ran the tests' : n === 2 ? 'tested twice' : `tested ${n} times`),
    active: () => 'running the tests',
  },
  'work:build': {
    done: (n) => (n === 1 ? 'ran the build' : n === 2 ? 'ran the build twice' : `ran the build ${n} times`),
    active: () => 'running the build',
  },
  'work:install': { done: () => 'installed packages', active: () => 'installing packages' },
  'work:push': { done: () => 'pushed the code', active: () => 'pushing the code' },
  Read: {
    done: (n) => (n === 1 ? 'read a file' : `read ${n} files`),
    active: (n) => (n === 1 ? 'reading a file' : `reading ${n} files`),
    refused: (n) => (n === 1 ? "didn't read a file" : `didn't read ${n} files`),
  },
  // Antigravity reading its own files: not work on the person's files, so no count.
  [OWN_FILES]: { done: () => 'looked in its own files', active: () => 'looking in its own files' },
  Write: {
    done: (n) => (n === 1 ? 'created a file' : `created ${n} files`),
    active: (n) => (n === 1 ? 'creating a file' : `creating ${n} files`),
    notDone: (n) => (n === 1 ? "didn't create a file" : `didn't create ${n} files`),
  },
  // A write that is allowed to replace what is there (callKindKey): whether it did is not known, so neither "created" nor "replaced".
  'write-over': {
    done: (n) => (n === 1 ? 'wrote a file' : `wrote ${n} files`),
    active: (n) => (n === 1 ? 'writing a file' : `writing ${n} files`),
    notDone: (n) => (n === 1 ? "didn't write a file" : `didn't write ${n} files`),
  },
  'write-replaced': {
    done: (n) => (n === 1 ? 'replaced a file' : `replaced ${n} files`),
    active: (n) => (n === 1 ? 'replacing a file' : `replacing ${n} files`),
  },
  Edit: {
    done: (n) => (n === 1 ? 'edited a file' : `edited ${n} files`),
    active: (n) => (n === 1 ? 'editing a file' : `editing ${n} files`),
    notDone: (n) => (n === 1 ? "didn't edit a file" : `didn't edit ${n} files`),
  },
  Grep: {
    done: (n) => (n === 1 ? 'searched the code' : `ran ${n} code searches`),
    active: (n) => (n === 1 ? 'searching the code' : `running ${n} code searches`),
    refused: () => "didn't search the code",
  },
  Glob: {
    done: (n) => (n === 1 ? 'looked for files' : `ran ${n} file searches`),
    active: (n) => (n === 1 ? 'looking for files' : `running ${n} file searches`),
    refused: () => "didn't look for files",
  },
  WebSearch: {
    done: (n) => (n === 1 ? 'searched the web' : `ran ${n} web searches`),
    active: (n) => (n === 1 ? 'searching the web' : `running ${n} web searches`),
    refused: () => "didn't search the web",
    notDone: (n) => (n === 1 ? "couldn't search the web" : `couldn't run ${n} web searches`),
  },
  WebFetch: {
    done: (n) => (n === 1 ? 'opened a webpage' : `opened ${n} webpages`),
    active: (n) => (n === 1 ? 'opening a webpage' : `opening ${n} webpages`),
    refused: (n) => (n === 1 ? "didn't open a webpage" : `didn't open ${n} webpages`),
  },
  Task: {
    done: (n) => (n === 1 ? 'brought in a specialist' : `brought in ${n} specialists`),
    active: (n) => (n === 1 ? 'bringing in a specialist' : `bringing in ${n} specialists`),
    refused: (n) => (n === 1 ? "didn't bring in a specialist" : `didn't bring in ${n} specialists`),
  },
  AskAgent: {
    done: (n) => (n === 1 ? 'asked another agent' : `asked other agents ${n} times`),
    active: (n) => (n === 1 ? 'asking another agent' : `asking other agents ${n} times`),
  },
  Agent: {
    done: (n) => (n === 1 ? 'ran a specialist' : `ran ${n} specialists`),
    active: (n) => (n === 1 ? 'running a specialist' : `running ${n} specialists`),
  },
  // Managing helpers and background work: a status check or note must not read as a hire.
  'specialist-check': {
    done: (n) => (n === 1 ? 'checked on its specialists' : `checked on its specialists ${n} times`),
    active: () => 'checking on its specialists',
  },
  'specialist-note': {
    done: (n) => (n === 1 ? 'sent a note to a specialist' : `sent ${n} notes to specialists`),
    active: (n) => (n === 1 ? 'sending a note to a specialist' : `sending ${n} notes to specialists`),
  },
  'specialist-resume': {
    done: (n) => (n === 1 ? 'resumed a specialist' : `resumed ${n} specialists`),
    active: (n) => (n === 1 ? 'resuming a specialist' : `resuming ${n} specialists`),
  },
  // A task_id call in flight: only its result says note or resume, so name neither.
  'specialist-followup': {
    done: (n) => (n === 1 ? 'followed up with a specialist' : `followed up with specialists ${n} times`),
    active: (n) => (n === 1 ? 'following up with a specialist' : `following up with specialists ${n} times`),
  },
  'specialist-stop': {
    done: (n) => (n === 1 ? 'stopped a specialist' : `stopped ${n} specialists`),
    active: (n) => (n === 1 ? 'stopping a specialist' : `stopping ${n} specialists`),
  },
  'helper-message': {
    done: (n) => (n === 1 ? 'sent a note to a specialist' : `sent ${n} notes to specialists`),
    active: (n) => (n === 1 ? 'sending a note to a specialist' : `sending ${n} notes to specialists`),
  },
  'session-message': {
    done: (n) => (n === 1 ? 'messaged another session' : `sent ${n} messages to other sessions`),
    active: (n) => (n === 1 ? 'messaging another session' : `messaging other sessions`),
  },
  ListAgents: {
    done: () => 'looked up your other sessions',
    active: () => 'looking up your other sessions',
  },
  'background-check': {
    done: (n) => (n === 1 ? 'checked on a background task' : `checked on background tasks ${n} times`),
    active: () => 'checking on a background task',
  },
  'background-stop': {
    done: (n) => (n === 1 ? 'stopped a background task' : `stopped ${n} background tasks`),
    active: (n) => (n === 1 ? 'stopping a background task' : `stopping ${n} background tasks`),
  },
  Monitor: {
    done: (n) => (n === 1 ? 'watched for something' : `watched for ${n} things`),
    active: (n) => (n === 1 ? 'watching for something' : `watching for ${n} things`),
  },
  ScheduleWakeup: {
    done: () => 'set a time to check back',
    active: () => 'setting a time to check back',
  },
  Workflow: {
    done: (n) => (n === 1 ? 'ran a workflow' : `ran ${n} workflows`),
    active: (n) => (n === 1 ? 'running a workflow' : `running ${n} workflows`),
  },
  AskUserQuestion: {
    done: (n) => (n === 1 ? 'asked you a question' : `asked you ${n} questions`),
    active: (n) => (n === 1 ? 'asking you a question' : `asking you ${n} questions`),
  },
  ExitPlanMode: {
    done: () => 'put together a plan',
    active: () => 'putting together a plan',
  },
  // TaskCreate/TaskUpdate share one bucket.
  todo: {
    done: () => 'updated its to-do list',
    active: () => 'updating its to-do list',
  },
  // Synthetic permission asks, one bucket.
  checkin: {
    done: () => 'checked in with you',
    active: () => 'checking in with you',
  },
  // Every Browser step is one kind, whatever its MCP name.
  browser: {
    done: (n) => (n === 1 ? 'used the browser' : `used the browser ${n} times`),
    active: (n) => (n === 1 ? 'using the browser' : `using the browser ${n} times`),
  },
  // YouCoded's own tools (utils/app-tool-words.ts).
  comments: {
    done: (n) => (n === 1 ? 'worked on comments' : `worked on comments ${n} times`),
    active: () => 'working on comments',
  },
  // The page tools say what they did to a page, not "used your pages": in a page's own chat that line is
  // the record of the change.
  'pages:ReadPageData': {
    done: (n) => (n === 1 ? "read the page's information" : `read the page's information ${n} times`),
    active: () => "reading the page's information",
  },
  'pages:UpdatePageData': {
    done: (n) => (n === 1 ? "changed the page's information" : `changed the page's information ${n} times`),
    active: () => "changing the page's information",
  },
  'pages:ListPages': {
    done: () => 'looked at your pages',
    active: () => 'looking at your pages',
  },
  'pages:ProposeAutomation': {
    done: (n) => (n === 1 ? 'drafted an automation' : `drafted ${n} automations`),
    active: (n) => (n === 1 ? 'drafting an automation' : `drafting ${n} automations`),
  },
};

/** Which phrase bucket one of YouCoded's own tools falls in: comments share one, each page tool has its own. */
function appKindKey(own: NonNullable<ReturnType<typeof appToolOf>>): string {
  return own.kind === 'pages' ? `pages:${own.bare}` : own.kind;
}

function mcpPhrasing(server: string): KindPhrasing {
  const name = FRIENDLY_MCP_SERVER[server] ?? (server ? titleCaseServer(server) : 'a tool');
  return {
    done: (n) => (n === 1 ? `used ${name}` : `used ${name} ${n} times`),
    active: (n) => (n === 1 ? `using ${name}` : `using ${name} ${n} times`),
  };
}

// The phrase bucket for a tool name; MCP actions group by server.
function kindKey(toolName: string): string {
  if (toolName === 'TaskCreate' || toolName === 'TaskUpdate' || toolName === 'TodoWrite'
    || toolName === 'TaskList' || toolName === 'TaskGet') return 'todo';
  if (toolName === 'TaskOutput' || toolName === 'BashOutput') return 'background-check';
  if (toolName === 'TaskStop' || toolName === 'KillShell') return 'background-stop';
  if (toolName === 'SendMessage') return 'helper-message';
  if (toolName === 'max_steps' || toolName === 'doom_loop') return 'checkin';
  if (browserToolOf(toolName)) return 'browser';
  const own = appToolOf(toolName);
  if (own) return appKindKey(own);
  if (toolName.startsWith('mcp__')) return `mcp:${toolName.slice(5).split('__')[0] || ''}`;
  return toolName;
}

/** Whether a finished Write made a new file or replaced one. Only the result says (Claude Code's and the
 *  native Write tool's wordings); null for anything else, so it is never guessed as new. */
export function writeOutcome(response: string | undefined): 'created' | 'replaced' | null {
  const r = (response ?? '').trimStart();
  if (/^File created successfully\b/.test(r) || /^Created\s/.test(r)) return 'created';
  if (/^The file .* has been (?:updated|overwritten)\b/s.test(r) || /^Overwrote\s/.test(r)) return 'replaced';
  return null;
}

/** Was the write allowed to replace or append? Then not "created" (only Antigravity says). */
function mayReplaceFile(input: Record<string, unknown> | undefined): boolean {
  const others = input?.otherArguments as Record<string, unknown> | undefined;
  return others?.Overwrite === true || others?.Append === true;
}

/** The phrase bucket for a Write: the result says when it replaced a file; before that only the input can hint. */
export function writeKindKey(t: Pick<ToolCallState, 'input' | 'response' | 'status'>): 'Write' | 'write-over' | 'write-replaced' {
  const outcome = t.status === 'complete' ? writeOutcome(t.response) : null;
  if (outcome) return outcome === 'replaced' ? 'write-replaced' : 'Write';
  return mayReplaceFile(t.input) ? 'write-over' : 'Write';
}

// The two notices the native engine writes on a cut result (tool-result-room.ts, truncate.ts composeNotice).
const ROOM_CUT_RE = /\n\[(?:truncated — [\d,]+ (?:more characters|characters from the middle) were dropped|output truncated: showing )/;
const MORE_LEFT_RE = /\n\[showing (?:\d+ of \d+ chars, and )?\d+ of \d+ (?:pages|lines) — [^\n]*\]\s*$/;

type ReadCall = Pick<ToolCallState, 'toolName' | 'input' | 'response' | 'status'>;

/**
 * Did this Read hand the assistant only part of the file? Cut to fit the model counts always. A first page-sized
 * answer counts when nobody asked for a range and no later call in `others` went on to read more of the file.
 */
export function isPartialRead(t: ReadCall, others: readonly ReadCall[] = []): boolean {
  if (t.toolName !== 'Read' || t.status !== 'complete' || typeof t.response !== 'string') return false;
  if (ROOM_CUT_RE.test(t.response)) return true;
  const ranged = (i: Record<string, unknown> | undefined) => i?.offset != null || i?.limit != null || i?.pages != null;
  if (ranged(t.input) || !MORE_LEFT_RE.test(t.response)) return false;
  return !others.slice(others.indexOf(t) + 1).some((o) => o.toolName === 'Read' && o.input?.file_path === t.input?.file_path && ranged(o.input));
}

/** "read 3 files", "read part of 7 files", "read 12 files, 7 only in part". */
function readDone(items: ToolCallState[], all: ToolCallState[]): string {
  const part = items.filter((t) => isPartialRead(t, all)).length;
  const n = items.length;
  if (part === 0) return KIND_TABLE.Read.done(n);
  if (part === n) return n === 1 ? 'read part of a file' : `read part of ${n} files`;
  return `${KIND_TABLE.Read.done(n)}, ${part} only in part`;
}

/** A CALL's bucket: Task is a hire only with no `task_id` and not `list`; otherwise its
*  result says note ("Steer delivered to …") or resume (tools/task.ts). */
function callKindKey(t: Pick<ToolCallState, 'toolName' | 'input' | 'response' | 'status'>): string {
  // A message to another session is not a sub-agent note.
  if (isSessionMessage(t)) return 'session-message';
  if (t.toolName === 'Write') return writeKindKey(t);
  if (t.toolName === 'MakeDocument') return 'Write';
  if (t.toolName !== 'Task') return kindKey(t.toolName);
  const input = t.input ?? {};
  if (input.list === true && !input.task_id) return 'specialist-check';
  if (!input.task_id) return 'Task';
  if (input.interrupt === true) return 'specialist-stop';
  if (t.status === 'running') return 'specialist-followup';
  const resp = t.status === 'complete' ? (t.response ?? '') : '';
  return resp && !resp.startsWith('Steer delivered') ? 'specialist-resume' : 'specialist-note';
}

/** Every bucket a call belongs to: a command that tests and then pushes is both. */
function callKindKeys(t: ToolCallState): string[] {
  const work = commandWork(t).map((k) => (k === 'search' ? 'Grep' : k === 'find' ? 'Glob' : `work:${k}`));
  return work.length ? work : [callKindKey(t)];
}

const CHANGES = new Set(['Edit', 'Write', 'write-over', 'write-replaced']);
/** Steps on the way to a result: named only while there is room. */
const ON_THE_WAY = ['Grep', 'Glob', 'Bash'];
const LEAST = ['Read', 'todo', 'background-check', OWN_FILES];
const MOST_NAMED = 3;

/** Where a kind stands in the sentence: looked, changed, checked, published. */
function standing(key: string): number {
  if (key === 'Grep' || key === 'Glob' || key === 'Read') return 0;
  if (CHANGES.has(key)) return 1;
  return { 'work:install': 2, 'work:test': 4, 'work:build': 5, Bash: 6, 'work:push': 7 }[key] ?? 3;
}

/** The kinds the line names, in the order it says them. The rest are in the opened list. */
function pickKinds(order: readonly string[], reasoned: boolean): { named: string[]; reasoned: boolean } {
  const matters = order.filter((k) => !ON_THE_WAY.includes(k) && !LEAST.includes(k));
  const first = (k: string) => (CHANGES.has(k) ? 0 : k === 'work:push' ? 1 : k === 'work:test' ? 2 : k.startsWith('work:') ? 4 : 3);
  const picked = new Set([...matters].sort((a, b) => first(a) - first(b)).slice(0, MOST_NAMED));
  for (const k of order) if (ON_THE_WAY.includes(k) && picked.size < MOST_NAMED) picked.add(k);
  for (const k of order) if (LEAST.includes(k) && picked.size < 2) picked.add(k);
  const named = order.filter((k) => picked.has(k));
  if (named.some((k) => CHANGES.has(k) || k.startsWith('work:'))) named.sort((a, b) => standing(a) - standing(b));
  return { named, reasoned: reasoned && named.length < 2 };
}

/** "pushed to master" when every push went to one named branch. */
function pushDone(items: ToolCallState[]): string {
  const to = new Set(items.map(pushedTo));
  const [only] = to;
  return to.size === 1 && only ? `pushed to ${only}` : 'pushed the code';
}

/** Files, not edits: five changes to one file are one file edited. */
const filesIn = (items: ToolCallState[]) => new Set(items.map((t) => (typeof t.input?.file_path === 'string' && t.input.file_path) || t.toolUseId)).size;

function phrasingFor(toolName: string, key = kindKey(toolName)): KindPhrasing {
  if (browserToolOf(toolName)) return KIND_TABLE.browser;
  const own = appToolOf(toolName);
  if (own) return KIND_TABLE[appKindKey(own)];
  if (toolName.startsWith('mcp__')) return mcpPhrasing(toolName.slice(5).split('__')[0] || '');
  return (
    KIND_TABLE[key] ??
    // Unknown/future tool: generic fallback.
    { done: (n) => (n === 1 ? 'used a tool' : `used tools ${n} times`), active: (n) => (n === 1 ? 'using a tool' : `using tools ${n} times`) }
  );
}

function joinWithAnd(parts: string[]): string {
  if (parts.length === 0) return '';
  if (parts.length === 1) return parts[0];
  if (parts.length === 2) return `${parts[0]} and ${parts[1]}`;
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

function capitalize(s: string): string {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

/** A single card's words for a call that was refused before it ran. */
export function toolRefusedLabel(toolName: string): string {
  const phrasing = phrasingFor(toolName);
  return capitalize((phrasing.refused ?? phrasing.notDone)?.(1) ?? "didn't run");
}

/** Did this call never happen? A file change that failed or was cut off did not; neither did a hire stopped before
 *  any helper existed. A stopped command may have run part way. */
function didNotHappen(t: ToolCallState, phrasing: KindPhrasing, key: string): boolean {
  if (didNotRun(t)) return true;
  const outcome = toolOutcome(t);
  if (phrasing.notDone) return outcome === 'failed' || outcome === 'stopped';
  return key === 'Task' && outcome === 'stopped' && !t.specialistRun;
}

/** The group's verb for a single card ("Ran a command" / "Running a command"); the detail
*  belongs in the card's detail line. */
export function toolActionLabel(toolName: string, active: boolean, failed = false): string {
  const phrasing = phrasingFor(toolName);
  return capitalize(active ? phrasing.active(1) : failed && phrasing.notDone ? phrasing.notDone(1) : phrasing.done(1));
}

/** Where dropping "ing" is not enough. */
const PLAIN_VERB: Record<string, string> = {
  running: 'run', putting: 'put', setting: 'set', stopping: 'stop', using: 'use', writing: 'write', creating: 'create',
  replacing: 'replace', messaging: 'message', resuming: 'resume', changing: 'change', updating: 'update', making: 'make',
};

/** "run a command", for "Wren wants to …". */
export function toolWantLabel(toolName: string): string {
  return phrasingFor(toolName).active(1).replace(/^[a-z]+ing\b/, (verb) => PLAIN_VERB[verb] ?? verb.slice(0, -3));
}

// Same rule (tool-outcome.ts) as the group icon, so they never disagree.
const isRunning = (t: ToolCallState): boolean => toolOutcome(t) === 'running';
const isDone = (t: ToolCallState): boolean => toolOutcome(t) === 'completed';

/**
* The group headline; CollapsedToolGroup adds the stopped / waiting suffixes.
* Nothing running: what came of it, up to 3 kinds. Something running: every
* running kind, then "(+N completed)".
*/
export function buildToolGroupHeadline(tools: ToolCallState[], reasoned = false): string {
  const order: string[] = [];
  const buckets = new Map<string, ToolCallState[]>();
  for (const t of tools) {
    for (const key of callKindKeys(t)) {
      if (!buckets.has(key)) {
        order.push(key);
        buckets.set(key, []);
      }
      buckets.get(key)!.push(t);
    }
  }

  // Last: these reads precede the work they are for.
  const own = order.indexOf(OWN_FILES);
  if (own >= 0) order.push(...order.splice(own, 1));

  if (tools.some(isRunning)) {
    const activeKinds = order.filter((k) => buckets.get(k)!.some(isRunning));
    const activePhrase = activeKinds.map((k) => {
      const running = buckets.get(k)!.filter(isRunning);
      return phrasingFor(running[0].toolName, k).active(running.length);
    });
    const lead = capitalize(joinWithAnd(activePhrase)) || 'Working';

    const doneCount = tools.filter(isDone).length;
    if (doneCount > 0) return `${lead} (+${doneCount} completed)`;
    return lead;
  }

  const line = pickKinds(order, reasoned);
  const namedPhrase = line.named.map((k) => {
    const items = buckets.get(k)!;
    const phrasing = phrasingFor(items[0].toolName, k);
    const done = (ran: ToolCallState[]) => (k === 'Read' ? readDone(ran, tools) : k === 'work:push' ? pushDone(ran) : phrasing.done(k === 'Edit' ? filesIn(ran) : ran.length));
    const none = phrasing.refused ?? phrasing.notDone;
    if (!none) return done(items);
    // Counts only what happened.
    const through = items.filter((t) => !didNotHappen(t, phrasing, k));
    return through.length ? done(through) : none(items.length);
  });
  return capitalize(joinWithAnd(line.reasoned ? ['reasoned', ...namedPhrase] : namedPhrase)) || 'Did some work';
}
