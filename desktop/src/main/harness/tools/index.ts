import type { NativeTool } from './types';
import { hostOs } from '../../headless/host-bridge';
import { ProjectFilesTool } from './project-files';
import { activeMeshUi } from '../../mesh/active';
import { ReadTool } from './read';
import { WriteTool } from './write';
import { EditTool } from './edit';
import { BashOutputTool } from './bash-output';
import { KillShellTool } from './kill-shell';
import { BashTool } from './bash';
import { GlobTool } from './glob';
import { GrepTool } from './grep';
import { TodoWriteTool } from './todo-write';
import { WebFetchTool } from './web-fetch';
import { WebSearchTool } from './web-search';
import { AskUserQuestionTool } from './ask-user-question';
import { SendUserFileTool } from './send-user-file';
import { SendUserLinkTool } from './send-user-link';
import { ProposeAutomationTool } from './propose-automation';
import {
  ReadFileCommentsTool,
  ReplyToCommentTool,
  ResolveCommentTool,
  ReopenCommentTool,
  AddCommentTool,
  MoveCommentTool,
} from './doc-comments-tools';

/** AskUserQuestion (interactive, driver-routed) comes last. WebFetch/WebSearch are
 *  free in every preset and mode (permission-types.rulesForMode). */
export const CORE_TOOLS: NativeTool[] = [ReadTool, WriteTool, EditTool, BashTool, BashOutputTool, KillShellTool, GlobTool, GrepTool, TodoWriteTool, WebFetchTool, WebSearchTool, SendUserFileTool, SendUserLinkTool, ProposeAutomationTool, ReadFileCommentsTool, ReplyToCommentTool, ResolveCommentTool, ReopenCommentTool, AddCommentTool, MoveCommentTool, AskUserQuestionTool];

/** The tools a session on this device can be given. One place to withhold a tool if a device needs it: an iPhone
 *  offers no Pages, and an automation is checked and run from the Automations page. */
export function deviceTools(): NativeTool[] {
  // Project files are listed only while devices are synced: otherwise there is nothing it could ever list.
  const all = activeMeshUi() ? [...CORE_TOOLS, ProjectFilesTool] : CORE_TOOLS;
  return hostOs() === 'ios' ? all.filter((t) => t !== ProposeAutomationTool) : all;
}
