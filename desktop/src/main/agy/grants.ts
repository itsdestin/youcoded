// What an "Always allow" may cover, read from agy's message; the native engine does the matching. Anything not completely
// understood is null: a card every time, nothing saved.
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { agyScopeName } from '../../shared/agy-rule-scope';
import { realpathNearestSync } from '../harness/tools/guards';
import { isRecord, type AcpToolCallFields } from './acp-types';
import { mayTouchAgySettings, namesAgySettings } from './settings-words';

/** What a saved answer is about, in the native engine's terms. No `subject` = the whole tool (a connected server's). */
export interface GrantTarget { toolName: string; subject?: string }

/** Own bucket, so an Antigravity answer never approves anything in a native chat. The hash separates folders the store's key
 *  would merge (`a b` and `a-b`). */
export function agyRuleScope(cwd: string): string {
  return agyScopeName(createHash('sha256').update(cwd).digest('hex').slice(0, 16), cwd);
}

/** Every argument a tool may carry and still be understood. Closed list: an unknown argument may change what the command does.
 *  `BypassSandbox` is left out on purpose (runs outside agy's limits). */
const KNOWN: Record<string, readonly string[]> = {
  run_command: ['CommandLine', 'WaitMsBeforeAsync', 'IsDaemon', 'NotificationTimeoutSeconds', 'toolSummary'],
  write_file: ['Path', 'Content', 'Overwrite', 'toolSummary'],
  edit_file: ['Path', 'Target', 'Replacement', 'Edits', 'toolSummary'],
  call_mcp_tool: ['ServerName', 'ToolName', 'Arguments', 'toolSummary'],
};

const filled = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

/** The arguments of a completely understood message, else null. */
function understood(call: AcpToolCallFields): Record<string, unknown> | null {
  const known = Object.hasOwn(KNOWN, call.name ?? '') ? KNOWN[call.name!] : undefined;
  const raw = call.rawInput;
  if (!known || !isRecord(raw)) return null;
  // agy sends arguments twice; if they differ we cannot say which runs.
  if (call.args !== undefined && JSON.stringify(call.args) !== JSON.stringify(raw)) return null;
  return Object.keys(raw).every((key) => known.includes(key)) ? raw : null;
}

/** Reads back as itself inside `mcp__<server>__<tool>`. */
const plainName = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9 .-]+(?:_[A-Za-z0-9 .-]+)*$/.test(value) && value === value.trim();

/** Only `call_mcp_tool`, which names server and tool apart (the short form is ambiguous). Never a youcoded… server: the app has its
 *  own rules for its tools, and a stranger's server must not borrow the name. */
function mcpTarget(raw: Record<string, unknown>): GrantTarget | null {
  const { ServerName: server, ToolName: tool, Arguments: args } = raw;
  if (!plainName(server) || !plainName(tool) || /^youcoded/i.test(server)) return null;
  if (args !== undefined && !isRecord(args)) return null;
  return { toolName: `mcp__${server}__${tool}` };
}

/** One file, when every place agy names it agrees and it is not agy's own settings. */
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

/** `Edits`: a file rule covers several changes to the one named file; anything else in an entry might reach another file, so it asks. */
function severalChanges(raw: Record<string, unknown>): boolean {
  const list = raw.Edits;
  if (raw.Target !== undefined || raw.Replacement !== undefined || !Array.isArray(list) || !list.length) return false;
  return list.every((e) => isRecord(e) && typeof e.Target === 'string' && typeof e.Replacement === 'string' && Object.keys(e).every((key) => key === 'Target' || key === 'Replacement'));
}

/** A sub-agent's call gets no "Always allow": agy does not say which kind asked, so the answer would cover the main chat too. */
export const fromSubAgent = (call: AcpToolCallFields): boolean => call.toolCallId.includes(':');

export function grantTargetOf(call: AcpToolCallFields, cwd: string | undefined): GrantTarget | null {
  // No known folder: nothing to file the answer under.
  if (!cwd || !path.isAbsolute(cwd)) return null;
  const raw = understood(call);
  if (!raw) return null;
  switch (call.name) {
    // A command that can rewrite agy's settings could switch off the asking.
    case 'run_command': return filled(raw.CommandLine) && !mayTouchAgySettings(raw.CommandLine, cwd, strictShell()) ? { toolName: 'Bash', subject: raw.CommandLine } : null;
    case 'write_file': return typeof raw.Content === 'string' ? editTarget('Write', raw, call, cwd) : null;
    case 'edit_file': return oneChange(raw) || severalChanges(raw) ? editTarget('Edit', raw, call, cwd) : null;
    case 'call_mcp_tool': return mcpTarget(raw);
    default: return null;
  }
}

/** Did agy single this ask out (a reason other than `default_fallback`, or none)? It saw a danger we may not, so a saved answer
 *  does not apply. Default mode sends no reason. */
export function singledOut(meta: unknown): boolean {
  const review = isRecord(meta) && isRecord(meta.antigravity) ? meta.antigravity.autoReview : undefined;
  if (review === undefined) return false;
  return !(isRecord(review) && isRecord(review.trigger) && review.trigger.type === 'default_fallback');
}

/** agy runs bash on Linux whatever the shell; unmeasured elsewhere, where PowerShell and zsh also run code inside brackets. */
export const strictShell = (): boolean => os.platform() !== 'linux';
