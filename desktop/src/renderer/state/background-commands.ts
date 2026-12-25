// The per-session list of background commands and watchers, read by the "Background" status
// chip. Kept apart from tool cards, which are paged in and out while a command keeps running.
// Helpers have the Subagents chip; a helper's own commands are here, marked `ownerHelper`.
//
// Perf: the record is replaced only when a launch or an end lands, and every function here
// returns the SAME object when nothing changed, so selectors compare by identity.
import type { ShellRunView, ToolCallState } from '../../shared/types';
import type { RunningWork } from '../../shared/running-work';
import type { SessionChatState } from './chat-types';
import { shellEndKind, shellFacts } from './native-run-facts';

type BackgroundCommandStatus = 'running' | 'completed' | 'failed' | 'stopped';

export interface BackgroundCommand {
  /** `<provider>:<launching toolUseId>` */
  id: string;
  provider: 'claude-code' | 'native';
  /** 'watcher' = a Claude Code Monitor. */
  kind: 'command' | 'watcher';
  toolUseId: string;
  /** Claude Code's task id, named by notices and TaskStop. */
  taskId?: string;
  /** Native: the shell id native:kill-shell needs. */
  shellId?: string;
  /** The call's description, else the shortened command. */
  label: string;
  command?: string;
  status: BackgroundCommandStatus;
  exitCode?: number;
  stopReason?: string;
  signal?: string;
  summary?: string;
  startedAt?: number;
  endedAt?: number;
  /** A `persistent` Monitor: no timeout of its own. */
  persistent?: boolean;
  /** Native: restored from disk after a restart; output no longer streams. */
  restored?: boolean;
  /** Native: ended while unwatched, so the exit code is unknown. */
  exitUnknown?: boolean;
  /** Native, with exitUnknown: may still be alive; Stop is NOT possible. */
  maybeStillRunning?: boolean;
  /** Native: from disk, conversation not live here; no Stop. */
  viewOnly?: boolean;
  /** Belongs to a helper, not the conversation. */
  ownerHelper?: { toolUseId: string; agentId?: string };
  /** Known only from the computer's running list; its card is not loaded. */
  cardNotLoaded?: boolean;
}

export type BackgroundCommands = Record<string, BackgroundCommand>;

const MAX_LABEL = 80;

function commandLabel(input: Record<string, unknown> | undefined, fallback = 'Background command'): string {
  const desc = typeof input?.description === 'string' ? input.description.trim() : '';
  const cmd = typeof input?.command === 'string' ? input.command.trim() : '';
  const text = desc || cmd.split('\n')[0] || fallback;
  return text.length > MAX_LABEL ? `${text.slice(0, MAX_LABEL - 1)}…` : text;
}

/** Merge `patch` into the record under `c.id`; undefined fields never erase a known value. */
export function putCommand(cmds: BackgroundCommands, c: BackgroundCommand): BackgroundCommands {
  const prev = cmds[c.id];
  const merged: BackgroundCommand = { ...(prev ?? {}), ...c };
  for (const k of Object.keys(c) as Array<keyof BackgroundCommand>) {
    if (c[k] === undefined && prev && prev[k] !== undefined) (merged as any)[k] = prev[k];
  }
  // A late repeat of a Claude Code launch receipt must not revive an ended run. Native
  // records are the host's own state and always win.
  if (prev && c.provider === 'claude-code' && prev.status !== 'running' && c.status === 'running') {
    merged.status = prev.status;
    merged.exitCode = prev.exitCode;
    merged.endedAt = prev.endedAt;
    merged.stopReason = prev.stopReason;
    merged.summary = prev.summary;
  }
  if (prev) {
    const keys = new Set([...Object.keys(prev), ...Object.keys(merged)]) as Set<keyof BackgroundCommand>;
    let same = true;
    for (const k of keys) {
      if (k === 'ownerHelper') { if (JSON.stringify(prev.ownerHelper) !== JSON.stringify(merged.ownerHelper)) same = false; }
      else if (prev[k] !== merged[k]) same = false;
      if (!same) break;
    }
    if (same) return cmds;
  }
  return { ...cmds, [c.id]: merged };
}

export interface CommandEnd {
  status: Exclude<BackgroundCommandStatus, 'running'>;
  exitCode?: number;
  summary?: string;
  stopReason?: string;
  endedAt?: number;
}

/** Ends every still-running command `which` selects. The first recorded end is kept. */
export function settleCommands(cmds: BackgroundCommands, which: (c: BackgroundCommand) => boolean, end: CommandEnd): BackgroundCommands {
  let out = cmds;
  for (const c of Object.values(cmds)) {
    if (c.status !== 'running' || !which(c)) continue;
    if (out === cmds) out = { ...cmds };
    out[c.id] = {
      ...c, status: end.status,
      ...(end.exitCode !== undefined ? { exitCode: end.exitCode } : {}),
      ...(end.summary ? { summary: end.summary } : {}),
      ...(end.stopReason ? { stopReason: end.stopReason } : {}),
      ...(end.endedAt ? { endedAt: end.endedAt } : {}),
    };
  }
  return out;
}

export function ccCommandFromLaunch(args: {
  toolUseId: string; toolName: string; input: Record<string, unknown>; taskId: string;
  persistent?: boolean; startedAt?: number; owner?: { toolUseId: string; agentId?: string };
}): BackgroundCommand {
  const watcher = args.toolName === 'Monitor';
  const cmd = typeof args.input.command === 'string' ? args.input.command : undefined;
  return {
    id: `claude-code:${args.toolUseId}`, provider: 'claude-code', kind: watcher ? 'watcher' : 'command',
    toolUseId: args.toolUseId, taskId: args.taskId,
    label: commandLabel(args.input, watcher ? 'Watcher' : 'Background command'),
    ...(cmd ? { command: cmd } : {}),
    status: 'running',
    ...(args.startedAt ? { startedAt: args.startedAt } : {}),
    ...(args.persistent ? { persistent: true } : {}),
    ...(args.owner ? { ownerHelper: args.owner } : {}),
  };
}

/** The record for a native shell run: main's `command`/`description` win over the Bash
 *  card's, so a run whose card is off screen still has a name. */
export function nativeCommandFromRun(run: ShellRunView, card?: ToolCallState): BackgroundCommand {
  const extra = shellFacts(run);
  const input = { ...(card?.input ?? {}), ...(extra.command ? { command: extra.command } : {}), ...(extra.description ? { description: extra.description } : {}) };
  const command = typeof input.command === 'string' ? input.command : undefined;
  return {
    id: `native:${run.toolUseId}`, provider: 'native', kind: 'command', toolUseId: run.toolUseId, shellId: run.shellId,
    label: commandLabel(input), ...(command ? { command } : {}),
    status: shellEndKind(run),
    ...(run.exitCode !== undefined ? { exitCode: run.exitCode } : {}),
    ...(run.stopReason ? { stopReason: run.stopReason } : {}),
    ...(extra.signal ? { signal: extra.signal } : {}),
    ...(extra.restored ? { restored: true } : {}),
    ...(extra.exitUnknown ? { exitUnknown: true } : {}),
    ...(extra.maybeStillRunning ? { maybeStillRunning: true } : {}),
    ...(run.viewOnly ? { viewOnly: true } : {}),
    ...(run.startedAt ? { startedAt: run.startedAt } : {}),
    ...(run.endedAt ? { endedAt: run.endedAt } : {}),
  };
}

// useSyncExternalStore compares by identity, so the array is built once per record object.
const listCache = new WeakMap<BackgroundCommands, { work?: RunningWork; list: BackgroundCommand[] }>();

/** Running commands no loaded card launched (older page, or a helper's). */
function unloadedCommands(rec: BackgroundCommands, work: RunningWork | undefined): BackgroundCommand[] {
  const running = (work?.items ?? []).filter((i) => i.kind === 'command' || i.kind === 'watcher');
  if (running.length === 0) return [];
  const known = new Set(Object.values(rec).map((c) => c.taskId));
  return running.filter((i) => !known.has(i.id)).map((i) => ({
    id: `claude-code:${i.id}`, provider: 'claude-code', kind: i.kind === 'watcher' ? 'watcher' : 'command',
    toolUseId: i.id, taskId: i.id, status: 'running', cardNotLoaded: true,
    label: commandLabel({ description: i.label, command: i.command }, i.kind === 'watcher' ? 'Watcher' : undefined),
    ...(i.command ? { command: i.command } : {}), ...(i.startedAt ? { startedAt: i.startedAt } : {}),
    ...(i.ownerAgentId ? { ownerHelper: { toolUseId: i.ownerAgentId, agentId: i.ownerAgentId } } : {}),
  }));
}

/** Oldest launch first. Same array until something changes. */
export function backgroundCommandList(session: Pick<SessionChatState, 'backgroundCommands' | 'runningWork'>): BackgroundCommand[] {
  const rec = session.backgroundCommands;
  const work = session.runningWork;
  const hit = listCache.get(rec);
  if (hit && hit.work === work) return hit.list;
  const built = [...unloadedCommands(rec, work), ...Object.values(rec)];
  // An equal reading must return the same array, or the chip redraws once per reply.
  const list = hit && JSON.stringify(hit.list) === JSON.stringify(built) ? hit.list : built;
  listCache.set(rec, { work, list });
  return list;
}

export interface BackgroundCommandCounts { running: number; completed: number; failed: number; stopped: number; total: number }

export function summarizeBackgroundCommands(list: BackgroundCommand[]): BackgroundCommandCounts {
  const n: BackgroundCommandCounts = { running: 0, completed: 0, failed: 0, stopped: 0, total: list.length };
  for (const c of list) n[c.status]++;
  return n;
}
