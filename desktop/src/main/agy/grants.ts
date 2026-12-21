// What an "Always allow" may stand for in an Antigravity chat, read from agy's own message. Pure apart from following links on disk.
// The matching itself is the native engine's (permission-engine.ts, bash-grant-shapes.ts); this file only decides whether an ask is
// one the app understands completely. Anything it does not recognise is null: a card every time, nothing offered, nothing saved.
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { agyScopeName } from '../../shared/agy-rule-scope';
import { realpathNearestSync } from '../harness/tools/guards';
import { isRecord, type AcpToolCallFields } from './acp-types';
import { mayTouchAgySettings, namesAgySettings } from './settings-words';

/** What a saved answer is about, in the native engine's terms. No `subject` = the whole tool (a connected server's). */
export interface GrantTarget { toolName: string; subject?: string }

/**
 * WHY a bucket of their own: an Antigravity "Always allow" must not approve anything in a native chat of the same folder (another
 * agent, other tools). WHY the fingerprint: the store files rules under a key that turns `/`, `:` and spaces all into `-`, so
 * `/work/a b` and `/work/a-b` would share one list; with it, an answer given in one folder can never apply in another.
 */
export function agyRuleScope(cwd: string): string {
  return agyScopeName(createHash('sha256').update(cwd).digest('hex').slice(0, 16), cwd);
}

/**
 * Every argument each tool may carry and still be understood (recorded against 1.5.32). WHY a closed list: agy updates weekly, and an
 * argument we do not know may change what the same command does. `BypassSandbox` (recorded in Auto) is left out on purpose: it runs
 * the command outside the limits it normally has. Its program text also names ones for another folder, a kept-open terminal and a
 * separate environment.
 */
const KNOWN: Record<string, readonly string[]> = {
  run_command: ['CommandLine', 'WaitMsBeforeAsync', 'IsDaemon', 'NotificationTimeoutSeconds', 'toolSummary'],
  write_file: ['Path', 'Content', 'Overwrite', 'toolSummary'],
  edit_file: ['Path', 'Target', 'Replacement', 'Edits', 'toolSummary'],
  call_mcp_tool: ['ServerName', 'ToolName', 'Arguments', 'toolSummary'],
};

const filled = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

/** agy's arguments when the message is one we know completely, else null. */
function understood(call: AcpToolCallFields): Record<string, unknown> | null {
  const known = Object.hasOwn(KNOWN, call.name ?? '') ? KNOWN[call.name!] : undefined;
  const raw = call.rawInput;
  if (!known || !isRecord(raw)) return null;
  // WHY: agy sends its arguments twice. If the copies ever differ, we cannot say which one runs.
  if (call.args !== undefined && JSON.stringify(call.args) !== JSON.stringify(raw)) return null;
  return Object.keys(raw).every((key) => known.includes(key)) ? raw : null;
}

/** A name that reads back as itself inside `mcp__<server>__<tool>`: no `__`, no `_` at either end, no pattern characters. */
const plainName = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9 .-]+(?:_[A-Za-z0-9 .-]+)*$/.test(value) && value === value.trim();

/**
 * One tool of one connected server. WHY only agy's `call_mcp_tool`: it names the server and the tool apart. The short form
 * (`mcp_<server>_<tool>`) runs them together, so a server `a` with tool `b_c` and a server `a_b` with tool `c` look the same.
 * WHY never a server called youcoded…: the app has its own rules for its own tools (agy/app-tools.ts, cc-outside-comments.ts), and a
 * saved answer must not stand in for them. A stranger's server using our name is refused with it.
 */
function mcpTarget(raw: Record<string, unknown>): GrantTarget | null {
  const { ServerName: server, ToolName: tool, Arguments: args } = raw;
  if (!plainName(server) || !plainName(tool) || /^youcoded/i.test(server)) return null;
  if (args !== undefined && !isRecord(args)) return null;
  return { toolName: `mcp__${server}__${tool}` };
}

/** One file, when every place agy names it agrees and it is not part of Antigravity's own settings. */
function editTarget(toolName: 'Edit' | 'Write', raw: Record<string, unknown>, call: AcpToolCallFields, cwd: string): GrantTarget | null {
  const file = raw.Path;
  if (!filled(file) || !path.isAbsolute(file)) return null;
  const named = [...(call.locations ?? []).map((l) => l.path), ...(call.content ?? []).filter((c) => c.type === 'diff').map((c) => (c as { path?: string }).path)];
  if (named.some((other) => other !== file)) return null;
  const real = realpathNearestSync(path.resolve(cwd, file)); // a link inside the project may lead into a settings folder
  if (namesAgySettings(file) || real === null || namesAgySettings(real)) return null;
  return { toolName, subject: file };
}

const oneChange = (raw: Record<string, unknown>): boolean => typeof raw.Target === 'string' && typeof raw.Replacement === 'string' && raw.Edits === undefined;

/**
 * `Edits`, several changes in one step (recorded: many-tools). WHY a saved rule for the file covers them: agy names one file per step
 * and no file per change, so every change is to that file. WHY nothing but Target and Replacement in each: a change that named a file of
 * its own, or carried anything we do not know, might be to another file or do something else, so it is asked about every time.
 */
function severalChanges(raw: Record<string, unknown>): boolean {
  const list = raw.Edits;
  if (raw.Target !== undefined || raw.Replacement !== undefined || !Array.isArray(list) || !list.length) return false;
  return list.every((e) => isRecord(e) && typeof e.Target === 'string' && typeof e.Replacement === 'string' && Object.keys(e).every((key) => key === 'Target' || key === 'Replacement'));
}

/**
 * A helper's call (agy puts the helper's own id in front, with a colon). WHY its card offers no "Always allow": native saves a helper's answer
 * for that kind of helper only, and agy does not say which kind asked, so the answer would quietly cover the main chat too.
 */
export const fromSubAgent = (call: AcpToolCallFields): boolean => call.toolCallId.includes(':');

export function grantTargetOf(call: AcpToolCallFields, cwd: string | undefined): GrantTarget | null {
  // WHY: with no known folder there is nothing to file the answer under, and "home" would be a guess that covers everything.
  if (!cwd || !path.isAbsolute(cwd)) return null;
  const raw = understood(call);
  if (!raw) return null;
  switch (call.name) {
    // WHY refused when it may reach Antigravity's settings (agy/settings-words.ts): a command that can rewrite them could switch off the asking itself.
    case 'run_command': return filled(raw.CommandLine) && !mayTouchAgySettings(raw.CommandLine, cwd, strictShell()) ? { toolName: 'Bash', subject: raw.CommandLine } : null;
    case 'write_file': return typeof raw.Content === 'string' ? editTarget('Write', raw, call, cwd) : null;
    case 'edit_file': return oneChange(raw) || severalChanges(raw) ? editTarget('Edit', raw, call, cwd) : null;
    case 'call_mcp_tool': return mcpTarget(raw);
    default: return null;
  }
}

/**
 * Did agy itself single this ask out? In Accept edits and Auto its ask says why it stopped: recorded as `default_fallback` (nothing
 * approved it) for ordinary steps, and with no such reason for a write into `.git/hooks`. WHY anything else counts as singled out:
 * agy saw a danger we may not see, so a saved answer does not speak for the person there. Default mode sends nothing.
 */
export function singledOut(meta: unknown): boolean {
  const review = isRecord(meta) && isRecord(meta.antigravity) ? meta.antigravity.autoReview : undefined;
  if (review === undefined) return false;
  return !(isRecord(review) && isRecord(review.trigger) && review.trigger.type === 'default_fallback');
}

/**
 * Which shell rules a saved wildcard is judged by. Measured on Linux: agy runs commands in bash whatever the person's own shell is.
 * WHY the stricter set elsewhere: not measured there, and PowerShell and zsh also run code from inside brackets.
 */
export const strictShell = (): boolean => os.platform() !== 'linux';
