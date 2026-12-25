// What a waiting step's card says: its question, why, and everything a Yes would agree to.
import type { ReactNode } from 'react';
import type { ToolCallState } from '../../../shared/types';
import { commandGist } from '../../../shared/command-gist';
import { commandSteps, stepsTitle } from '../../../shared/command-steps';
import { commandTitle, startsIn } from '../../../shared/command-title';
import { linkedAgentName } from '../../../shared/linked-agents';
import { asString } from '../../utils/tool-input';
import { appToolOf } from '../../utils/app-tool-words';
import { mcpToolDisplay } from '../tool-card/tool-display';
import { normalizeQuestions } from '../ask-question-normalize';
import type { AskWords } from '../tool-card/PermissionAsk';
import { AskBox, AskCommand, AskFacts } from './AskCard';
import { AskChange } from './AskChange';
import { AskSteps } from './AskSteps';
import { dangerClause } from '../permissions/deny-list-copy';

const question = (s: string) => `${s.trim().replace(/[.?!…\s]+$/, '').replace(/^./, (c) => c.toUpperCase())}?`;
const basename = (p: string) => p.replace(/\\/g, '/').split('/').filter(Boolean).pop() ?? p;

const FIELD_NAMES: Record<string, string> = {
  file_path: 'File', path: 'File', notebook_path: 'File', url: 'Address', query: 'Search', pattern: 'Look for', prompt: 'Asking', content: 'Text',
  description: 'About', text: 'Comment', offset: 'From line', limit: 'Lines', glob: 'In files', subject: 'Title', '-A': 'Lines after', '-B': 'Lines before', '-C': 'Lines around', '-i': 'Ignore case', '-n': 'Line numbers',
};
const fieldName = (key: string) => FIELD_NAMES[key] ?? key.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').toLowerCase().replace(/^./, (c) => c.toUpperCase());
const isPlain = (v: unknown) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
/** An empty value is said, never dropped: it can be what empties something. */
function fieldValue(v: unknown): string {
  if (v === '' || v === null || (typeof v === 'object' && Object.keys(v).length === 0)) return '(empty)';
  if (Array.isArray(v) && v.every((x) => isPlain(x) && x !== '')) return v.join('\n');
  return typeof v === 'string' ? v : JSON.stringify(v, null, 2) ?? '';
}

/** Every argument of a call, named. Nothing is left out: an unknown tool's Yes covers all of it. */
export function fieldsOf(input: Record<string, unknown>): Array<{ name: string; value: ReactNode }> {
  const used = new Set<string>();
  return Object.entries(input).filter(([, v]) => v !== undefined).map(([key, v]) => {
    const nice = fieldName(key);
    const name = used.has(nice) ? key : nice;
    used.add(name);
    return { name, value: fieldValue(v) };
  });
}

const COMMENT_QUESTIONS: Record<string, string> = {
  ReadFileComments: 'Read your comments on this file?', AddComment: 'Add a comment to this file?', ReplyToComment: 'Reply to a comment on this file?',
  ResolveComment: 'Resolve a comment on this file?', ReopenComment: 'Reopen a comment on this file?', MoveComment: 'Move a comment on this file?',
};
const PAGE_QUESTIONS: Record<string, string> = {
  ListPages: 'Look at your pages?', ReadPageData: 'Read this page?', UpdatePageData: 'Update this page?', ProposeAutomation: 'Draft this automation?',
};

function facts(input: Record<string, unknown>): ReactNode {
  const rows = fieldsOf(input);
  return rows.length > 0 ? <AskFacts rows={rows} /> : undefined;
}

/** Antigravity passes some arguments apart, under one name, and a few of them change what a Yes means. */
export function agyExtras(tool: ToolCallState): { why: string; rest?: ReactNode } {
  const others = tool.input.otherArguments;
  if (tool.toolName.startsWith('mcp__') || !others || typeof others !== 'object') return { why: '' };
  const left = { ...others } as Record<string, unknown>;
  const why: string[] = [];
  const take = (key: string, when: boolean, words: string) => { if (when) { why.push(words); delete left[key]; } };
  take('BypassSandbox', tool.toolName === 'Bash' && left.BypassSandbox === true, "Runs outside Antigravity's sandbox.");
  take('Overwrite', tool.toolName === 'Write' && left.Overwrite === true, 'Replaces the file if it exists.');
  take('Append', tool.toolName === 'Write' && left.Append === true, 'Adds to the end of the file.');
  const domain = asString(left.domain).trim();
  take('domain', tool.toolName === 'WebSearch' && !!domain, `Only on ${domain}.`);
  return { why: why.join(' '), rest: Object.keys(left).length ? <div className="pt-2" data-testid="also-sent">{facts(left)}</div> : undefined };
}

/** How a command runs, said only when it is unusual. */
export const commandRunNotes = (input: Record<string, unknown>): string => [
  input.run_in_background === true && 'It keeps running in the background.',
  input.persistent_env === true && 'Settings it makes stay for later commands.',
  input.dangerouslyDisableSandbox === true && 'It runs outside the sandbox.',
].filter(Boolean).join(' ');

/** What cannot be taken back is named first. */
const cost = (clause: string) => (/removes files|erases/.test(clause) ? 0 : /discards/.test(clause) ? 1 : 2);

/** A command with several parts, as a list of what it does; `title` is for one nobody described. Null when the list would hide which part is risky. */
function explained(command: string): { title: string; where?: string; thing: ReactNode } | null {
  const read = commandSteps(command);
  if (!read) return null;
  const steps = read.steps.map((s) => ({ ...s, danger: dangerClause(s.command) }));
  const leads = steps.filter((s) => s.danger !== null).sort((a, b) => cost(a.danger!) - cost(b.danger!));
  if (!leads.length && dangerClause(command) !== null) return null;
  return { title: leads.length ? stepsTitle(leads, steps) : commandGist(command), where: read.folder && `It ${read.reachesOut ? 'starts' : 'all happens'} in the ${read.folder} folder.`, thing: <AskSteps steps={steps} worst={leads[0]} command={command} /> };
}

export function toolWords(tool: ToolCallState, cwd?: string): AskWords {
  const words = coreWords(tool, cwd);
  const extra = agyExtras(tool);
  if (!extra.why && !extra.rest) return words;
  return { ...words, why: [words.why, extra.why].filter(Boolean).join(' ') || undefined, thing: <>{words.thing}{extra.rest}</> };
}

function coreWords(tool: ToolCallState, cwd?: string): AskWords {
  const { toolName } = tool;
  // Shown by name below, so they are not said twice.
  const { otherArguments: _apart, ...named } = tool.input;
  const input = _apart && typeof _apart === 'object' && !toolName.startsWith('mcp__') ? named : tool.input;
  const file = asString(input.file_path) || asString(input.notebook_path) || asString(input.path);
  const command = asString(input.command);

  if ((toolName === 'Bash' || toolName.endsWith('PowerShell')) && command) {
    const description = asString(input.description);
    const known = toolName === 'Bash' ? commandTitle(command) : null;
    const { command: _c, description: _d, run_in_background: _b, persistent_env: _p, dangerouslyDisableSandbox: _s, timeout: _t, ...more } = input;
    const list = toolName === 'Bash' && !known ? explained(command) : null;
    // A title alone would not say it happens somewhere else.
    const from = known ? startsIn(command) : undefined;
    const elsewhere = from && from !== '.' && from.replace(/\/+$/, '') !== cwd?.replace(/\/+$/, '') ? `It starts in ${from}.` : '';
    const why = [list?.where, elsewhere, commandRunNotes(input)].filter(Boolean).join(' ');
    return {
      icon: 'terminal', title: question(known ?? (description.trim() || list?.title || (toolName === 'Bash' ? commandGist(command) : 'Run this command'))),
      why: why || undefined,
      thing: <>{list?.thing ?? <AskCommand command={command} />}{Object.keys(more).length > 0 && <div className="pt-2">{facts(more)}</div>}</>,
    };
  }
  const own = appToolOf(toolName);
  if (own) {
    const title = COMMENT_QUESTIONS[own.bare] ?? PAGE_QUESTIONS[own.bare] ?? 'Allow this?';
    const { path, ...rest } = input;
    if (own.kind === 'comments' && typeof path === 'string') {
      // The place is a machine's description of a spot in the file; its quoted words are what a person can read.
      const place = (rest.newSelector ?? rest.selector) as { selector?: { exact?: unknown; sheet?: unknown; cell?: unknown } } | undefined;
      const spot = asString(place?.selector?.exact) || [asString(place?.selector?.sheet), asString(place?.selector?.cell)].filter(Boolean).join(' ');
      if (spot || !place || Object.keys(place).length === 0) { delete rest.newSelector; delete rest.selector; }
      // The app's own name for the comment, which means nothing to a person.
      delete rest.commentId;
      const rows = [...(spot ? [{ name: 'On', value: spot }] : []), ...fieldsOf(rest)];
      return { icon: 'file', title, thing: rows.length ? <AskFacts rows={[{ name: 'File', value: path }, ...rows]} /> : <AskBox mono>{path}</AskBox> };
    }
    return { icon: 'file', title, thing: facts(input) };
  }
  if (toolName.startsWith('mcp__')) return { icon: 'plug', title: question(`Use ${mcpToolDisplay(toolName, {}).label}`), thing: facts(tool.input) };

  switch (toolName) {
    case 'Edit': case 'MultiEdit':
      return { icon: 'pencil', title: question(`Change ${basename(file) || 'this file'}`), why: input.replace_all === true ? 'Changes every place this text appears in the file.' : undefined, thing: <AskChange tool={tool} cwd={cwd} /> };
    case 'Write': case 'MakeDocument':
      return { icon: 'pencil', title: question(`Write ${basename(file) || 'this file'}`), thing: <AskChange tool={tool} cwd={cwd} /> };
    case 'NotebookEdit': return { icon: 'pencil', title: question(`Change ${basename(file) || 'this notebook'}`), thing: facts(input) };
    case 'Read':
      return { icon: 'file', title: question(`Read ${basename(file) || 'this file'}`), thing: Object.keys(input).length === 1 ? <AskBox mono>{file}</AskBox> : facts(input) };
    case 'Grep': case 'Glob': return { icon: 'search', title: 'Search these files?', thing: facts(input) };
    case 'WebSearch': return { icon: 'search', title: 'Search the web?', thing: facts(input) };
    case 'WebFetch': {
      const url = asString(input.url);
      let host = '';
      try { host = new URL(url).host; } catch { /* benign: the whole address is in the box */ }
      const { url: _u, ...rest } = input;
      return { icon: 'globe', title: question(`Visit ${host.replace(/^www\./, '') || 'this website'}`), thing: <><AskBox mono>{url}</AskBox>{Object.keys(rest).length > 0 && <div className="pt-2">{facts(rest)}</div>}</> };
    }
    case 'AskAgent': {
      const name = linkedAgentName(asString(input.agent));
      const folder = cwd ? basename(cwd) : '';
      return {
        icon: 'person', title: `Ask ${name}?`,
        thing: <AskFacts rows={[
          { name: 'Task', value: asString(input.prompt) },
          { name: 'Can', value: `Read, change and run things${folder ? ` in ${folder}` : ''} without asking, using its own settings and safety rules` },
        ]} />,
      };
    }
    case 'AgentStep': {
      // `step` is the agent's own id for it, and a command says what kind of step it is.
      const { title: said, step: _step, command: _command, ...rest } = input;
      const title = asString(said);
      if (command) delete rest.kind;
      const rows = [...(title.length > 80 ? [{ name: 'Step', value: title }] : []), ...fieldsOf(rest)];
      return {
        icon: command ? 'terminal' : 'person', title: title && title.length <= 80 ? question(title) : 'Allow this step?',
        thing: <>{command && <AskCommand command={command} />}{rows.length > 0 && <div className={command ? 'pt-2' : undefined}><AskFacts rows={rows} /></div>}</>,
      };
    }
    // Drawn here only when its form cannot answer any more, so the choices are read, not pressed.
    case 'AskUserQuestion': {
      const asked = normalizeQuestions(input);
      if (asked.length === 0) return { icon: 'question', title: 'The assistant has a question' };
      if (asked.length === 1) return { icon: 'question', title: asked[0].question, thing: <AskBox>{asked[0].options.map((o) => o.label).join('\n')}</AskBox> };
      return { icon: 'question', title: 'The assistant has some questions', thing: <AskFacts rows={asked.map((q, i) => ({ name: q.header || `${i + 1}`, value: q.question }))} /> };
    }
    case 'max_steps': return { icon: 'question', title: 'Keep going?', why: `The assistant has taken ${Number(input.steps) || 0} steps on this task without stopping.` };
    case 'doom_loop': {
      const step = asString(input.step);
      return {
        icon: 'question', title: 'Keep going?', why: 'The assistant appears to have repeated itself and may be stuck in a loop.',
        thing: step ? <AskCommand command={step} /> : asString(input.repeated) ? <AskFacts rows={[{ name: 'Step', value: asString(input.repeated) }]} /> : undefined,
      };
    }
    default: return { icon: 'plug', title: question(`Use ${toolName.replace(/([a-z])([A-Z])/g, '$1 $2')}`), thing: facts(tool.input) };
  }
}
