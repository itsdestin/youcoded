// A person's own assistant: what the settings screen and the new-chat picker are told, and what they send back.
// The saved file itself is a HarnessManifest (harness-manifest.ts). DATA ONLY: bundled into both bridges.
import type { ModelBinding } from './provider-types';

export type ToolGroupId = 'read' | 'change' | 'commands' | 'web' | 'browser' | 'media' | 'connected';

/** The switches on the form. A tool belonging to a switched-off group is not attached to the chat at all.
 *  `connected` has no fixed names: it is every tool from a connected (MCP) service. */
export const TOOL_GROUPS: ReadonlyArray<{ id: ToolGroupId; label: string; hint: string; tools: readonly string[] }> = [
  { id: 'read', label: 'Read files', hint: 'Open and search files', tools: ['Read', 'Glob', 'Grep', 'ReadFileComments', 'mcp__youcoded-pages__ListPages', 'mcp__youcoded-pages__ReadPageData'] },
  { id: 'change', label: 'Change files', hint: 'Create and edit files and comments', tools: ['Write', 'Edit', 'AddComment', 'ReplyToComment', 'ResolveComment', 'ReopenComment', 'MoveComment', 'MakeDocument', 'mcp__youcoded-pages__UpdatePageData'] },
  // An outside agent (AskAgent) can do anything a command can, so the same switch holds it back.
  { id: 'commands', label: 'Run commands', hint: 'Commands and other agents can also read and change files, and go online', tools: ['Bash', 'BashOutput', 'KillShell', 'AskAgent'] },
  { id: 'web', label: 'Web', hint: 'Search and read web pages. Browser also goes online', tools: ['WebSearch', 'WebFetch'] },
  { id: 'browser', label: 'Browser', hint: 'Click and type on websites', tools: ['BrowserNavigate', 'BrowserHistory', 'BrowserZoom', 'BrowserSnapshot', 'BrowserAct', 'BrowserScreenshot', 'BrowserTabs', 'BrowserWait', 'BrowserAskUser'] },
  { id: 'media', label: 'Pictures and sound', hint: 'Make pictures, sound and video. Can also go online', tools: ['make_picture', 'make_sound', 'make_video'] },
  { id: 'connected', label: 'Connected services', hint: 'Tools from services you have connected. They can also go online', tools: [] },
];

/** Window event after an assistant is saved or deleted, so an open new-chat form reads the list again. */
export const ASSISTANTS_CHANGED_EVENT = 'youcoded:assistants-changed';

export const ALL_TOOL_GROUPS: ToolGroupId[] = TOOL_GROUPS.map((g) => g.id);

export const ASSISTANT_LIMITS = { name: 40, description: 120, instructions: 20_000 } as const;

/** Never a file name of the person's own: these ids mean the built-ins ('chat' is Assistant's old name). */
export const RESERVED_ASSISTANT_IDS: readonly string[] = ['assistant', 'coder', 'chat'];

/** Full Auto is deliberately not offered: a file can never grant it. */
type AssistantPermissionMode = 'ask' | 'auto-edit';

export interface AssistantDraft {
  /** Absent for a new one. */
  id?: string;
  name: string;
  description: string;
  instructions: string;
  toolGroups: ToolGroupId[];
  permissionMode: AssistantPermissionMode;
  defaultModel?: ModelBinding;
}

export interface AssistantView extends AssistantDraft {
  id: string;
  builtin: boolean;
}

export interface AssistantsList {
  /** Built-ins first, then the person's own by name. */
  assistants: AssistantView[];
  /** Files that could not be used, so the screen can say why. */
  skipped: { file: string; error: string }[];
}

export type AssistantSaveResult =
  | { ok: true; id: string }
  | { ok: false; error: string; field?: 'name' | 'instructions' };

export type AssistantRemoveResult = { ok: true } | { ok: false; error: string };
