// The shareable harness unit. The two built-in presets are personality profiles, not capability tiers: same
// tools, different prompt and permission posture. `tools[]` stays for custom harnesses; a saved harnessId 'chat'
// resolves to Assistant (preset-registry.ts).
import type { ModelBinding } from './provider-types';

export interface HarnessManifest {
  schema: 1;
  id: string; name: string; description?: string;
  systemPrompt: string;                  // fallback one-liner; the real body is a main-side prompt asset
  tools: string[];                       // CC-compatible names (ADR 009)
  /** A string sets the session's STARTING permission mode (the modeFor seed);
   *  a Record maps to presetRules (custom harnesses; unused so far).
   *  WARNING: presetRules are the LOWEST permission layer, so mode rules, the deny-list and remembered user rules
   *  all override them: a preset `{ Bash: 'deny' }` is not enforced under full-auto. A posture, never a guard. */
  permissionPolicy: 'ask' | 'auto-edit' | 'full-auto' | Record<string, 'allow' | 'ask' | 'deny'>;
  defaultBinding?: ModelBinding;
  /** Per-preset skill allowlist for the Skill tool's catalog; `undefined` = every installed skill. */
  skills?: string[];
  /** Reserved; no consumer. */
  mcp?: string[];
  limits?: { maxSteps?: number; maxTokens?: number };
}

export const NATIVE_TOOL_NAMES = [
  'Read', 'Write', 'Edit', 'Bash', 'BashOutput', 'KillShell', 'Glob', 'Grep',
  'WebFetch', 'WebSearch', 'TodoWrite', 'AskUserQuestion', 'SendUserFile', 'SendUserLink', 'ProposeAutomation',
  // The document-comment tools, always attached.
  'ReadFileComments', 'ReplyToComment', 'ResolveComment', 'ReopenComment', 'AddComment', 'MoveComment',
] as const;

/** Tools attached at RUNTIME when conditions allow, deliberately NOT in NATIVE_TOOL_NAMES: a preset must never
 *  advertise a tool that is not attached; the model learns of it from the schema buildAiTools() sends.
 *  `Skill`: the window can afford the catalog AND a skill is installed. `Task` and `ModelSearch` (one gate):
 *  profile.canDelegate and not itself a specialist child. */
export const CONDITIONAL_TOOL_NAMES = [
  'Skill', 'Task', 'ModelSearch',
  // Root chats, while an outside agent is switched on (tools/linked-agent.ts).
  'AskAgent',
  // The main assistant on a model that does not run on this computer (tools/notify-user.ts).
  'NotifyUser',
  // Browser: only when the desktop host injects the service, root sessions, profiles without the simplified presentation.
  'BrowserNavigate', 'BrowserHistory', 'BrowserZoom', 'BrowserSnapshot', 'BrowserAct', 'BrowserScreenshot', 'BrowserTabs', 'BrowserWait', 'BrowserAskUser',
  // Media: same conditions, via the host's media runner.
  'make_picture', 'make_sound', 'make_video',
  // Spreadsheet, Word and PDF files: same conditions, on the computer only (the host can print).
  'MakeDocument',
] as const;

// With no maxTokens, `max_tokens` is omitted and OpenRouter reserves the model's full advertised output (65k+) against
// the balance per request, causing spurious out-of-credit 402s. 16,000 covers any real single reply.
export const DEFAULT_MAX_OUTPUT_TOKENS = 16_000;

export const ASSISTANT_PRESET: HarnessManifest = {
  schema: 1,
  id: 'assistant',
  name: 'Assistant',
  description: 'Research, write, and get answers — asks before consequential actions.',
  systemPrompt: 'You are a helpful, careful assistant inside YouCoded.',
  tools: [...NATIVE_TOOL_NAMES],
  permissionPolicy: 'ask',
  // Ordinary roots add maxSteps only from their persisted creation snapshot.
  limits: { maxTokens: DEFAULT_MAX_OUTPUT_TOKENS },
};

export const CODER_PRESET: HarnessManifest = {
  schema: 1,
  id: 'coder',
  name: 'Coder',
  description: 'Agentic coding — plans with todos, edits confidently, runs and verifies.',
  systemPrompt: 'You are a capable coding agent inside YouCoded.',
  tools: [...NATIVE_TOOL_NAMES],
  permissionPolicy: 'auto-edit',
  // Ordinary roots add maxSteps only from their persisted creation snapshot.
  limits: { maxTokens: DEFAULT_MAX_OUTPUT_TOKENS },
};

export const PRESETS: HarnessManifest[] = [ASSISTANT_PRESET, CODER_PRESET];
