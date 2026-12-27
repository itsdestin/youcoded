// Start mode of a new Claude Code session: bypass if skip-permissions; else the user's own defaultMode (a start
// option would override it); else auto, named explicitly so the badge is right at once. If auto is unavailable,
// shared/permission-mode-detect.ts corrects the badge.
import { getField, readProjectDefaultMode } from './claude-settings';
import type { PermissionMode } from '../shared/types';

/** Claude Code's own names for its modes -> the badge's names. */
export const BADGE_FOR_CC_MODE: Record<string, PermissionMode> = {
  default: 'normal', manual: 'normal', dontAsk: 'normal',
  acceptEdits: 'auto-accept', plan: 'plan', auto: 'auto', bypassPermissions: 'bypass',
};

export interface ClaudeStartMode { args: string[]; badge: PermissionMode }

// A mode a chat brought with it from another device (mesh/carried-mode.ts), in the badge's names -> Claude Code's own. "bypass" is not here: it goes through Skip permissions above.
const CC_MODE_FOR_BADGE: Record<string, string> = { normal: 'default', 'auto-accept': 'acceptEdits', plan: 'plan', auto: 'auto' };

export function claudeStartMode(skipPermissions: boolean, userDefaultMode: unknown, carriedMode?: string): ClaudeStartMode {
  if (skipPermissions) return { args: ['--dangerously-skip-permissions'], badge: 'bypass' };
  // WHY before the person's own default: the chat's own mode (already capped by the caller) is a choice about THIS chat, which outranks a default for all chats
  if (carriedMode && CC_MODE_FOR_BADGE[carriedMode]) return { args: ['--permission-mode', CC_MODE_FOR_BADGE[carriedMode]], badge: carriedMode as PermissionMode };
  const own = typeof userDefaultMode === 'string' ? BADGE_FOR_CC_MODE[userDefaultMode] : undefined;
  if (own) return { args: [], badge: own };
  return { args: ['--permission-mode', 'auto'], badge: 'auto' };
}

// A default mode set for ONE FOLDER (its .claude/settings.local.json, then .claude/settings.json), remembered per folder.
// A project's own default must not be outranked by "auto" either. Remembered so starting a session does not wait
// on a file: read on session-create and refreshed after every start, else the person's default applies.
const projectModes = new Map<string, unknown>();

export function projectDefaultMode(cwd: string | undefined): unknown { return cwd ? projectModes.get(cwd) : undefined; }

export async function refreshProjectDefaultMode(cwd: string | undefined): Promise<void> {
  if (!cwd) return;
  try { projectModes.set(cwd, await readProjectDefaultMode(cwd)); } catch { /* keep the last known value */ }
}

// The person's own permissions.defaultMode, remembered (its reader is asynchronous). Refreshed at app start and
// after every session start.
let rememberedDefaultMode: unknown;

export function userDefaultMode(): unknown { return rememberedDefaultMode; }

export async function refreshUserDefaultMode(): Promise<void> {
  try { rememberedDefaultMode = await getField('permissions.defaultMode'); } catch { /* keep the last known value */ }
}

// The "System prompt" box in Claude Code preferences (settings.json `systemPrompt`). Claude Code reads no such
// setting, so the app passes it to each chat it starts. Remembered for the same reason as the modes above.
let rememberedSystemPrompt = '';
/** The box's own limit. Windows refuses a command line much past this. */
const SYSTEM_PROMPT_MAX = 20_000;
const WINDOWS_APPEND_MAX = 28_000;

/** The one --append-system-prompt value: the app's own notes (a page chat's opening note first), then the person's
 *  box. Empty when there is none. */
export function appendedSystemPrompt(...appNotes: Array<string | undefined>): string {
  // Windows re-joins arguments into one command line, and an npm-installed claude.cmd cuts it at a line
  // break or mangles a double quote: no break anywhere, the one between the two parts included.
  const win = process.platform === 'win32';
  const all = [...appNotes, rememberedSystemPrompt].filter(Boolean).join(win ? ' ' : '\n\n');
  // A page's note and the box together can pass what a Windows command line holds, and the chat would not start.
  return win ? all.replace(/\r?\n/g, ' ').replace(/"/g, "'").slice(0, WINDOWS_APPEND_MAX) : all;
}

export async function refreshUserSystemPrompt(): Promise<void> {
  try {
    const value = await getField('systemPrompt');
    rememberedSystemPrompt = typeof value === 'string' ? value.trim().slice(0, SYSTEM_PROMPT_MAX) : '';
  } catch { // benign: settings file unreadable for a moment; the last known value stands
  }
}
