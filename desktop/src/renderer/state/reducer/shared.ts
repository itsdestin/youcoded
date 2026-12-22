import { AssistantTurn, ChatAction, ChatState, SessionChatState, TimelineEntry } from '../chat-types';
import { SubagentSegment, ToolCallState, ToolGroupState } from '../../../shared/types';
import { appendAbovePending } from '../timeline-boundaries';
import { addPatchLines } from '../session-totals';
import { ccBackgroundOnLaunch, commandWithKnownEnd } from '../cc-background';
import { specialistFacts } from '../native-run-facts';
import { ccCommandFromLaunch, putCommand } from '../background-commands';

// What more than one group of reducer cases uses.

// Fix: message ids are used as React keys. A hydrated remote client restarts
// this counter at 0 while its snapshot already holds msg-1..msg-N, so new live
// messages reused existing keys and React mis-reconciled — messages rendering
// in the wrong place, not updating, or the list jumping after connect. The
// per-boot epoch makes ids unique across the hydrate boundary without pulling
// in a uuid/nanoid dependency, and keeps them greppable/ordered in logs.
const ID_EPOCH = Math.random().toString(36).slice(2, 8);

let messageCounter = 0;

export function nextMessageId(): string {
  return `msg-${ID_EPOCH}-${++messageCounter}`;
}

let groupCounter = 0;

export function nextGroupId(): string {
  // WHY: a fresh remote boot must not overwrite a hydrated host's tool group.
  return `group-${ID_EPOCH}-${++groupCounter}`;
}

// Fix (Destin, 2026-08-16): CC writes a bare `/compact` line as a real user
// prompt in its JSONL — verified present, with a promptId and no isMeta, in 12
// lines across live transcripts — both when the user types it AND when
// resume-from-summary runs compaction internally. The app already shows a
// CompactingCard for that event, so the bubble is pure duplication sitting
// right next to a card saying the same thing.
//
// Used at BOTH places a bubble can be built from CC's record of the past:
// the live transcript append and the HISTORY_LOADED replay. Miss the second
// and the bubble reappears on reload — a "where did that come from?" change
// with no visible cause, which is worse than never having fixed it.
//
// Deliberately NOT applied to the optimistic-bubble confirm arm: the escape
// hatch (`\/compact`) is passthrough text that DOES get a bubble, and hiding
// its confirmation would strand it as permanently `pending`.
export function isCompactCommandEcho(text: string): boolean {
  return /^\/compact(\s|$)/.test(text.trim());
}

let turnCounter = 0;

function nextTurnId(): string {
  // WHY: turns are Map keys too; counter-only ids replace hydrated history.
  return `turn-${ID_EPOCH}-${++turnCounter}`;
}

/**
 * Key-order-independent JSON serialization, used to compare a permission
 * hook's `tool_input` against a transcript tool's `input`. The two arrive
 * from different sources (named-pipe relay vs JSONL parse) and plain
 * JSON.stringify equality would fail whenever their key order differs.
 */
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
 * Record a transcript uuid as applied, IN PLACE, and hand the same Set back.
 *
 * WHY in place — the reducer's ONE documented purity exception (2026-09-16
 * smoothness sweep, A3): every streamed word used to copy the set of every
 * uuid the session had ever seen (`new Set(session.seenUuids).add(uuid)`), so
 * a 4,000-word reply did ~8M copies and its last paragraph lurched, and an
 * old chat felt heavier than a fresh one for no other reason. Appending is
 * safe because the set is append-only, nothing renders it (no component or
 * selector reads it), the store only ever applies the reducer to its LATEST
 * state, the page-replay scratch (HISTORY_PAGE_PREPEND) copies it before
 * replaying so scratch appends cannot reach the live set, and serialisation
 * snapshots it with Array.from. Every caller sits on a path that commits the
 * new session object — a site that could still `return state` after calling
 * this would mark the uuid as applied without applying it, so keep it that way.
 *
 * One more consumer runs this reducer: SessionPreviewPane feeds it through
 * React's useReducer, which may invoke a reducer twice for one action (a
 * discarded render, StrictMode). That pane only dispatches SESSION_INIT and the
 * HISTORY_PAGE_* actions, whose replay copies the set first — never route a
 * live TRANSCRIPT_* action through a React reducer, or a double invocation
 * would find its uuid already seen and drop the entry.
 */
export function markSeen(session: SessionChatState, uuid: string): Set<string> {
  const set = session.seenUuids ?? new Set<string>();
  set.add(uuid);
  return set;
}

/**
 * Returns the current assistant turn (or creates a new one).
 * All assistant text and tool groups within a single turn accumulate here.
 */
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
    // WHY: create the continuation row only when content arrives, not at the
    // boundary: inline cards arriving during the pause must stay ahead of it.
    if (turn.presentationReferences && last?.type === 'system-marker'
      && !timeline.some(entry => entry.kind === 'assistant-turn' && entry.turnId === currentTurnId && entry.afterMarkerId === last.marker.id)) {
      timeline = appendAbovePending(timeline, { kind: 'assistant-turn', turnId: currentTurnId, afterMarkerId: last.marker.id });
    }
    return { assistantTurns, timeline, currentTurnId };
  }

  currentTurnId = nextTurnId();
  // Metadata fields default to null here; turn-complete populates them later (see TRANSCRIPT_TURN_COMPLETE).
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
 * Remove a PREPARING tool card: no tool was ever invoked, so it is deleted
 * rather than failed. Prunes an emptied group and that group's turn segment —
 * an empty group otherwise renders as a stray bar.
 *
 * Refuses to touch an entry that is not `preparing`, so a stall-retry clear can
 * never delete a real tool card whose result is still coming (that would be the
 * dangling tool_call the native runtime forbids).
 *
 * Shared by the `cleared` path and endTurn so the two removals cannot drift.
 * Mutates the Maps it is handed — callers pass their own fresh copies.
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
 * Shared cleanup for turn endings (both normal completion and timeout).
 * Marks orphaned running/awaiting tools as failed and clears turn tracking.
 *
 * `errorMessage` lets turn-ending paths attribute the failure accurately.
 * Interrupt path (TRANSCRIPT_INTERRUPT) passes 'Turn interrupted' so the
 * tool card distinguishes user-cancelled from normal turn completion; the
 * default 'Turn ended' preserves behavior for TRANSCRIPT_TURN_COMPLETE
 * and SESSION_PROCESS_EXITED.
 */
export function endTurn(
  session: SessionChatState,
  errorMessage: string = 'Turn ended',
  // Callers that edit assistantTurns themselves (TURN_COMPLETE stamps usage,
  // INTERRUPT stamps stopReason) MUST pass their edited map in: endTurn now
  // returns an assistantTurns of its own to prune emptied preparing groups, and
  // spreading it over their `...session, assistantTurns` would silently discard
  // their edit — which is exactly how the interrupt footer lost 'Interrupted'.
  baseAssistantTurns?: Map<string, AssistantTurn>,
  terminalTimestamp?: number,
): Partial<SessionChatState> {
  const toolCalls = new Map(session.toolCalls);
  const toolGroups = new Map(session.toolGroups);
  const assistantTurns = new Map(baseAssistantTurns ?? session.assistantTurns);
  for (const id of session.activeTurnToolIds) {
    const tool = toolCalls.get(id);
    if (!tool) continue;
    // A PREPARING card is deleted, not failed: the model was still composing
    // the request, so no tool was ever invoked and "failed" would describe an
    // event that did not happen (Destin, 2026-08-12).
    if (tool.preparing) {
      removePreparingTool(toolCalls, toolGroups, assistantTurns, id);
      continue;
    }
    // A8 (audit): a Claude Code call that LAUNCHES background work (every Agent, a Monitor,
    // a Workflow, a Bash `run_in_background`) still gets a tool result after Esc — the
    // launch receipt if it launched, an error if it did not — so failing it here only
    // made the card flash "failed" until the receipt flipped it back. The result
    // decides. (Other paths that end a turn — process exit, a closed session — still
    // fail it: no result is coming there.) Every Agent, foreground included (review F6):
    // 0 of the Agent calls in the 400 newest local transcripts lacked a result, Esc'd ones
    // included (2026-10-22), and 1,139 of 1,139 measured were background launches anyway.
    if (errorMessage === 'Turn interrupted' && tool.status === 'running' && launchesBackgroundWork(tool)) continue;
    if (tool.status === 'running' || tool.status === 'awaiting-approval') {
      // Also drop `expired`: a kept card (PERMISSION_EXPIRED 'hook-closed') is
      // settled now, and a stale flag would let a later quiet
      // PERMISSION_CARD_RESOLVED (Dismiss, the menu-gone rule) overwrite this
      // real failure with 'complete'.
      const { expired: _expired, ...rest } = tool;
      toolCalls.set(id, { ...rest, status: 'failed', error: errorMessage });
    }
  }
  return {
    toolCalls,
    toolGroups,
    assistantTurns,
    isThinking: false,
    // Compare stamps from the SAME source (the host), never renderer wall time:
    // remote clocks can differ. Unstamped local exits/idle replays close the
    // progress lane until the next recorded user turn opens it again.
    inProgressUsage: null,
    usageProgressAt: terminalTimestamp === undefined
      ? Infinity : Math.max(session.usageProgressAt, terminalTimestamp),
    usageProgressUuid: null,
    // Prefill is over the moment the turn is. Leaving it set meant the next
    // generation pause longer than ThinkingIndicator's 2s streaming window
    // re-rendered the PREVIOUS turn's "Reading your prompt — N%" line while the
    // model was mid-generation (2026-07-28 audit).
    promptProcessing: null,
    currentGroupId: null,
    currentTurnId: null,
    activeTurnToolIds: new Set(),
    // Clean slate on turn end. SESSION_PROCESS_EXITED sets 'session-died'
    // and NATIVE_SESSION_ERROR sets 'error' + errorMessage AFTER spreading
    // endTurn() so they override these resets.
    attentionState: 'ok' as const,
    errorMessage: null,
    errorCode: null,
    errorKind: null,
    // Any turn end also dismisses a pending stall countdown (the give-up path
    // ends the turn via NATIVE_SESSION_ERROR, which spreads endTurn()).
    stallWarning: null,
    // The turn cannot still be parked once it has ended.
    stalledSince: null,
  };
}

/**
 * Route a subagent-originated transcript event into the parent Agent
 * tool's `subagentSegments`. Returns the original state when the parent
 * tool is missing (the subagent event arrived before the parent tool_use
 * was dispatched — reducer bails; next event will succeed).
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
  // B3 (audit): a RESUMED native child's events are stamped with the NEW resume-call
  // Task card, which carries no run of its own, while the child's run (and its
  // Activity trail) lives on the card that first hired it. Follow the child id to the
  // card that carries its run. Scoped to a run-less native Task parent so the common
  // path (and every Claude Code subagent event) pays no scan.
  const stampedChild = (action as { agentId?: string }).agentId;
  if (stampedChild && parent.toolName === 'Task' && !parent.specialistRun) {
    for (const [id, tool] of session.toolCalls) {
      if (tool.specialistRun?.childId === stampedChild) { parentId = id; parent = tool; break; }
    }
  }

  // Fix (external review, 2026-08-13): a subagent event used to skip the
  // seenUuids dedup every other replay-fed entry point passes (see
  // TRANSCRIPT_USER_MESSAGE and the main-timeline TRANSCRIPT_ASSISTANT_TEXT
  // case, both above) — parentAgentToolUseId routed here BEFORE any uuid
  // check ever ran. tool-use/tool-result are harmless regardless: they
  // dedupe structurally by toolUseId below (Map/array overwrite), and CC's
  // own subagent-JSONL replay (subagent-watcher.ts getHistory) can
  // legitimately re-emit a repeat-uuid tool-use line to pick up a growing
  // input as Claude Code rewrites the same line — gating those on uuid would
  // freeze the segment at its first, possibly-partial input (mirrors
  // TranscriptWatcher.getHistory's own assistant-text-only uuid skip, same
  // reasoning). assistant-text has no such structural dedup — it merges by
  // partId only — so a second delivery of the exact same delta (getHistory()
  // card replay, Task 9, has no guard against being called twice against an
  // already-populated reducer state: a live re-dock re-sends the same
  // stamped events, not just a post-restart resume) appended the same
  // specialist text again. Checked AFTER the parent-card-exists bail above,
  // not before: a genuinely-missed live event (rare race — a child delta
  // arriving before the parent's own Task tool-use is dispatched) must never
  // be marked "seen" while it was in fact dropped, or a later delivery once
  // the card exists could never apply it.
  if (action.type === 'TRANSCRIPT_ASSISTANT_TEXT' && session.seenUuids.has(action.uuid)) {
    return state;
  }

  const segments: SubagentSegment[] = parent.subagentSegments ? [...parent.subagentSegments] : [];
  // Captured only on the TOOL_RESULT branch below — the pre-update segment,
  // read before it's overwritten, so the once-only patch guard after the
  // if-chain can see whether THIS call already had a structuredPatch.
  let existingToolSegment: Extract<SubagentSegment, { type: 'tool' }> | undefined;

  if (action.type === 'TRANSCRIPT_ASSISTANT_TEXT') {
    // Fix: the native harness (harness-session.ts:1769) emits one
    // assistant-text event per STREAM DELTA, not per whole message like CC's
    // watcher — without coalescing, a specialist's report rendered as
    // hundreds of separately-markdown-rendered blocks, breaking markdown
    // that spans a chunk boundary. Mirror the main-timeline merge (below,
    // TRANSCRIPT_ASSISTANT_TEXT case): same partId as the LAST segment →
    // append into it; otherwise push a new segment. CC never sets partId,
    // so its events keep today's one-segment-per-event behavior.
    // Review fix (2026-09-04, F2): the merge target is the LAST text segment
    // with this partId, not the last segment — a note stamped later than this
    // text can sit behind it (insertByTime below), and "last segment" would
    // then start a second bubble for the same stream.
    const lastIdx = lastIndexWhere(segments, s => s.type === 'text' && s.partId === action.partId);
    const last = action.partId && lastIdx >= 0 ? segments[lastIdx] : null;
    if (last && last.type === 'text') {
      segments[lastIdx] = { ...last, content: last.content + action.text };
    } else if (isBlankDelta(action.text)) {
      // Whitespace-only chunk with no open paragraph to join — same rule as
      // the main timeline (see TRANSCRIPT_ASSISTANT_TEXT): it would render as
      // an empty block on the specialist's card.
      return state;
    } else {
      insertByTime(segments, {
        type: 'text',
        id: `sa-text-${action.uuid}`,
        content: action.text,
        partId: action.partId,
        // Stamped with the FIRST delta's time (later deltas merge into this
        // segment above without touching it) so a mid-run note can be placed
        // relative to it — see reconcileNoteSegments.
        timestamp: action.timestamp,
      });
    }
  } else if (action.type === 'TRANSCRIPT_ASSISTANT_REASONING') {
    // Specialists 1c: a child's reasoning lands in ITS card as a 'thinking'
    // segment (coalesced by partId like text), never in the parent's own
    // reasoning bubble — which is where an unstamped dispatch used to send it.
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
      // Fix (2026-09-01 investigation, notes not interleaved): the row's own
      // time, so a note sent mid-run can be slotted before or after it by
      // reconcileNoteSegments. Undefined for an event without a stamp, which
      // simply means "cannot be ordered against" — never a wrong position.
      timestamp: action.timestamp,
    };
    if (existingIdx >= 0) {
      const existing = segments[existingIdx] as Extract<SubagentSegment, { type: 'tool' }>;
      // Specialists 1c: the ask can beat the (rAF-batched) tool-use event by
      // ~50ms — the exact race that hung plan 1b's Test 1 at the top level
      // (cd6fb766). A segment already flipped to 'awaiting-approval' keeps
      // its ask state; only a plain duplicate tool_use overwrites to 'running'
      // (JSONL FIFO order guarantees its result hasn't been emitted yet).
      segments[existingIdx] = existing.status === 'awaiting-approval'
        ? { ...existing, input: action.toolInput }
        : next;
    } else {
      // Specialists 1c: reclaim a synthetic ask placeholder (`sa-perm-*`, minted
      // by PERMISSION_REQUEST when the ask arrived before this event) that
      // names the same tool — exact input first, else the first still-pending
      // one. Mirrors the top-level `perm-` reclaim in TRANSCRIPT_TOOL_USE.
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
          // The placeholder was minted by the ask, which has no transcript
          // stamp — the real tool-use event is the first thing that knows
          // when this row happened.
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
      // passwordAsk dropped on settle, same reasoning as the top-level
      // TRANSCRIPT_TOOL_RESULT branch (coordinator, 2026-09-26).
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
  // Only assistant-text needs to grow seenUuids — see the dedup check above
  // for why tool-use/tool-result deliberately don't participate.
  const seenUuids = action.type === 'TRANSCRIPT_ASSISTANT_TEXT'
    ? markSeen(session, action.uuid)
    : session.seenUuids;
  // A specialist's edits are the parent session's edits (spec §7). They live in
  // subagentSegments, NOT session.toolCalls, so a count over toolCalls alone
  // would miss every edit made by delegation — i.e. undercount hardest on the
  // biggest sessions. Same once-only guard as the main path: existingToolSegment
  // is the pre-update segment (only set inside the TOOL_RESULT branch above),
  // so a duplicate delivery with a patch already recorded is a no-op.
  //
  // Fix (Finding 1, 2026-08-26): also require `existingToolSegment` itself, not
  // just `!existingToolSegment?.structuredPatch`. If this toolUseId's tool-use
  // was never observed under this parent (a dropped/malformed transcript line —
  // treated as real elsewhere in this function's own comments), no segment
  // exists to have been captured, so the old guard was vacuously true on EVERY
  // delivery and a duplicate orphan result counted twice. A rare missed orphan
  // now contributes an incomplete number; a duplicate would have invented one —
  // and this whole feature exists to stop the status bar showing numbers that
  // aren't true.
  const totals = action.type === 'TRANSCRIPT_TOOL_RESULT'
      && existingToolSegment
      && action.structuredPatch
      && !existingToolSegment.structuredPatch
    ? addPatchLines(session.totals, action.structuredPatch)
    : session.totals;
  // C4 (audit): a helper's OWN background command used to vanish (it has no top-level
  // card). It is listed in the background-command list, marked as the helper's.
  let backgroundCommands = session.backgroundCommands;
  if (action.type === 'TRANSCRIPT_TOOL_RESULT' && !action.isError && action.backgroundTaskId && existingToolSegment
      && (existingToolSegment.toolName === 'Bash' || existingToolSegment.toolName === 'Monitor')) {
    const cmd = ccCommandFromLaunch({
      toolUseId: action.toolUseId, toolName: existingToolSegment.toolName, input: existingToolSegment.input ?? {},
      taskId: action.backgroundTaskId, persistent: action.backgroundPersistent, startedAt: action.timestamp,
      owner: { toolUseId: parentId, ...(parent.agentId ? { agentId: parent.agentId } : {}) },
    });
    // WHY the known end: a page replays helpers' events after the main transcript's, so a kill noted
    // only there is read BEFORE this launch — without it the command read "Running" forever.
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
  // B3 (audit): for the child's OWN traffic (its asks, its delivered report) the card
  // that carries the child's run record wins over the call the traffic was stamped
  // with. A RESUMED child is stamped with the NEW resume-call card, which has no run
  // of its own — so its asks nested there and the chip never turned amber for them.
  opts?: { carrierFirst?: boolean },
): string | null {
  if (opts?.carrierFirst && ref.childId) {
    let first: string | null = null;
    for (const [id, tool] of toolCalls) {
      if (tool.specialistRun?.childId !== ref.childId) continue;
      // After a resume the run sits on BOTH the original card and the resume call's; the host
      // names the live one (activeToolCallId) — that is where the child's traffic belongs.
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
 * Task 10/11: turns a run record's `notes` (the ledger's full, ordered steer
 * history) into Activity-trail 'note' segments, appending only the ones this
 * card has never seen. Idempotent by construction: every SPECIALIST_RUN_CHANGED
 * carries the WHOLE notes array, not just a delta, so re-processing the same
 * run twice (a replayed attach, an unrelated status-only push) must not
 * duplicate a row already there.
 *
 * Task 11 judgment call (kept over the plan's "drop every note segment and
 * rebuild wholesale from run.notes"): a rebuild has no way to tell a stale,
 * out-of-order run event from the latest one, so a stale resend landing after
 * a newer live update (a plausible replay-then-live race; see the reducer test
 * of the same name) would silently DELETE a note row already on screen.
 * Append-by-id can only ever grow the list, so a resend with fewer notes can't
 * regress one already shown.
 *
 * ROADMAP L259 has since given SpecialistRunView a monotonic `seq`, and the
 * reducer now drops a straggler before it reaches here — so the rebuild is no
 * longer structurally impossible. It stays append-by-id anyway: `seq` is
 * absent on a card replayed from an older build, and append-by-id is safe
 * with or without a stamp. Trade-off: a note removed or edited server-side would not be
 * reflected here — accepted, because SpecialistNote's own contract is an
 * append-only steer history (never mutated after being written).
 *
 * Fix (Task 11): the id used to be `sa-note-${childId}-${note.at}` — two
 * notes landed in the same millisecond collided on id and the second was
 * silently deduped away as "already known". Keyed on the note's INDEX in the
 * array instead, matching the spec's stated id scheme; safe because the
 * ledger always resends the full, append-only notes array, so index i keeps
 * naming the same note across calls.
 *
 * Fix (2026-09-01 investigation, notes not interleaved): an unseen note used
 * to be APPENDED to the tail. Live that is usually where it belongs — nothing
 * later has arrived yet — but on a replay (reattach, restart, a late run push)
 * every tool row is already on the card, so a note sent mid-run showed up
 * AFTER tool calls that happened after it, and the trail lied as an audit log.
 * Now the note is inserted before the first segment stamped LATER than it
 * (every child segment carries the transcript event's own time since this
 * fix; a note carries the ledger's). A note later than everything still
 * appends, so the live path is unchanged. A segment with no stamp (an older
 * event shape) is never ordered against — it just keeps its place. Ids stay
 * index-based, so the resend idempotence above is untouched: placement only
 * ever happens the FIRST time a note is seen.
 *
 * Review fix (2026-09-04, F2/F6): the invariant is now TWO-sided. Child rows
 * (tool/text/thinking) go through the same insertByTime as notes, so a row
 * that reaches the reducer AFTER a note stamped later than it (transcript
 * events are rAF-batched, the ledger push is synchronous — a one-frame
 * window) slots before that note instead of landing below it. With every
 * stamped segment inserted by time the list stays time-ordered, which is what
 * the "first later segment" lookup silently assumed.
 */

/** Index of the LAST segment matching `pred`, or -1. */
function lastIndexWhere(segments: SubagentSegment[], pred: (s: SubagentSegment) => boolean): number {
  for (let i = segments.length - 1; i >= 0; i--) if (pred(segments[i])) return i;
  return -1;
}

/**
 * Insert a child segment at its time position, IN PLACE. The one ordering rule
 * for a specialist's Activity trail (see reconcileNoteSegments): a stamped
 * segment goes before the first segment stamped strictly LATER than it, else
 * at the tail — so equal stamps keep arrival order, and an unstamped segment
 * (an older event shape) is appended and never reordered, only skipped over.
 */
export function insertByTime(segments: SubagentSegment[], seg: SubagentSegment): void {
  const t = seg.timestamp;
  const at = t === undefined ? -1 : segments.findIndex(s => s.timestamp !== undefined && s.timestamp > t);
  if (at < 0) segments.push(seg);
  else segments.splice(at, 0, seg);
}
