// One step of the chat's opened list: its picture, its words, and the small label at its end.
import type { ReactNode } from 'react';
import type { ToolCallState } from '../../../shared/types';
import { browserToolOf } from '../../../shared/browser-types';
import { describeChatsearchCall } from '../../../shared/chatsearch-refs';
import { commandGist } from '../../../shared/command-gist';
import { commandTitle } from '../../../shared/command-title';
import { appToolOf } from '../../utils/app-tool-words';
import { asString } from '../../utils/tool-input';
import type { Glyph } from '../ask-card/glyphs';
import { basename } from './tool-display';

export const isCommand = (tool: ToolCallState) => (tool.toolName === 'Bash' || tool.toolName.endsWith('PowerShell')) && !describeChatsearchCall(tool);

/** Our own name for the command, else the assistant's description, else what it does in general words. */
function commandWords(tool: ToolCallState): string {
  const command = asString(tool.input.command);
  return (tool.toolName === 'Bash' && commandTitle(command)) || asString(tool.input.description).trim() || (tool.toolName === 'Bash' && commandGist(command)) || 'Run a command';
}

export function stepGlyph(tool: ToolCallState): Glyph {
  const { toolName } = tool;
  if (isCommand(tool)) return 'terminal';
  if (browserToolOf(toolName)) return 'globe';
  if (appToolOf(toolName)) return 'file';
  if (toolName.startsWith('mcp__')) return 'plug';
  switch (toolName) {
    case 'Read': case 'ExitPlanMode': return 'file';
    case 'Write': case 'Edit': case 'MakeDocument': return 'pencil';
    case 'Bash': case 'Grep': case 'Glob': case 'WebSearch': return 'search';
    case 'WebFetch': return 'globe';
    case 'Task': case 'Agent': case 'AskAgent': case 'SendMessage': case 'ListAgents': return 'person';
    case 'AgentStep': return tool.input.command ? 'terminal' : 'person';
    case 'AskUserQuestion': case 'max_steps': case 'doom_loop': return 'question';
    case 'TodoWrite': case 'TaskCreate': case 'TaskUpdate': case 'TaskList': case 'TaskGet': case 'Workflow': return 'list';
    case 'TaskOutput': case 'TaskStop': case 'BashOutput': case 'KillShell': case 'Monitor': return 'terminal';
    default: return 'plug';
  }
}

/** `display` is the closed row's wording, so the two never tell different stories about how a step ended. */
export function stepWords(tool: ToolCallState, display: { label: string; detail: ReactNode }): ReactNode {
  if (isCommand(tool)) {
    const behind = / (?:· in the background|⟳)$/.test(display.label);
    return <>{commandWords(tool)}{behind && <span className="text-fg-muted"> · in the background</span>}</>;
  }
  const file = asString(tool.input.file_path);
  const verb = file && !tool.preparing ? /^(.+?) a file$/.exec(display.label)?.[1] : undefined;
  if (verb) return <>{verb} <span className="font-medium text-fg">{basename(file)}</span></>;
  return <>{display.label}{display.detail && <span className="text-fg-muted"> {display.detail}</span>}</>;
}

/** What a finished step came to, when a number says it: lines read or written, lines changed. */
export function stepCount(tool: ToolCallState): string {
  if (tool.status !== 'complete') return '';
  const lines = (n: number) => (n > 0 ? `${n.toLocaleString()} ${n === 1 ? 'line' : 'lines'}` : '');
  if (tool.toolName === 'Read') return lines((tool.response ?? '').match(/^ *\d+\t/gm)?.length ?? 0);
  if (tool.toolName === 'Write') return lines(asString(tool.input.content).replace(/\n$/, '').split('\n').filter((_l, _i, all) => all.length > 1 || all[0] !== '').length);
  if (tool.toolName !== 'Edit' || !tool.structuredPatch?.length || tool.structuredPatch.some((h) => h.tooLarge)) return '';
  let added = 0, removed = 0;
  for (const hunk of tool.structuredPatch) for (const line of hunk.lines) { if (line[0] === '+') added++; else if (line[0] === '-') removed++; }
  return `+${added} −${removed}`;
}
