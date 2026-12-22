// Claude Code background runs on tool cards. Every CC Agent call and `run_in_background`
// Bash returns only a launch receipt; the end arrives later as a <task-notification>.
// These helpers keep ToolCallState.ccBackground, the work's real state, in step.
import { AGY_UNHEARD } from '../../shared/agy-subagent-words';
import type { CcBackgroundRun, ToolCallState } from '../../shared/types';
import type { ChatAction, SessionChatState } from './chat-types';
import { settleCommands, type BackgroundCommand, type BackgroundCommands } from './background-commands';

/** 'ended' only happens to sub-agents; mapped here to satisfy the types. */
const commandEnd = (status: Exclude<CcBackgroundRun['status'], 'running'>) => (status === 'ended' ? 'stopped' : status);

/** A launch's command record with the end already read for it (a newer history page, or a
 *  main-transcript notice read before a helper's launch). */
export function commandWithKnownEnd(cmd: BackgroundCommand, bg: CcBackgroundRun): BackgroundCommand {
  if (bg.status === 'running') return cmd;
  return {
    ...cmd, status: commandEnd(bg.status), ...(bg.exitCode !== undefined ? { exitCode: bg.exitCode } : {}),
    ...(bg.summary ? { summary: bg.summary } : {}), ...(bg.endedAt ? { endedAt: bg.endedAt } : {}),
  };
}

/** The record a launch receipt starts, or the end already read for it. A repeated receipt
 *  never revives a finished run. */
export function ccBackgroundOnLaunch(
  session: SessionChatState, toolUseId: string, taskId: string, current: CcBackgroundRun | undefined,
): CcBackgroundRun {
  if (current && current.status !== 'running') return current;
  // A SendMessage reopened this helper: report the second run, never the first run's outcome.
  const reopened = session.ccBackgroundOutcomes[reopenKey(taskId)];
  if (reopened) {
    const later = reopened.viaToolUseId ? session.ccBackgroundOutcomes[reopened.viaToolUseId] : undefined;
    return later ? { ...later, taskId } : { taskId, status: 'running' };
  }
  const known = session.ccBackgroundOutcomes[toolUseId] ?? session.ccBackgroundOutcomes[taskId];
  return known ? { ...known, taskId } : { taskId, status: 'running' };
}

function reopenKey(taskId: string): string { return `reopen:${taskId}`; }

/** Marks a finished helper as resumed in session state: its launch card may be on an older
 *  history page that loads later, and must not settle on the first run's outcome. */
export function markHelperReopened(
  outcomes: Record<string, CcBackgroundRun>, sendMessageToolUseId: string, taskId: string,
): Record<string, CcBackgroundRun> {
  const key = reopenKey(taskId);
  if (outcomes[key]?.viaToolUseId === sendMessageToolUseId) return outcomes;
  return { ...outcomes, [key]: { taskId, status: 'running', viaToolUseId: sendMessageToolUseId } };
}

/** Marks still-running background work stopped on the cards `which` selects. Returns the
 *  same map when nothing changed. */
export function stopRunningBackground(
  toolCalls: Map<string, ToolCallState>, which: (toolUseId: string) => boolean,
): Map<string, ToolCallState> {
  let out = toolCalls;
  for (const [id, card] of toolCalls) {
    if (card.ccBackground?.status !== 'running' || !which(id)) continue;
    if (out === toolCalls) out = new Map(toolCalls);
    // An Antigravity sub-agent never reported on (task id = its own call id) may have
    // finished long ago, so it is not "stopped". Claude Code cards never match.
    const unheard = card.toolName === 'Agent' && card.ccBackground.taskId === id;
    out.set(id, { ...card, ccBackground: { ...card.ccBackground, ...(unheard ? { status: 'ended', ending: 'unheard', summary: AGY_UNHEARD } : { status: 'stopped' }) } });
  }
  return out;
}

/** The same stop for the background-command list, by launching toolUseId. */
export function stopRunningCommands(
  cmds: BackgroundCommands, which: (toolUseId: string) => boolean, endedAt?: number,
): BackgroundCommands {
  // Also match the helper's id: a helper's command is launched in the helper's transcript,
  // so the restart reap (main transcript only) never lists it and it would read "Running"
  // forever. Accepted edge: a helper resumed since may read stopped early.
  return settleCommands(cmds, (c) => which(c.toolUseId) || (!!c.ownerHelper && which(c.ownerHelper.toolUseId)),
    { status: 'stopped', endedAt });
}

/** A SendMessage that resumed a finished helper spins its Agent card again until the next
 *  notice (which names this call). Applies that notice if already read. */
export function reopenResumedHelper(
  session: SessionChatState, toolCalls: Map<string, ToolCallState>, sendMessageToolUseId: string, taskId: string,
): Map<string, ToolCallState> {
  const known = session.ccBackgroundOutcomes[sendMessageToolUseId];
  let out = toolCalls;
  for (const [id, card] of toolCalls) {
    // Agent cards only: an earlier SendMessage card carries this task id too.
    if (card.toolName !== 'Agent' || (card.ccBackground?.taskId ?? card.agentId) !== taskId) continue;
    const next: CcBackgroundRun = known ? { ...known, taskId } : { ...(card.ccBackground ?? { taskId }), taskId, status: 'running' };
    if (out === toolCalls) out = new Map(toolCalls);
    out.set(id, { ...card, ccBackground: next });
  }
  return out;
}

/** A card's background work ended. Null when nothing applies. */
export function applyBackgroundTaskEnd(
  session: SessionChatState, action: Extract<ChatAction, { type: 'TRANSCRIPT_BACKGROUND_TASK' }>,
): SessionChatState | null {
  const endedAt = action.timestamp;
  const matchesCommand = (c: { toolUseId: string; taskId?: string }) =>
    (!!action.toolUseId && c.toolUseId === action.toolUseId) || (!!c.taskId && action.taskIds.includes(c.taskId));
  // A helper's own background work has no top-level card, only a record in the
  // background-command list.
  if (action.parentAgentToolUseId) {
    const backgroundCommands = settleCommands(session.backgroundCommands, matchesCommand, {
      status: commandEnd(action.status), exitCode: action.exitCode, summary: action.summary, endedAt,
    });
    return backgroundCommands === session.backgroundCommands ? null : { ...session, backgroundCommands };
  }
  const end = {
    status: action.status,
    ...(action.summary ? { summary: action.summary } : {}),
    ...(action.result ? { result: action.result } : {}),
    ...(action.ending ? { ending: action.ending } : {}),
    ...(action.exitCode !== undefined ? { exitCode: action.exitCode } : {}),
    ...(endedAt ? { endedAt } : {}),
  };
  // Stored under every lookup id, so a card read later settles on its receipt.
  const ccBackgroundOutcomes = { ...session.ccBackgroundOutcomes };
  if (action.toolUseId) ccBackgroundOutcomes[action.toolUseId] = { taskId: action.taskIds[0] ?? action.toolUseId, ...end };

  // For a resumed helper, a notice not naming that SendMessage call is an earlier run's end
  // (history pages arrive newest first): it must not settle the card or overwrite the task
  // id's entry. The resumed run's notice, or one with no toolUseId, ends the reopen.
  const earlierRunOf = new Set<string>();
  for (const id of action.taskIds) {
    const marker = ccBackgroundOutcomes[reopenKey(id)];
    if (!marker) continue;
    if (action.toolUseId && action.toolUseId !== marker.viaToolUseId) earlierRunOf.add(id);
    else if (!action.toolUseId) delete ccBackgroundOutcomes[reopenKey(id)];
  }
  for (const id of action.taskIds) if (!earlierRunOf.has(id)) ccBackgroundOutcomes[id] = { taskId: id, ...end };

  let toolCalls = session.toolCalls;
  const settle = (cardId: string, card: ToolCallState) => {
    if (toolCalls === session.toolCalls) toolCalls = new Map(toolCalls);
    toolCalls.set(cardId, {
      ...card,
      ccBackground: { taskId: card.ccBackground?.taskId ?? action.taskIds[0] ?? cardId, ...end },
    });
  };
  const byToolUse = action.toolUseId ? session.toolCalls.get(action.toolUseId) : undefined;
  const byToolUseTask = byToolUse && (byToolUse.ccBackground?.taskId ?? byToolUse.agentId);
  if (byToolUse && !(byToolUseTask && earlierRunOf.has(byToolUseTask))) settle(action.toolUseId!, byToolUse);
  // Every card with these task ids too: orphan summaries omit the tool-use id, and a
  // resumed helper's notice names the SendMessage call while the Agent card shows the work.
  if (action.taskIds.length > 0) {
    for (const [cardId, card] of session.toolCalls) {
      if (cardId === action.toolUseId) continue;
      const taskId = card.ccBackground?.taskId ?? card.agentId;
      if (taskId && action.taskIds.includes(taskId) && !earlierRunOf.has(taskId)) settle(cardId, card);
    }
  }
  const backgroundCommands = settleCommands(session.backgroundCommands, matchesCommand, {
    status: commandEnd(action.status), exitCode: action.exitCode, summary: action.summary, endedAt,
  });
  return { ...session, toolCalls, ccBackgroundOutcomes, backgroundCommands };
}

/** A successful TaskStop. It writes no <task-notification> for a Bash command, so its result
 *  is the only end signal. Work already ended keeps its real end. */
export function applyTaskStop(
  session: SessionChatState, taskId: string, summary: string | undefined, endedAt: number | undefined,
): SessionChatState {
  let toolCalls = session.toolCalls;
  for (const [cardId, card] of session.toolCalls) {
    if (card.ccBackground?.status !== 'running') continue;
    if ((card.ccBackground.taskId ?? card.agentId) !== taskId) continue;
    if (toolCalls === session.toolCalls) toolCalls = new Map(toolCalls);
    toolCalls.set(cardId, { ...card, ccBackground: { ...card.ccBackground, status: 'stopped', ...(endedAt ? { endedAt } : {}) } });
  }
  const backgroundCommands = settleCommands(session.backgroundCommands, (c) => c.taskId === taskId, { status: 'stopped', summary, endedAt });
  const stopped: CcBackgroundRun = { taskId, status: 'stopped', ...(summary ? { summary } : {}), ...(endedAt ? { endedAt } : {}) };
  const known = session.ccBackgroundOutcomes[taskId];
  let ccBackgroundOutcomes = known && known.status !== 'running'
    ? session.ccBackgroundOutcomes
    : { ...session.ccBackgroundOutcomes, [taskId]: stopped };
  // A resumed helper's older launch card settles from the RESUME's outcome, so record the
  // stop there too or a card loaded later reads "running" forever.
  const via = session.ccBackgroundOutcomes[reopenKey(taskId)]?.viaToolUseId;
  if (via && (ccBackgroundOutcomes[via]?.status ?? 'running') === 'running') {
    ccBackgroundOutcomes = { ...ccBackgroundOutcomes, [via]: stopped };
  }
  if (toolCalls === session.toolCalls && backgroundCommands === session.backgroundCommands && ccBackgroundOutcomes === session.ccBackgroundOutcomes) return session;
  return { ...session, toolCalls, backgroundCommands, ccBackgroundOutcomes };
}
