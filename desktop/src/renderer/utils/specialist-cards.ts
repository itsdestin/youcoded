import type { PasswordAsk, SubagentSegment, ToolCallState } from '../../shared/types';

type ToolSegment = Extract<SubagentSegment, { type: 'tool' }>;

type AskShaped = { status: string; requestId?: string; passwordAsk?: PasswordAsk };

/**
* Is this row waiting on the user: a permission ask (`requestId`) or an admin-password ask,
* whose id is nested in `passwordAsk` (answered over different IPC)? Use this, never a bare
* requestId check.
*/
export function needsUserAnswer(row: AskShaped): boolean {
  return row.status === 'awaiting-approval' && (!!row.requestId || !!row.passwordAsk);
}

/** Does a helper card (`Task` = native, `Agent` = Claude Code and Antigravity, `AskAgent` = an outside agent) hold a
*  helper's ask? The card opens itself then. */
export function hasNestedAsk(tool: ToolCallState): boolean {
  if ((tool.toolName !== 'Task' && tool.toolName !== 'Agent' && tool.toolName !== 'AskAgent') || !tool.subagentSegments) return false;
  return tool.subagentSegments.some(s => s.type === 'tool' && needsUserAnswer(s));
}

/** Is any helper waiting on the user? */
export function hasHelperAsk(toolCalls: Map<string, ToolCallState>): boolean {
  for (const card of toolCalls.values()) if (hasNestedAsk(card)) return true;
  return false;
}

/** One helper row in ToolCallState shape. */
export function segmentToToolState(segment: ToolSegment): ToolCallState {
  return {
    toolUseId: segment.toolUseId,
    toolName: segment.toolName,
    input: segment.input,
    status: segment.status,
    response: segment.response,
    error: segment.error,
    structuredPatch: segment.structuredPatch,
    requestId: segment.requestId,
    denyListed: segment.denyListed,
    external: segment.external,
    floorStop: segment.floorStop,
    risk: segment.risk,
    checkNote: segment.checkNote,
    permissionMode: segment.permissionMode,
    // Carry a nested password ask through, or the card has nothing to render.
    passwordAsk: segment.passwordAsk,
  };
}

/** The pending ask's id, whichever kind (dedupe and React keys). */
function askIdOf(row: AskShaped): string | undefined {
  return row.requestId ?? row.passwordAsk?.requestId;
}

/**
* Every helper ask, as top-level-shaped cards carrying `specialist`, for the bottom-of-chat
* approval cards and red dot. Scans ALL cards: a background helper keeps asking after the
* turn that hired it ended.
*/
export function helperAsksOf(toolCalls: Map<string, ToolCallState>): ToolCallState[] {
  const out: ToolCallState[] = [];
  // An ask can also be a top-level card (minted before its Task card loaded): skip the twin.
  const topLevel = new Set<string>();
  for (const t of toolCalls.values()) {
    if (!needsUserAnswer(t)) continue;
    const id = askIdOf(t);
    if (id) topLevel.add(id);
  }
  for (const [id, card] of toolCalls) {
    if (!hasNestedAsk(card)) continue;
    for (const seg of card.subagentSegments!) {
      if (seg.type !== 'tool' || !needsUserAnswer(seg)) continue;
      const askId = askIdOf(seg);
      if (askId && topLevel.has(askId)) continue;
      out.push({
        ...segmentToToolState(seg),
        specialist: {
          // Native run records name the helper; otherwise the ask says who asks.
          childId: card.specialistRun?.childId ?? seg.askedBy?.childId ?? card.agentId ?? id,
          agentType: card.specialistRun?.agentType ?? seg.askedBy?.agentType ?? 'specialist',
          title: card.specialistRun?.title ?? seg.askedBy?.title ?? 'A specialist',
        },
      });
    }
  }
  return out;
}
