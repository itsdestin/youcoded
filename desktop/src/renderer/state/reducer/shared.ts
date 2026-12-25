import { AssistantTurn, ChatAction, ChatState, SessionChatState, TimelineEntry } from '../chat-types';
import { SubagentSegment, ToolCallState, ToolGroupState } from '../../../shared/types';
import { appendAbovePending } from '../timeline-boundaries';
import { addPatchLines } from '../session-totals';
import { ccBackgroundOnLaunch, commandWithKnownEnd } from '../cc-background';
import { specialistFacts } from '../native-run-facts';
import { ccCommandFromLaunch, putCommand } from '../background-commands';

// What more than one group of reducer cases uses.

// Message ids are React keys. A per-boot epoch keeps them unique against a hydrated snapshot
// that already holds msg-1..N.
const ID_EPOCH = Math.random().toString(36).slice(2, 8);

let messageCounter = 0;

export function nextMessageId(): string {
  return `msg-${ID_EPOCH}-${++messageCounter}`;
}

let groupCounter = 0;

export function nextGroupId(): string {
  // Same for tool groups.
  return `group-${ID_EPOCH}-${++groupCounter}`;
}

// Claude Code records a bare `/compact` as a user prompt (typed, or run by resume-from-summary)
// and the app already shows a CompactingCard. Use at BOTH bubble builders (live append and
// replay), not the optimistic confirm arm: the `\/compact` escape hatch has a bubble to confirm.
export function isCompactCommandEcho(text: string): boolean {
  return /^\/compact(\s|$)/.test(text.trim());
}

let turnCounter = 0;

function nextTurnId(): string {
  // Same for turns.
  return `turn-${ID_EPOCH}-${++turnCounter}`;
}

/** Key-order-independent JSON, to compare a hook's `tool_input` with a transcript `input`. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'undefined';
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

/** A streamed chunk that is nothing but whitespace (or empty). */
export function isBlankDelta(text: string): boolean {
  return text.trim() === '';
}

/**
 * Records a uuid as applied, IN PLACE: the reducer's one purity exception (copying the set per
 * streamed word is quadratic). Safe because it is append-only, nothing renders it, and the page
 * replay copies it first. A caller must commit the new session, never `return state` after this.
 * SessionPreviewPane runs this reducer through useReducer, which may call it twice: never route
 * live TRANSCRIPT_* actions through a React reducer.
 */
export function markSeen(session: SessionChatState, uuid: string): Set<string> {
  const set = session.seenUuids ?? new Set<string>();
  set.add(uuid);
  return set;
}

/** The current assistant turn, or a new one. */
export function getOrCreateTurn(session: SessionChatState, timestamp?: number): {
  assistantTurns: Map<string, AssistantTurn>;
  timeline: TimelineEntry[];
  currentTurnId: string;
} {
  const assistantTurns = new Map(session.assistantTurns);
  let timeline = session.timeline;
  let currentTurnId = session.currentTurnId;

  if (currentTurnId && assistantTurns.has(currentTurnId)) {
    const turn = assistantTurns.get(currentTurnId)!;
    const last = turn.segments.at(-1);
    // Create the continuation row only when content arrives, so cards from the pause stay ahead.
    if (turn.presentationReferences && last?.type === 'system-marker'
      && !timeline.some(entry => entry.kind === 'assistant-turn' && entry.turnId === currentTurnId && entry.afterMarkerId === last.marker.id)) {
      timeline = appendAbovePending(timeline, { kind: 'assistant-turn', turnId: currentTurnId, afterMarkerId: last.marker.id });
    }
    return { assistantTurns, timeline, currentTurnId };
  }

  currentTurnId = nextTurnId();
  // Metadata is filled by turn-complete.
  assistantTurns.set(currentTurnId, {
    id: currentTurnId,
    segments: [],
    timestamp: timestamp ?? Date.now(),
    stopReason: null,
    model: null,
    usage: null,
    anthropicRequestId: null,
  });
  timeline = appendAbovePending(timeline, { kind: 'assistant-turn' as const, turnId: currentTurnId });
  return { assistantTurns, timeline, currentTurnId };
}

/**
 * Removes a PREPARING card (no tool ran, so delete, not fail), pruning an emptied group and its
 * turn segment. Refuses any non-preparing entry, whose result is still coming. Mutates the Maps
 * it is handed.
 */
export function removePreparingTool(
  toolCalls: Map<string, ToolCallState>,
  toolGroups: Map<string, ToolGroupState>,
  assistantTurns: Map<string, AssistantTurn>,
  toolUseId: string,
): boolean {
  const entry = toolCalls.get(toolUseId);
  if (!entry?.preparing) return false;
  toolCalls.delete(toolUseId);

  for (const [gid, group] of toolGroups) {
    if (!group.toolIds.includes(toolUseId)) continue;
    const toolIds = group.toolIds.filter((id) => id !== toolUseId);
    if (toolIds.length > 0) {
      toolGroups.set(gid, { ...group, toolIds });
    } else {
      toolGroups.delete(gid);
      for (const [tid, turn] of assistantTurns) {
        const segments = turn.segments.filter(
          (s) => !(s.type === 'tool-group' && s.groupId === gid),
        );
        if (segments.length !== turn.segments.length) {
          assistantTurns.set(tid, { ...turn, segments });
        }
      }
    }
    break;
  }
  return true;
}

/** A Claude Code call whose result is only a launch receipt for work that outlives it. */
function launchesBackgroundWork(tool: ToolCallState): boolean {
  return tool.toolName === 'Agent' || tool.toolName === 'Monitor' || tool.toolName === 'Workflow'
    || (tool.toolName === 'Bash' && tool.input?.run_in_background === true);
}

/**
 * Shared cleanup when a turn ends: fails orphaned running tools with `errorMessage` and clears
 * turn tracking.
 */
export function endTurn(
  session: SessionChatState,
  errorMessage: string = 'Turn ended',
  // Callers that edit assistantTurns MUST pass their map in: endTurn returns its own, which
  // would overwrite their edit.
  baseAssistantTurns?: Map<string, AssistantTurn>,
  terminalTimestamp?: number,
): Partial<SessionChatState> {
  const toolCalls = new Map(session.toolCalls);
  const toolGroups = new Map(session.toolGroups);
  const assistantTurns = new Map(baseAssistantTurns ?? session.assistantTurns);
  for (const id of session.activeTurnToolIds) {
    const tool = toolCalls.get(id);
    if (!tool) continue;
    // Never invoked, so delete rather than fail.
    if (tool.preparing) {
      removePreparingTool(toolCalls, toolGroups, assistantTurns, id);
      continue;
    }
    // A background launch still gets a result after Esc (receipt or error), so failing it here
    // only flashes "failed". Includes every Agent call.
    if (errorMessage === 'Turn interrupted' && tool.status === 'running' && launchesBackgroundWork(tool)) continue;
    if (tool.status === 'running' || tool.status === 'awaiting-approval') {
      // Drop `expired` too, or a later Dismiss would overwrite this failure with 'complete'.
      const { expired: _expired, ...rest } = tool;
      toolCalls.set(id, { ...rest, status: 'failed', error: errorMessage });
    }
  }
  return {
    toolCalls,
    toolGroups,
    assistantTurns,
    isThinking: false,
    // Compare host stamps only (remote clocks differ). Unstamped exits close the progress lane
    // until the next recorded user turn.
    inProgressUsage: null,
    usageProgressAt: terminalTimestamp === undefined
      ? Infinity : Math.max(session.usageProgressAt, terminalTimestamp),
    usageProgressUuid: null,
    // Prefill is over, or the next pause shows the previous turn's "Reading your prompt".
    promptProcessing: null,
    currentGroupId: null,
    currentTurnId: null,
    activeTurnToolIds: new Set(),
    // SESSION_PROCESS_EXITED and NATIVE_SESSION_ERROR override these AFTER spreading endTurn().
    attentionState: 'ok' as const,
    errorMessage: null,
    errorCode: null,
    errorKind: null,
    // Also ends a pending stall countdown.
    stallWarning: null,
    stalledSince: null,
  };
}

/**
 * Routes a subagent event into the parent Agent card's `subagentSegments`. No parent tool yet:
 * returns the state unchanged.
 */
export function applySubagentEvent(state: ChatState, action: ChatAction): ChatState {
  if (action.type !== 'TRANSCRIPT_TOOL_USE'
      && action.type !== 'TRANSCRIPT_TOOL_RESULT'
      && action.type !== 'TRANSCRIPT_ASSISTANT_TEXT'
      && action.type !== 'TRANSCRIPT_ASSISTANT_REASONING') {
    return state;
  }
  let parentId = (action as any).parentAgentToolUseId as string | undefined;
  if (!parentId) return state;

  const session = state.get(action.sessionId);
  if (!session) return state;
  let parent = session.toolCalls.get(parentId);
  if (!parent) return state;
  // A resumed child's events are stamped with the resume call's card, which has no run: follow
  // the child id to the card that does.
  const stampedChild = (action as { agentId?: string }).agentId;
  if (stampedChild && parent.toolName === 'Task' && !parent.specialistRun) {
    for (const [id, tool] of session.toolCalls) {
      if (tool.specialistRun?.childId === stampedChild) { parentId = id; parent = tool; break; }
    }
  }

  // Only assistant-text is uuid-deduped: it merges by partId, so a redelivery would append the
  // text again. tool-use/result dedup by toolUseId, and a repeat-uuid tool-use carries a growing
  // input. Checked AFTER the parent-card bail, or a dropped event would be marked seen.
  // Reasoning too (helpers are replayed when their files arrive after the chat opened), under its own key: one line can carry both
  const seenKey = action.type === 'TRANSCRIPT_ASSISTANT_TEXT' ? action.uuid : action.type === 'TRANSCRIPT_ASSISTANT_REASONING' ? `think:${action.uuid}` : null;
  if (seenKey && session.seenUuids.has(seenKey)) {
    return state;
  }

  const segments: SubagentSegment[] = parent.subagentSegments ? [...parent.subagentSegments] : [];
  // The pre-update segment, so the patch below counts once.
  let existingToolSegment: Extract<SubagentSegment, { type: 'tool' }> | undefined;

  if (action.type === 'TRANSCRIPT_ASSISTANT_TEXT') {
    // Native emits one event per stream delta: same partId appends to the segment, or markdown
    // breaks across chunks. CC sets no partId.
    // The merge target is the last text segment with this partId: a later-stamped note can sit
    // after it.
    const lastIdx = lastIndexWhere(segments, s => s.type === 'text' && s.partId === action.partId);
    const last = action.partId && lastIdx >= 0 ? segments[lastIdx] : null;
    if (last && last.type === 'text') {
      segments[lastIdx] = { ...last, content: last.content + action.text };
    } else if (isBlankDelta(action.text)) {
      // A whitespace-only chunk would render an empty block.
      return state;
    } else {
      insertByTime(segments, {
        type: 'text',
        id: `sa-text-${action.uuid}`,
        content: action.text,
        partId: action.partId,
        // Stamped with the first delta's time, so a mid-run note can be placed around it.
        timestamp: action.timestamp,
      });
    }
  } else if (action.type === 'TRANSCRIPT_ASSISTANT_REASONING') {
    // A child's reasoning goes in ITS card as a 'thinking' segment.
    const lastIdx = lastIndexWhere(segments, s => s.type === 'thinking' && s.partId === action.partId); // as for text above
    const last = action.partId && lastIdx >= 0 ? segments[lastIdx] : null;
    if (last && last.type === 'thinking') {
      segments[lastIdx] = { ...last, content: last.content + action.text };
    } else if (isBlankDelta(action.text)) {
      return state; // as for text above
    } else {
      insertByTime(segments, {
        type: 'thinking',
        id: `sa-think-${action.uuid}`,
        content: action.text,
        partId: action.partId,
        timestamp: action.timestamp, // as for text above
      });
    }
  } else if (action.type === 'TRANSCRIPT_TOOL_USE') {
    const existingIdx = segments.findIndex(
      s => s.type === 'tool' && s.toolUseId === action.toolUseId,
    );
    const next: SubagentSegment = {
      type: 'tool',
      id: `sa-tool-${action.toolUseId}`,
      toolUseId: action.toolUseId,
      toolName: action.toolName,
      input: action.toolInput,
      status: 'running',
      // The row's time places mid-run notes; unstamped rows are not ordered against.
      timestamp: action.timestamp,
    };
    if (existingIdx >= 0) {
      const existing = segments[existingIdx] as Extract<SubagentSegment, { type: 'tool' }>;
      // The ask can beat the tool-use event: a segment awaiting approval keeps its ask state.
      segments[existingIdx] = existing.status === 'awaiting-approval'
        ? { ...existing, input: action.toolInput }
        : next;
    } else {
      // Reclaim a synthetic `sa-perm-*` placeholder for the same tool: exact input, else the first
      // pending one.
      const incoming = action.toolInput ? stableStringify(action.toolInput) : null;
      let reclaimIdx = -1;
      for (let i = 0; i < segments.length; i++) {
        const seg = segments[i];
        if (seg.type !== 'tool' || !seg.id.startsWith('sa-perm-')) continue;
        if (seg.toolName !== action.toolName || seg.status !== 'awaiting-approval') continue;
        if (incoming !== null && stableStringify(seg.input) === incoming) { reclaimIdx = i; break; }
        if (reclaimIdx === -1) reclaimIdx = i;
      }
      if (reclaimIdx >= 0) {
        const placeholder = segments[reclaimIdx] as Extract<SubagentSegment, { type: 'tool' }>;
        segments[reclaimIdx] = {
          ...placeholder,
          id: next.id,
          toolUseId: action.toolUseId,
          input: action.toolInput,
          // The placeholder had no stamp; the real event knows when the row happened.
          timestamp: next.timestamp,
        };
      } else {
        insertByTime(segments, next);
      }
    }
  } else if (action.type === 'TRANSCRIPT_TOOL_RESULT') {
    const idx = segments.findIndex(
      s => s.type === 'tool' && s.toolUseId === action.toolUseId,
    );
    if (idx >= 0 && segments[idx].type === 'tool') {
      const existing = segments[idx] as Extract<SubagentSegment, { type: 'tool' }>;
      existingToolSegment = existing;
      // passwordAsk is dropped on settle, as for top-level results.
      const { passwordAsk: _resolved, ...base } = existing;
      segments[idx] = action.isError
        ? { ...base, status: 'failed', error: action.result }
        : {
            ...base,
            status: 'complete',
            response: action.result,
            ...(action.structuredPatch ? { structuredPatch: action.structuredPatch } : {}),
          };
    }
  }

  const toolCalls = new Map(session.toolCalls);
  const updated: ToolCallState = { ...parent, subagentSegments: segments };
  toolCalls.set(parentId, updated);
  // Only text and reasoning grow seenUuids (see the dedup check above).
  const seenUuids = seenKey ? markSeen(session, seenKey) : session.seenUuids;
  // A specialist's edits are the session's, and live in subagentSegments. Counted once: require
  // the pre-update segment with no patch yet. An orphan result with no segment is not counted
  // (a duplicate would invent a number).
  const totals = action.type === 'TRANSCRIPT_TOOL_RESULT'
      && existingToolSegment
      && action.structuredPatch
      && !existingToolSegment.structuredPatch
    ? addPatchLines(session.totals, action.structuredPatch)
    : session.totals;
  // A helper's own background command has no card: list it, marked as the helper's.
  let backgroundCommands = session.backgroundCommands;
  if (action.type === 'TRANSCRIPT_TOOL_RESULT' && !action.isError && action.backgroundTaskId && existingToolSegment
      && (existingToolSegment.toolName === 'Bash' || existingToolSegment.toolName === 'Monitor')) {
    const cmd = ccCommandFromLaunch({
      toolUseId: action.toolUseId, toolName: existingToolSegment.toolName, input: existingToolSegment.input ?? {},
      taskId: action.backgroundTaskId, persistent: action.backgroundPersistent, startedAt: action.timestamp,
      owner: { toolUseId: parentId, ...(parent.agentId ? { agentId: parent.agentId } : {}) },
    });
    // A page replays helpers' events after the main transcript's, so a kill can be read before
    // the launch: use the known end.
    backgroundCommands = putCommand(backgroundCommands,
      commandWithKnownEnd(cmd, ccBackgroundOnLaunch(session, action.toolUseId, action.backgroundTaskId, undefined)));
  }
  const next = new Map(state);
  next.set(action.sessionId, { ...session, toolCalls, seenUuids, totals, backgroundCommands });
  return next;
}

export function findSpecialistCard(
  toolCalls: Map<string, ToolCallState>,
  ref: { parentToolCallId?: string; childId?: string },
  // For the child's own traffic, prefer the card carrying its run over the stamped resume card.
  opts?: { carrierFirst?: boolean },
): string | null {
  if (opts?.carrierFirst && ref.childId) {
    let first: string | null = null;
    for (const [id, tool] of toolCalls) {
      if (tool.specialistRun?.childId !== ref.childId) continue;
      // After a resume the run sits on two cards: the host names the live one.
      const active = specialistFacts(tool.specialistRun).activeToolCallId;
      if (!active || active === id) return id;
      first ??= id;
    }
    if (first) return first;
  }
  if (ref.parentToolCallId && toolCalls.has(ref.parentToolCallId)) return ref.parentToolCallId;
  if (ref.childId) {
    for (const [id, tool] of toolCalls) {
      if (tool.specialistRun?.childId === ref.childId || tool.agentId === ref.childId) return id;
    }
  }
  return null;
}

/**
 * Turns a run record's `notes` into Activity-trail 'note' segments. Append-by-id (the note's
 * index), never rebuild: a stale resend with fewer notes must not delete shown rows, and `seq`
 * is absent from older builds. Notes and child rows both go in by time (insertByTime), since
 * either can arrive after a later-stamped one.
 */

/** Index of the LAST segment matching `pred`, or -1. */
function lastIndexWhere(segments: SubagentSegment[], pred: (s: SubagentSegment) => boolean): number {
  for (let i = segments.length - 1; i >= 0; i--) if (pred(segments[i])) return i;
  return -1;
}

/**
 * Inserts IN PLACE before the first segment stamped strictly later, else at the tail: equal
 * stamps keep arrival order and unstamped segments are never reordered.
 */
export function insertByTime(segments: SubagentSegment[], seg: SubagentSegment): void {
  const t = seg.timestamp;
  const at = t === undefined ? -1 : segments.findIndex(s => s.timestamp !== undefined && s.timestamp > t);
  if (at < 0) segments.push(seg);
  else segments.splice(at, 0, seg);
}
