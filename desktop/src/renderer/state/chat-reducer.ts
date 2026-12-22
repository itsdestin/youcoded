import {
  AssistantTurn,
  AssistantTurnSegment,
  ChatAction,
  ChatState,
  SessionChatState,
  TimelineEntry,
  SystemMarker,
  createSessionChatState,
  deserializeChatState,
  HISTORY_EXPAND_PROMPT_ID,
  abnormalStopReason,
  SerializedChatState,
} from './chat-types';
import { SubagentSegment, SpecialistNote, SpecialistRunView, ToolCallState, ToolGroupState, type PasswordAsk } from '../../shared/types';
import { pageEventToActions } from './transcript-page-actions';
import { appendAbovePending, hasMarker, markerAnchor, appendSystemMarker, matchingCompaction, replaceTrailingModelMarker } from './timeline-boundaries';
import { reconcilePageSources } from './page-source-anchors';
import { localUserMessage } from './local-user-message';
import { reconcileQueueBubbles, sendingBubblesFromStrip, boundPendingIndex, recordedUserMessage } from './queue-bubbles';
import { reduceSendsStale } from './stale-sends';
import { isPlaceholderModelId } from '../../shared/model-ids';
import { addTurnUsage, addSubagentUsage, addPatchLines, mergeTotals } from './session-totals';
import { applyBackgroundTaskEnd, applyTaskStop, ccBackgroundOnLaunch, commandWithKnownEnd, markHelperReopened, reopenResumedHelper, stopRunningBackground, stopRunningCommands } from './cc-background';
import { specialistFacts } from './native-run-facts';
import { ccCommandFromLaunch, nativeCommandFromRun, putCommand, settleCommands } from './background-commands';
import { answerStep, reannounced, reconcileAnswers } from './permission-answer';
import { updatePendingSendEntry } from './pending-send-entry';
import { interruptedAssistantTurns } from './interrupted-turn';
import { applyBrowserAsk } from './browser-ask-fact';
import { applyMediaAsk } from './media-ask-fact';
import { applyPeerDelivery } from './peer-delivery-fact';
import { applyWorkflowProgress, endUnloadedWorkflows } from './workflow-progress-fact';
import { applyRunningWork, keepCardsWithRunningWork } from './running-work-fact';
import { touchTurnTime } from './turn-time';
import { applyNotifyFact } from './notify-fact';

// Fix: message ids are used as React keys. A hydrated remote client restarts
// this counter at 0 while its snapshot already holds msg-1..msg-N, so new live
// messages reused existing keys and React mis-reconciled — messages rendering
// in the wrong place, not updating, or the list jumping after connect. The
// per-boot epoch makes ids unique across the hydrate boundary without pulling
// in a uuid/nanoid dependency, and keeps them greppable/ordered in logs.
const ID_EPOCH = Math.random().toString(36).slice(2, 8);
let messageCounter = 0;
function nextMessageId(): string {
  return `msg-${ID_EPOCH}-${++messageCounter}`;
}

let groupCounter = 0;
function nextGroupId(): string {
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
function isCompactCommandEcho(text: string): boolean {
  return /^\/compact(\s|$)/.test(text.trim());
}

/** The computer's time and a phone's own clock are compared in one place (COMPACTION_COMPLETE); a phone running slightly ahead must not strand its spinner. */
const CLOCK_SLACK_MS = 120_000;

/** A message's text minus every space, tab and line break (see sameUserMessage). */
function visibleText(s: string): string {
  return s.replace(/\s+/g, '');
}

/**
 * Whether a transcript user line is the message a pending bubble drew: the exact text, or, for a
 * message sent with attachments, the same words once the bubble's attachment paths and Claude
 * Code's `[Image #N]` placeholders are set aside. WHY (2026-09-11 order investigation): the bubble
 * reads "<path> what is this" while Claude Code records "[Image #1] what is this", so it never
 * confirmed and stayed pinned at the bottom beside the recorded copy.
 */
function sameUserMessage(message: { content: string; attachments?: string[] }, recorded: string): boolean {
  if (message.content === recorded) return true;
  // WHY spacing is ignored (2026-09-23): CC can record a message with its spacing changed (a
  // pasted tab swallowed as the Tab key), and an exact-only match drew the recorded copy at the
  // top while the bubble stayed pinned below every reply. See docs/chat-reducer.md.
  if (visibleText(message.content) === visibleText(recorded)) return true;
  const paths = message.attachments;
  if (!paths?.length) return false;
  const words = (s: string) => {
    let out = s;
    for (const p of paths) out = out.split(p).join(' ');
    return visibleText(out.replace(/\[Image #\d+\]/g, ' '));
  };
  return words(message.content) === words(recorded);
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
function stableStringify(value: unknown): string {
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

/** The run view MINUS its ordering stamp. ROADMAP L259: `seq` changes on every
 *  projection by design, so it must not take part in the "did anything
 *  actually change" comparison that absorbs a delivery cycle's four
 *  byte-identical pushes. */
function withoutSeq(run: SpecialistRunView): Omit<SpecialistRunView, 'seq'> {
  const { seq: _seq, ...rest } = run;
  return rest;
}

/** A streamed chunk that is nothing but whitespace (or empty). */
function isBlankDelta(text: string): boolean {
  return text.trim() === '';
}

/**
 * True when a native delta with this partId would MERGE into the open turn's
 * last segment (same type, same partId) rather than open a new segment. Reads
 * the session without creating a turn — the caller uses it to decide whether a
 * blank chunk has a paragraph to join (keep) or would stand alone (drop).
 */
function mergesIntoOpenSegment(
  session: SessionChatState,
  type: 'text' | 'reasoning',
  partId: string | undefined,
): boolean {
  if (!partId || !session.currentTurnId) return false;
  const turn = session.assistantTurns.get(session.currentTurnId);
  const last = turn?.segments[turn.segments.length - 1];
  return !!last && last.type === type && last.partId === partId;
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
function markSeen(session: SessionChatState, uuid: string): Set<string> {
  const set = session.seenUuids ?? new Set<string>();
  set.add(uuid);
  return set;
}

/**
 * Returns the current assistant turn (or creates a new one).
 * All assistant text and tool groups within a single turn accumulate here.
 */
function getOrCreateTurn(session: SessionChatState, timestamp?: number): {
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
 * Place a tool id in the session's current tool group, creating the turn and/or
 * group if needed. IDEMPOTENT by tool id: an id already in a group leaves both
 * the group and currentGroupId untouched, so a re-emit can never render a
 * duplicate card or retarget where subsequent tools land.
 *
 * Shared by TRANSCRIPT_TOOL_USE and NATIVE_TOOL_PREPARING. It MUST stay one
 * function: the whole preparing-card design rests on the two paths placing a
 * card identically, so the real tool-use supersedes the preparing entry in
 * place instead of adding a second card beside it.
 */
function placeToolInCurrentGroup(
  session: SessionChatState,
  toolUseId: string,
): {
  assistantTurns: Map<string, AssistantTurn>;
  timeline: TimelineEntry[];
  toolGroups: Map<string, ToolGroupState>;
  currentGroupId: string | null;
  currentTurnId: string;
} {
  // WHY no up-front copies (perf, 2026-09-23): a tool joining an open group or
  // already placed changes neither assistantTurns nor toolGroups, so each Map is
  // copied only on the branch that writes it — an unchanged Map keeps its identity.
  const turnExists = !!session.currentTurnId && session.assistantTurns.has(session.currentTurnId);
  const created = turnExists ? null : getOrCreateTurn(session);
  let assistantTurns = created ? created.assistantTurns : session.assistantTurns;
  let timeline = created ? created.timeline : session.timeline;
  const currentTurnId = created ? created.currentTurnId : session.currentTurnId!;
  let toolGroups = session.toolGroups;
  let currentGroupId = session.currentGroupId;

  // The watcher deliberately re-emits tool-use on repeated uuids (CC rewrites
  // the same JSONL line as the assistant message grows, and a rewrite may carry
  // NEW tool_use blocks), relying on "the reducer dedupes by toolUseId" — true
  // of the toolCalls Map, but a group append would add the id a second time,
  // rendering a duplicate ToolCard. Symptom was most visible on
  // AskUserQuestion: AssistantTurnBubble hides awaiting-approval tools from
  // groups, so both copies only became visible once answered.
  // See transcript-watcher.ts readNewLines (~line 679) for the emit contract.
  let existingGroupId: string | null = null;
  for (const [gid, group] of toolGroups) {
    if (group.toolIds.includes(toolUseId)) { existingGroupId = gid; break; }
  }

  if (existingGroupId) {
    // Already placed by an earlier emit of this same tool.
  } else if (currentGroupId && toolGroups.has(currentGroupId)) {
    const group = toolGroups.get(currentGroupId)!;
    toolGroups = new Map(toolGroups);
    toolGroups.set(currentGroupId, { ...group, toolIds: [...group.toolIds, toolUseId] });
  } else {
    currentGroupId = nextGroupId();
    toolGroups = new Map(toolGroups);
    toolGroups.set(currentGroupId, { id: currentGroupId, toolIds: [toolUseId] });
    // A just-created turn's Map is already a private copy; an existing one is
    // the session's own and must be copied before writing.
    if (!created) assistantTurns = new Map(assistantTurns);
    const turn = assistantTurns.get(currentTurnId)!;
    const last = turn.segments.at(-1);
    if (turn.presentationReferences && last?.type === 'system-marker') {
      timeline = getOrCreateTurn({ ...session, timeline }).timeline;
    }
    assistantTurns.set(currentTurnId, {
      ...turn,
      segments: [...turn.segments, { type: 'tool-group', groupId: currentGroupId }],
    });
  }

  return { assistantTurns, timeline, toolGroups, currentGroupId, currentTurnId };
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
function removePreparingTool(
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

/**
 * Inject a plan segment into the current turn for an ExitPlanMode tool_use.
 * Returns a new assistantTurns Map (or the original if no injection happened).
 *
 * - Dedups by toolUseId so re-emits of the same tool_use don't duplicate bubbles.
 * - If `beforeGroupId` is provided (merge-synthetic path, where the tool-group
 *   already exists), splices the plan segment in before it so the plan renders
 *   above the approval card. Otherwise appends.
 */
function injectPlanSegment(
  assistantTurns: Map<string, AssistantTurn>,
  currentTurnId: string,
  toolUseId: string,
  toolInput: Record<string, unknown>,
  beforeGroupId?: string,
): Map<string, AssistantTurn> {
  const plan = toolInput.plan;
  if (typeof plan !== 'string' || !plan) return assistantTurns;
  const turn = assistantTurns.get(currentTurnId);
  if (!turn) return assistantTurns;
  const planFilePath = typeof toolInput.planFilePath === 'string' ? toolInput.planFilePath : undefined;
  const existingIdx = turn.segments.findIndex(
    (s) => s.type === 'plan' && s.toolUseId === toolUseId,
  );
  let newSegments: AssistantTurnSegment[];
  if (existingIdx >= 0) {
    // Update in place: dedup must prevent duplicate bubbles, NOT freeze stale
    // content. If an earlier tool_use emit carried partial/empty input and a
    // later emit has the full plan, the bubble needs to reflect the latest.
    // Preserve the original messageId so React keeps the same bubble identity.
    const existing = turn.segments[existingIdx];
    if (existing.type !== 'plan') return assistantTurns;
    if (
      existing.content === plan &&
      existing.planFilePath === planFilePath &&
      existing.allowedPrompts === toolInput.allowedPrompts
    ) {
      return assistantTurns;
    }
    const updatedSeg: AssistantTurnSegment = {
      ...existing,
      content: plan,
      planFilePath,
      allowedPrompts: toolInput.allowedPrompts,
    };
    newSegments = [
      ...turn.segments.slice(0, existingIdx),
      updatedSeg,
      ...turn.segments.slice(existingIdx + 1),
    ];
  } else {
    const planSeg: AssistantTurnSegment = {
      type: 'plan',
      messageId: nextMessageId(),
      toolUseId,
      content: plan,
      planFilePath,
      allowedPrompts: toolInput.allowedPrompts,
    };
    if (beforeGroupId) {
      const idx = turn.segments.findIndex(
        (s) => s.type === 'tool-group' && s.groupId === beforeGroupId,
      );
      newSegments = idx >= 0
        ? [...turn.segments.slice(0, idx), planSeg, ...turn.segments.slice(idx)]
        : [...turn.segments, planSeg];
    } else {
      newSegments = [...turn.segments, planSeg];
    }
  }
  const updated = new Map(assistantTurns);
  updated.set(currentTurnId, { ...turn, segments: newSegments });
  return updated;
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
function endTurn(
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
function applySubagentEvent(state: ChatState, action: ChatAction): ChatState {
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

/**
 * Specialists 1c: which Task card owns a child. Prefer the explicit
 * parentToolCallId (the ledger and the ask router both carry it); fall back to
 * the card whose run/agentId names the child — covers a routed ask that
 * arrived without the id (older host) after the run record already landed.
 */
/** G-1 resume rule (spec §5.7): a Bash card whose result announced a shell id
 *  but that carries no live run record after replay was running when the app
 *  quit (a live registry would have replayed its record before this point).
 *  Returns null when no card changes so the reducer can keep its Map ref. */
export function markOrphanedShellRuns(toolCalls: Map<string, ToolCallState>, parked?: Map<string, unknown>): Map<string, ToolCallState> | null {
  let out: Map<string, ToolCallState> | null = null;
  for (const [id, card] of toolCalls) {
    // A record the host refilled (session:open) is parked until its card appears: it is the truth, not "stopped when the app quit".
    if (card.toolName !== 'Bash' || card.shellRun || !card.response || parked?.has(id)) continue;
    const m = /\(shell id (sh-[0-9a-f]+)\)/.exec(card.response);
    if (!m) continue;
    out ??= new Map(toolCalls);
    out.set(id, {
      ...card,
      shellRun: {
        toolUseId: card.toolUseId, shellId: m[1], status: 'stopped', stopReason: 'app-quit',
        detached: /^Still running after/.test(card.response),
        // Unknown after a restart: the card hides the timer and the log line
        // when these are empty rather than inventing "0s" or a blank path.
        startedAt: 0, tail: '', logPath: '',
      },
    });
  }
  return out;
}

function findSpecialistCard(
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
function insertByTime(segments: SubagentSegment[], seg: SubagentSegment): void {
  const t = seg.timestamp;
  const at = t === undefined ? -1 : segments.findIndex(s => s.timestamp !== undefined && s.timestamp > t);
  if (at < 0) segments.push(seg);
  else segments.splice(at, 0, seg);
}
function reconcileNoteSegments(
  existing: SubagentSegment[] | undefined,
  notes: SpecialistNote[] | undefined,
  childId: string,
): SubagentSegment[] | undefined {
  if (!notes || notes.length === 0) return existing;
  const known = new Set((existing ?? []).filter(s => s.type === 'note').map(s => s.id));
  let segs = existing;
  for (let i = 0; i < notes.length; i++) {
    const note = notes[i];
    const id = `sa-note-${childId}-${i}`;
    if (known.has(id)) continue;
    const seg: SubagentSegment = { type: 'note', id, content: note.text, from: note.from, timestamp: note.at };
    const list = [...(segs ?? [])];
    insertByTime(list, seg);
    segs = list;
    known.add(id);
  }
  return segs;
}

/** Specialists 1c: patch one tool segment (by requestId) inside every Task
 *  card. Returns null when no nested segment holds that requestId. */
function patchNestedAsk(
  toolCalls: Map<string, ToolCallState>,
  requestId: string,
  patch: (seg: Extract<SubagentSegment, { type: 'tool' }>) => Extract<SubagentSegment, { type: 'tool' }>,
  // Also match a running row a resolution already cleared of this id (batch 2: an expiry
  // that follows the resolution must still reach it).
  matchResolved = false,
): Map<string, ToolCallState> | null {
  for (const [id, tool] of toolCalls) {
    const segs = tool.subagentSegments;
    if (!segs) continue;
    const idx = segs.findIndex(s => s.type === 'tool'
      && (s.requestId === requestId || (matchResolved && s.status === 'running' && s.resolvedRequestId === requestId)));
    if (idx < 0) continue;
    const seg = segs[idx] as Extract<SubagentSegment, { type: 'tool' }>;
    const nextSegs = [...segs];
    nextSegs[idx] = patch(seg);
    const out = new Map(toolCalls);
    out.set(id, { ...tool, subagentSegments: nextSegs });
    return out;
  }
  return null;
}

/** A stall WARNING belongs to the amber 'stuck' state and nothing else.
 *
 *  WHY (roadmap: the amber "Still waiting" card and the "Retrying in 15s…"
 *  countdown could flicker back and forth): only the heartbeat case writes
 *  `stallWarning`, but a dozen cases write `attentionState: 'ok'` and leave it
 *  set. ChatView shows ThinkingIndicator whenever the state is 'ok', and
 *  ThinkingIndicator turns a leftover warning into the countdown — so an
 *  unrelated update (a helper's permission card, a tool event) swapped the
 *  amber card for a countdown the host never announced, and the next warning
 *  swapped it back. Same shape as `stalledSince`: one rule at one place, not a
 *  `stallWarning: null` line in every 'ok' writer (and the next one forgotten). */
/**
 * USER_PROMPT turns the working spinner on at send time. When the message turns out never to have reached the computer, that spinner is cleared, but ONLY
 * if nothing else is going on in the conversation (no turn in flight, no tool, no compaction): a message sent mid-turn must not stop the running turn's spinner.
 */
function spinnerWithNoTurn(session: SessionChatState): Partial<SessionChatState> {
  const idle = !session.currentTurnId && session.activeTurnToolIds.size === 0 && !session.compactionPending;
  return idle && session.isThinking ? { isThinking: false } : {};
}

export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  const browserAsk = applyBrowserAsk(state, action); // browser-ask-fact.ts (card #205)
  if (browserAsk) return browserAsk;
  const mediaAsk = applyMediaAsk(state, action); // media-ask-fact.ts (card #267)
  if (mediaAsk) return mediaAsk;
  const delivery = applyPeerDelivery(state, action); // peer-delivery-fact.ts (deck cc-workflows-messaging A-8)
  if (delivery) return delivery;
  const workflow = applyWorkflowProgress(state, action); // workflow-progress-fact.ts (deck cc-workflows-messaging A-4)
  if (workflow) return workflow;
  const work = applyRunningWork(state, action); // running-work-fact.ts (2026-12-19)
  if (work) return work;
  let next = chatReducerCases(state, action);
  const id = (action as { sessionId?: string }).sessionId;
  if (next === state || !id) return next;
  next = touchTurnTime(state, next, id, action);
  next = applyParkedSpecialistRuns(state, next, id);
  next = applyParkedShellRuns(state, next, id);
  // WHY in the wrapper: it covers every path that adds a tool card or a user turn (live, a phone's fill, a replay).
  next = applyNotifyFact(state, next, id, action);
  next = keepCardsWithRunningWork(next, id, action);
  const s = next.get(id);
  if (!s || !s.stallWarning || s.attentionState === 'stuck') return next;
  const fixed = new Map(next);
  fixed.set(id, { ...s, stallWarning: null });
  return fixed;
}

/** Hand every parked helper record whose card has now appeared to the normal
 *  SPECIALIST_RUN_CHANGED case.
 *
 *  WHY (roadmap: after a reload a helper's card could come back with no notes):
 *  a reload sends the history and the helper records separately, and the
 *  history's tool events reach the reducer through a frame batcher while the
 *  records are dispatched at once — so a record routinely arrived before the
 *  Task card existed and was dropped. A finished helper never sends another,
 *  so its notes and status never came back. The same happens when the card
 *  sits on an older history page that loads later. Parking the record and
 *  applying it when the card shows up closes both. Runs only when the
 *  session's tool cards actually changed. */
function applyParkedSpecialistRuns(prev: ChatState, next: ChatState, id: string): ChatState {
  const s = next.get(id);
  if (!s?.parkedSpecialistRuns?.size || prev.get(id)?.toolCalls === s.toolCalls) return next;
  let out = next;
  for (const [childId, run] of s.parkedSpecialistRuns) {
    const current = out.get(id)!;
    if (!findSpecialistCard(current.toolCalls, { parentToolCallId: run.parentToolCallId, childId })) continue;
    const parked = new Map(current.parkedSpecialistRuns);
    parked.delete(childId);
    const unparked = new Map(out);
    unparked.set(id, { ...current, parkedSpecialistRuns: parked.size ? parked : undefined });
    out = chatReducerCases(unparked, { type: 'SPECIALIST_RUN_CHANGED', sessionId: id, run });
  }
  return out;
}

/** Hand every parked native-shell record whose Bash card has now appeared to the
 *  normal SHELL_RUN_CHANGED case (audit D1) — the shell twin of applyParkedSpecialistRuns.
 *  Runs only when the session's tool cards actually changed. */
function applyParkedShellRuns(prev: ChatState, next: ChatState, id: string): ChatState {
  const s = next.get(id);
  if (!s?.parkedShellRuns?.size || prev.get(id)?.toolCalls === s.toolCalls) return next;
  let out = next;
  for (const [toolUseId, run] of s.parkedShellRuns) {
    const current = out.get(id)!;
    if (!current.toolCalls.has(toolUseId)) continue;
    const parked = new Map(current.parkedShellRuns);
    parked.delete(toolUseId);
    const unparked = new Map(out);
    unparked.set(id, { ...current, parkedShellRuns: parked.size ? parked : undefined });
    out = chatReducerCases(unparked, { type: 'SHELL_RUN_CHANGED', sessionId: id, run });
  }
  return out;
}

function chatReducerCases(state: ChatState, action: ChatAction): ChatState {
  const next = new Map(state);

  switch (action.type) {
    case 'RESET': {
      return new Map();
    }

    // WHY (one-core R5-2): a screen is filled by `session:open` (main/session-open.ts), not by a copy of another window's chat
    // state, so the old HYDRATE_CHAT_STATE (the phone's snapshot apply, with its degraded/kept/carry-unsent rules) is gone. What is
    // left is the dev workbench's seeding: it builds timelines by replaying fixtures through this reducer and hands the result in
    // whole (workbench/seed-chat.ts). Nothing on a real screen dispatches it.
    case 'CHAT_STATE_SEEDED': {
      if (action.sessions.sessions.length === 0) return state;
      const copies = deserializeChatState(action.sessions);
      for (const [id, copy] of copies) next.set(id, copy);
      return next;
    }

    // A fresh page is about to be applied to a session this screen already shows (a reconnect that found the record changed or
    // the gap too old, a Refresh, or the first open): start the session over so the answer is the only source. What is
    // renderer-local survives: rows this screen queued (a native queued send waits for the host to drain it).
    case 'SESSION_FILL_RESET': {
      const prev = next.get(action.sessionId);
      // Also kept: this screen's own sends the transcript has not echoed yet (pending bubbles). The echo, when the fill's recent past or a
      // later live event carries it, confirms the oldest matching pending (TRANSCRIPT_USER_MESSAGE) instead of appending a second copy.
      // WHY the failure card too (waiting-notice T4): it is not in the page the fill brings, so a refresh would silently remove a
      // "Couldn't compact" the person has not acted on yet.
      const pending = prev ? prev.timeline.filter((e) => (e.kind === 'user' && e.pending) || e.kind === 'control-failure') : [];
      next.set(action.sessionId, { ...createSessionChatState(), ...(prev ? { queuedMessages: prev.queuedMessages, timeline: pending } : {}) });
      return next;
    }

    // The record says a turn is in flight and this screen's copy, filled from a page, does not show it (a page read from disk cannot
    // say; a Claude Code turn that was mid-answer when this screen opened). Only ever turns the thinking indicator ON: ending a
    // turn is the transcript's job (turn-complete / the idle marker), never a fill's.
    case 'SESSION_WORKING_SYNCED': {
      const session = next.get(action.sessionId);
      if (!session || !action.working || session.isThinking) return state;
      next.set(action.sessionId, { ...session, isThinking: true });
      return next;
    }

    case 'SESSION_INIT': {
      if (!next.has(action.sessionId)) {
        next.set(action.sessionId, createSessionChatState());
      }
      return next;
    }

    case 'SESSION_REMOVE': {
      next.delete(action.sessionId);
      return next;
    }

    case 'SESSION_STATE_MOVE': {
      const moving = next.get(action.from);
      if (!moving) return state;
      next.delete(action.from);
      next.set(action.to, moving);
      return next;
    }

    case 'UNSENT_RETAINED':
    case 'USER_PROMPT': {
      const session = next.get(action.sessionId);
      if (!session) return state;

      // WHY separate: admitted sends and retained refusals share a bubble, not turn-start side effects.
      next.set(action.sessionId, localUserMessage(session, action, nextMessageId()));
      return next;
    }

    case 'SEND_TRANSPORT':
    case 'SEND_NOTE': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      const timeline = updatePendingSendEntry(session.timeline, action);
      if (!timeline) return state;
      // A definitely unreceived message starts no turn; unknown remains pending without PTY retries.
      next.set(action.sessionId, { ...session, timeline, ...(action.type === 'SEND_NOTE' && action.note === 'not-sent' ? spinnerWithNoTurn(session) : {}) });
      return next;
    }

    case 'SENDS_STALE': { // a sent bubble is never pinned at the bottom forever (stale-sends.ts, Destin 2026-11-18)
      const session = next.get(action.sessionId), updated = session && reduceSendsStale(session, action.messageIds, action.now, spinnerWithNoTurn);
      return updated ? (next.set(action.sessionId, updated), next) : state;
    }

    case 'SEND_DISCARD': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      const idx = session.timeline.findIndex((e) => e.kind === 'user' && e.pending === true && e.sendId === action.sendId);
      if (idx < 0) return state;
      next.set(action.sessionId, { ...session, timeline: [...session.timeline.slice(0, idx), ...session.timeline.slice(idx + 1)], ...spinnerWithNoTurn(session) });
      return next;
    }

    // One-core R5-4a: the host's queue as it is now. Same rows and order = the very same state back (no redraw).
    case 'QUEUE_SYNCED': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      const cur = session.queuedMessages;
      const reconciled = reconcileQueueBubbles(session.timeline, action.queue, action.bound), movedToStrip = reconciled.movedToStrip;
      // A strip row Claude Code just took starts its turn now: the thinking spinner shows under its new bubble.
      const { timeline, added: startedTurn } = sendingBubblesFromStrip(reconciled.timeline, cur, action.queue, action.sending, action.bound, action.at, nextMessageId);
      // Bounded host rows include epoch/pause/checkout/status; equal text is not equal ownership.
      if (timeline === session.timeline && JSON.stringify(cur) === JSON.stringify(action.queue)) return state;
      next.set(action.sessionId, { ...session, timeline, queuedMessages: JSON.stringify(cur) === JSON.stringify(action.queue) ? cur : structuredClone(action.queue), ...(movedToStrip ? spinnerWithNoTurn(session) : {}), ...(startedTurn ? { isThinking: true } : {}) }); // a bubble moved to the strip started no turn; one taken from it did
      return next;
    }

    case 'MODEL_SWITCH_RETRACT': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      const timeline = session.timeline.filter((e) => !(e.kind === 'system-marker' && e.marker.id === action.markerId));
      let assistantTurns = session.assistantTurns;
      for (const [id, turn] of session.assistantTurns) {
        const segments = turn.segments.filter(segment => !(segment.type === 'system-marker' && segment.marker.id === action.markerId));
        if (segments.length === turn.segments.length) continue;
        if (assistantTurns === session.assistantTurns) assistantTurns = new Map(assistantTurns);
        assistantTurns.set(id, { ...turn, segments });
      }
      if (timeline.length === session.timeline.length && assistantTurns === session.assistantTurns) return state;
      next.set(action.sessionId, { ...session, timeline, assistantTurns });
      return next;
    }

    // One-core R5-4a: the host announced the session's model (see SessionChatState.modelAnnounced for why it waits for a later turn).
    case 'MODEL_ANNOUNCED': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      if (session.modelAnnounced?.model === action.model) return state;
      next.set(action.sessionId, { ...session, modelAnnounced: { model: action.model, turnId: session.currentTurnId } });
      return next;
    }

    case 'AGY_NOTE': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      // WHY only below the last "Conversation cleared" line: a plan written after a Clear is a new one; editing the note above the line would
      // change what was said before it and show nothing where the person is reading. Its id then carries the time, so the two stay apart.
      const cleared = session.timeline.reduce((last, e, i) => (e.kind === 'system-marker' && e.marker.id.startsWith('clear-') ? i : last), -1);
      const isNote = (id: string) => id === action.markerId || id.startsWith(`${action.markerId}@`);
      const at = session.timeline.findIndex((e, i) => i > cleared && e.kind === 'system-marker' && isNote(e.marker.id));
      const entry = at >= 0 ? session.timeline[at] : undefined;
      const id = entry?.kind === 'system-marker' ? entry.marker.id : cleared >= 0 ? `${action.markerId}@${action.timestamp}` : action.markerId;
      const marker = { id, timestamp: action.timestamp, label: action.label, variant: 'info' as const };
      if (at >= 0) {
        if ((session.timeline[at] as { marker: { label: string } }).marker.label === action.label) return state;
        const timeline = [...session.timeline];
        timeline[at] = { kind: 'system-marker', marker };
        next.set(action.sessionId, { ...session, timeline });
        return next;
      }
      next.set(action.sessionId, { ...session, ...appendSystemMarker(session, marker) });
      return next;
    }

    case 'QUEUED_MESSAGE_ADDED': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      if (session.queuedMessages.some((q) => q.queueId === action.queueId)) return state; // one row per send
      next.set(action.sessionId, { ...session, queuedMessages: [...session.queuedMessages,
        { queueId: action.queueId, content: action.content, timestamp: action.timestamp, status: 'waiting', ...(action.attachments?.length ? { attachments: action.attachments } : {}) }] });
      return next;
    }

    case 'QUEUED_MESSAGE_SETTLED': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      const idx = session.queuedMessages.findIndex((q) => q.queueId === action.queueId);
      if (idx === -1) return state; // the recorded line already took the row and drew the bubble
      const without = { ...session, queuedMessages: [...session.queuedMessages.slice(0, idx), ...session.queuedMessages.slice(idx + 1)] };
      next.set(action.sessionId, localUserMessage(without, { type: 'USER_PROMPT', sessionId: action.sessionId, content: action.content, timestamp: action.timestamp, attachments: action.attachments, sendId: action.sendId }, nextMessageId()));
      return next;
    }

    case 'USER_LINE_RETRACTED': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      const idx = session.timeline.findIndex((e) => e.kind === 'user' && e.uuid === action.uuid);
      if (idx === -1) return state;
      next.set(action.sessionId, { ...session, timeline: [...session.timeline.slice(0, idx), ...session.timeline.slice(idx + 1)], ...spinnerWithNoTurn(session) });
      return next;
    }

    // Task 12 (replaces QUEUED_PROMPT_CANCELED): removes a queuedMessages
    // entry by queueId. Dispatched by the strip's Cancel/Edit handlers on
    // BOTH native:queue-remove outcomes (see App.tsx) — success (the row is
    // genuinely gone) and too-late (the row's counterpart is about to land,
    // or already has landed, in the timeline via TRANSCRIPT_USER_MESSAGE's
    // drain-side removal below, so removing it here too is a harmless
    // possible-no-op that guarantees the strip row doesn't linger). No-op
    // (not an error) when the id isn't found.
    case 'QUEUED_MESSAGE_REMOVED': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      const idx = session.queuedMessages.findIndex((q) => q.queueId === action.queueId);
      if (idx === -1) return state;
      const queuedMessages = [
        ...session.queuedMessages.slice(0, idx),
        ...session.queuedMessages.slice(idx + 1),
      ];
      next.set(action.sessionId, { ...session, queuedMessages });
      return next;
    }

    case 'SHOW_PROMPT': {
      let session = next.get(action.sessionId);
      if (!session) {
        session = createSessionChatState();
        next.set(action.sessionId, session);
      }

      const timeline = appendAbovePending(
        session.timeline.filter((e) => !(e.kind === 'prompt' && e.prompt.promptId === action.promptId)),
        {
          kind: 'prompt',
          prompt: {
            promptId: action.promptId,
            title: action.title,
            description: action.description,
            buttons: action.buttons, defaultIndex: action.defaultIndex,
          },
        },
      );

      next.set(action.sessionId, { ...session, timeline });
      return next;
    }

    case 'COMPLETE_PROMPT': {
      const session = next.get(action.sessionId);
      if (!session) return state;

      const timeline = session.timeline.map((e) => {
        if (e.kind === 'prompt' && e.prompt.promptId === action.promptId) {
          return { ...e, prompt: { ...e.prompt, completed: action.selection } };
        }
        return e;
      });

      next.set(action.sessionId, { ...session, timeline });
      return next;
    }

    case 'DISMISS_PROMPT': {
      const session = next.get(action.sessionId);
      if (!session) return state;

      const timeline = session.timeline.filter(
        (e) => !(e.kind === 'prompt' && e.prompt.promptId === action.promptId && !e.prompt.completed),
      );

      next.set(action.sessionId, { ...session, timeline });
      return next;
    }

    // Process exited — if the session was still working (in-flight tools OR
    // isThinking) OR exited nonzero, surface this as 'session-died'. Clean
    // exits during idle are no-ops (we don't want a banner when the user
    // intentionally closes a quiet session).
    case 'SESSION_PROCESS_EXITED': {
      const exited = next.get(action.sessionId);
      if (!exited) return state;
      // Nothing is running any more, whatever the computer's last list said.
      const workflowRuns = endUnloadedWorkflows(exited);
      const session = exited.runningWork || workflowRuns !== exited.workflowRuns ? { ...exited, runningWork: undefined, workflowRuns } : exited;
      const hadInFlight = session.isThinking || session.activeTurnToolIds.size > 0;
      // Claude Code's background helpers and commands die with its process,
      // and no notice will ever say so — without this their cards spin forever.
      const toolCalls = stopRunningBackground(session.toolCalls, () => true);
      // The background-command list ends with the process too (a persistent Monitor included).
      const backgroundCommands = stopRunningCommands(session.backgroundCommands, () => true);
      if (action.exitCode === 0 && !hadInFlight) {
        if (session === exited && toolCalls === session.toolCalls && backgroundCommands === session.backgroundCommands) return state;
        next.set(action.sessionId, { ...session, toolCalls, backgroundCommands });
        return next;
      }
      next.set(action.sessionId, {
        ...session,
        toolCalls,
        backgroundCommands,
        ...endTurn({ ...session, toolCalls }),
        // Override endTurn's 'ok' reset — this is the state we want to surface.
        attentionState: 'session-died',
      });
      return next;
    }

    // Native runtime: a provider/stream failure ended the turn. endTurn()
    // resets attentionState to 'ok' and clears errorMessage; we override with
    // 'error' + the message AFTER the spread — same spread-then-override
    // pattern SESSION_PROCESS_EXITED uses for 'session-died'.
    case 'NATIVE_SESSION_ERROR': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      // Same reasoning as TRANSCRIPT_INTERRUPT's: a turn that died on a provider
      // error still spent whatever its completed steps spent, and turn-complete —
      // the only event that used to carry usage — never fires for it. Totals
      // only; never stamped on the turn (see that case for why).
      const totals = action.usage && action.uuid && !session.seenUuids.has(action.uuid)
        ? addTurnUsage(session.totals, action.usage)
        : session.totals;
      next.set(action.sessionId, {
        ...session,
        totals,
        seenUuids: totals === session.totals || !action.uuid
          ? session.seenUuids
          : markSeen(session, action.uuid),
        ...endTurn(session, action.message, undefined, action.timestamp),
        attentionState: 'error',
        errorMessage: action.message,
        errorCode: action.errorCode ?? null,
        errorKind: action.errorKind ?? null,
      });
      return next;
    }

    // Step 3 (2026-08-17, broadened): the session's STARTING context — the full
    // accounting the session-start panel renders (system prompt, project
    // instructions as-truncated, skills, tools, dropped MCP servers). Session
    // level (not a timeline entry) so it survives resume. No-op when unchanged.
    case 'SESSION_CONTEXT': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      const ctx = action.context ?? null;
      if (JSON.stringify(session.sessionContext) === JSON.stringify(ctx)) return state;
      next.set(action.sessionId, { ...session, sessionContext: ctx });
      return next;
    }

    // Native model residency changed (loaded/loading/sleeping/unloaded). Purely
    // informational — does NOT touch the turn/attention machinery. Drives the
    // ModelLoadingBar (unloaded → reload; loading → loading indicator).
    case 'NATIVE_MODEL_STATE_CHANGED': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      const loadedBytes = action.loadedBytes ?? null;
      const loadExpectedMs = action.loadExpectedMs ?? null;
      // Latches true the first time the model reaches 'loaded'. The Reload prompt
      // keys on this so a fresh session's initial 'unloaded'/'loading' (before its
      // eager load completes) shows the loading bar, not a spurious Reload button.
      // Per MODEL: after a switch, the old model having loaded says nothing about
      // the new one — carrying it over offered "Reload" for a model never loaded.
      const sameModel = session.modelInfo?.modelId === action.modelId;
      const everResident = (sameModel && session.modelEverResident) || action.state === 'loaded';
      // No-op unless state, model, load-progress bytes, OR the ever-resident latch
      // changed (bytes climb while state stays 'loading', and must re-render).
      if (session.modelState === action.state
          && session.modelInfo?.modelId === action.modelId
          && session.modelLoadedBytes === loadedBytes
          && session.modelLoadExpectedMs === loadExpectedMs
          && session.modelEverResident === everResident) return state;
      next.set(action.sessionId, {
        ...session,
        modelState: action.state,
        modelInfo: { modelId: action.modelId, sizeBytes: action.sizeBytes },
        modelLoadedBytes: loadedBytes,
        modelLoadExpectedMs: loadExpectedMs,
        modelEverResident: everResident,
      });
      return next;
    }

    // Plan 2b: another device took over this session's lease. See the inline
    // comment below — as of the "Moved Gate" follow-up this only ends the turn
    // cleanly; the user-facing surface moved to App.tsx's MovedGate.
    case 'SESSION_MOVED': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      // Plan 2b "Moved Gate" (2026-07-14): SESSION_MOVED now ONLY ends the
      // in-flight turn cleanly (endTurn — attention resets to 'ok', NOT a
      // terminal error). It NO LONGER appends a timeline marker: the holder side
      // destroys the session immediately after (SESSION_REMOVE wipes the whole
      // chat state, so any appended marker was deleted back-to-back and never
      // rendered). The user-facing "this session was taken over on <device>"
      // surface is now App.tsx's MovedGate (a full-page gate over the session),
      // driven off the enriched session:moved push — not this reducer.
      next.set(action.sessionId, { ...session, ...endTurn(session) });
      return next;
    }

    // Pure state write from the classifier driver hook. Gated by the hook
    // itself (only dispatches when mapped state differs), so no guard needed.
    case 'ATTENTION_STATE_CHANGED': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      if (session.attentionState === action.state) return state;
      // WHY onlyFrom (R5-4b): the computer says "no longer stuck" about ITS own reading; it must not wipe a state another writer set (died, error).
      if (action.onlyFrom !== undefined && session.attentionState !== action.onlyFrom) return state;
      next.set(action.sessionId, { ...session, attentionState: action.state });
      return next;
    }

    case 'TRANSCRIPT_THINKING_HEARTBEAT': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      // WHY: the attach snapshot is sent after history, but may have been
      // captured before a newer live push. UUID dedup is separate from the
      // durable seenUuids set, and an ordinary heartbeat must preserve usage.
      if (action.usageProgress && action.uuid && action.uuid === session.usageProgressUuid) return state;
      const newerProgress = !!action.usageProgress && action.timestamp !== undefined
        && action.timestamp > session.usageProgressAt;
      if (action.usageProgress && !newerProgress) return state;
      // Three heartbeat shapes, in descending severity:
      //   stalled     → the turn is parked. RED dot, card on screen.
      //   stallWarning→ stage 1, "may be wrong, I don't know". AMBER dot.
      //   plain       → activity resumed. Clears both.
      //
      // Fix (2026-08-16): the warning branch used to set 'ok', so the dot stayed
      // GREEN for the whole countdown — the app asserting health while telling
      // the user it may be hanging. 'stuck' is the state that means exactly
      // "something may be wrong and I don't know", which is what a warning is.
      const attentionState = action.stalled ? 'stalled'
        : action.stallWarning ? 'stuck'
        : 'ok';
      next.set(action.sessionId, {
        ...session,
        // A stall (or plain host heartbeat) also fences an older progress-only
        // attach; otherwise its implicit 'ok' would dismiss the newer warning.
        ...(action.timestamp !== undefined && action.timestamp > session.usageProgressAt
          ? { usageProgressAt: action.timestamp } : {}),
        ...(newerProgress ? {
          inProgressUsage: action.usageProgress!,
          usageProgressUuid: action.uuid ?? null,
          // A measured window from the new request supersedes the re-based
          // /compact or /clear gauge. Cumulative-only progress does not.
          ...(action.usageProgress!.contextUsedTokens != null ? { contextUsedOverride: null } : {}),
        } : {}),
        lastActivityAt: Date.now(),
        attentionState,
        stallWarning: action.stallWarning ?? null,
        // Stamped once and held: a repeat heartbeat must not restart the
        // count-up, so an already-parked session keeps its original stamp.
        //
        // Fix (M8, whole-branch review 2026-08-16): the held-stamp rule used to
        // be `session.stalledSince ?? Date.now()` with no check on the state it
        // was held FROM. `stalledSince` is only ever read while attentionState
        // is 'stalled' (AttentionBanner is the sole consumer). Fourteen places
        // in this file write `attentionState: 'ok'` and only five of them also
        // clear the stamp — the other nine (both TRANSCRIPT_USER_MESSAGE
        // branches, both NATIVE_TOOL_PREPARING branches, both TRANSCRIPT_TOOL_USE
        // branches, TRANSCRIPT_TOOL_RESULT, and both PERMISSION_REQUEST
        // branches) leave it set. Any of those landing between two parks left
        // the SECOND card counting from the FIRST park, so a turn that parked,
        // resumed, and parked again would read "no response for 6m 12s" three
        // seconds in. Gating on the state the stamp belongs to fixes the whole
        // family at the ONE place the field is written, instead of adding nine
        // `stalledSince: null` lines and forgetting the tenth.
        stalledSince: action.stalled
          ? (session.attentionState === 'stalled' ? (session.stalledSince ?? Date.now()) : Date.now())
          : null,
        // Same lifetime rule as stallWarning: present on the announcing heartbeat,
        // cleared by the next plain one (which the first real chunk triggers).
        //
        // EXCEPT when this heartbeat is a stall warning or the stalled card:
        // neither carries promptProcessing of its own, and nulling it there
        // wiped the progress readout mid-prefill, so the percentage appeared to
        // reset itself (Destin, 2026-07-26). A stall means "still waiting", not
        // "prefill ended" — the reading it was showing is still the truth.
        promptProcessing: action.promptProcessing
          ?? ((action.stallWarning || action.stalled) ? session.promptProcessing : null),
      });
      return next;
    }

    // Manual stall Retry: erase the abandoned attempt's segments from the
    // current turn BEFORE its re-run streams. Without this the re-run's deltas
    // merge into the same segment by partId and the user reads the half
    // sentence twice — which is exactly why the AUTOMATIC retry has always
    // refused to run after content streamed.
    case 'NATIVE_PARTS_DROPPED': {
      const session = next.get(action.sessionId);
      if (!session || !session.currentTurnId) return state;
      const turn = session.assistantTurns.get(session.currentTurnId);
      if (!turn) return state;
      const drop = new Set(action.partIds);
      // Fix (cross-task review defect): part ids are NOT unique within a turn.
      // The AI SDK's part id falls back to the literal 'text-0' when the
      // provider omits one, and a turn can span multiple steps (each tool
      // call starts a new step), so the SAME id can legitimately appear on
      // an earlier, already-finished step's text as well as on the abandoned
      // attempt being retried. A plain `.filter()` over the whole segment
      // list — the old approach — deletes every match, including finished
      // paragraphs and tool calls the user already read/ran. That is worse
      // than the duplicate-text bug this erase exists to prevent.
      //
      // The abandoned attempt's segments are always the MOST RECENT ones in
      // the turn, so walk from the END and remove only the TRAILING run of
      // matching segments, stopping at the first one that doesn't match.
      // Everything before that boundary is earlier, finished work and must
      // survive untouched — a tool-group (or plan) segment carries no
      // partId at all, so it always counts as non-matching and stops the
      // walk, which is what keeps this safe: a tool-group segment always
      // separates one text step from the next.
      let cut = turn.segments.length;
      while (cut > 0) {
        const seg = turn.segments[cut - 1];
        const matches = (seg.type === 'text' || seg.type === 'reasoning')
          && !!seg.partId && drop.has(seg.partId);
        if (!matches) break;
        cut--;
      }
      const segments = turn.segments.slice(0, cut);
      if (segments.length === turn.segments.length) return state;
      const assistantTurns = new Map(session.assistantTurns);
      assistantTurns.set(session.currentTurnId, { ...turn, segments });
      next.set(action.sessionId, { ...session, assistantTurns });
      return next;
    }

    // --- Transcript watcher actions ---

    case 'TRANSCRIPT_USER_MESSAGE': {
      // Subagent briefing: Claude Code writes the parent's Task prompt as the
      // first user-role line of the subagent's JSONL. The SubagentWatcher
      // stamps those events with parentAgentToolUseId. Drop them here — the
      // briefing is already visible in the parent Agent card's Briefing
      // section, so appending it to the main timeline created a duplicate
      // "message sent by the user" bubble. Mirrors the guard that
      // TRANSCRIPT_ASSISTANT_TEXT / TOOL_USE / TOOL_RESULT already have.
      if (action.parentAgentToolUseId) return state;
      let session = next.get(action.sessionId);
      if (!session) return state;

      // Replay/live dedup: a renderer-crash reload replays this session's
      // transcript from disk while live events still arrive. If this uuid was
      // already applied, drop it — otherwise it appends a duplicate bubble
      // (there is no pending match on the second delivery). See seenUuids.
      if (action.uuid && session.seenUuids.has(action.uuid)) return state;
      if (!action.slashCommand) session = { ...session, transcriptTurnUuid: action.uuid };
      // An unstamped local end closes the lane; only a recorded new user turn
      // opens it, on the host's clock (never on the optimistic renderer clock).
      if (session.usageProgressAt === Infinity) {
        session = { ...session, usageProgressAt: action.timestamp };
      }
      const seenUuids = action.uuid
        ? markSeen(session, action.uuid)
        : session.seenUuids;

      // Legacy native FIFO drain-side removal remains independent of the pending
      // timeline match: a queued message has no optimistic bubble and joins the
      // timeline only here, at its true drain position. Legacy rows have no epoch
      // and still use oldest-content matching; host-owned Claude rows must not.
      let queuedMessages = session.queuedMessages;
      // WHY: epoch-bearing Claude rows are authoritative host identities. Matching a
      // fresh "hi" must not hide a different, still-paused "hi"; only QUEUE_SYNCED retires it.
      const queuedIdx = queuedMessages.findIndex((q) => !q.sendEpoch && q.content === action.text);
      if (queuedIdx !== -1) {
        queuedMessages = [
          ...queuedMessages.slice(0, queuedIdx),
          ...queuedMessages.slice(queuedIdx + 1),
        ];
      }

      // Find the OLDEST pending entry with matching content and confirm it
      // (clear the `pending` flag). This replaces the old last-10-entries
      // content-match dedup, which suppressed legitimate rapid-fire repeats.
      // Oldest-first so two identical optimistic bubbles get confirmed by two
      // transcript events in order.
      let confirmedIdx = -1;
      // The matched entry, captured where the loop already narrowed it to a
      // user entry. WHY (2026-09-16 A3): this used to be re-read from the
      // timeline below behind an `if (entry.kind !== 'user') return state`
      // type guard — unreachable, but with markSeen above appending in place a
      // `return state` after it would record the uuid without applying the
      // message. Capturing the narrowed entry removes the guard and the hazard.
      let confirmedEntry: Extract<TimelineEntry, { kind: 'user' }> | null = null;
      // A queue send's bubble is confirmed by identity first (queue-bubbles.ts): Claude Code records the queue's wording.
      confirmedIdx = boundPendingIndex(session.timeline, action.uuid);
      if (confirmedIdx >= 0) confirmedEntry = session.timeline[confirmedIdx] as Extract<TimelineEntry, { kind: 'user' }>;
      // Two passes: bubbles still waiting first, given-up ones (stale-sends.ts) only after — else a retyped "yes" confirmed the lost one.
      for (let k = 0, n = session.timeline.length; confirmedIdx < 0 && k < 2 * n; k++) {
        const i = k % n, entry = session.timeline[i];
        if (
          entry.kind === 'user' &&
          entry.pending === true && (k < n) !== !!entry.sendStale &&
          // WHY: a directly refused native draft was never accepted; older identical history cannot confirm it.
          // Ordinary send-outcome notes may still be corrected by a later real echo (especially Claude Code).
          !entry.sendRefused &&
          sameUserMessage(entry.message, action.text)
        ) {
          confirmedIdx = i;
          confirmedEntry = entry;
          break;
        }
      }

      if (confirmedIdx >= 0 && confirmedEntry) {
        const entry = confirmedEntry;
        // Confirming clears `pending`. Rebuilt object (rather than spreading
        // entry) so any stale extra field is dropped, not carried forward —
        // this arm only ever matches a `sent`-path bubble (Task 12: a queued
        // send no longer writes one at all), so in practice there's nothing
        // stale to drop today, but the rebuild-not-spread discipline stays.
        const confirmed: TimelineEntry = {
          kind: 'user',
          message: entry.message,
          pending: false,
          uuid: action.uuid,
        };
        // Placed where the transcript recorded it — after everything already confirmed,
        // above the bubbles still waiting — not left where it was drawn at send time
        // (see appendAbovePending).
        const timeline = appendAbovePending(
          [...session.timeline.slice(0, confirmedIdx), ...session.timeline.slice(confirmedIdx + 1)],
          confirmed,
        );
        next.set(action.sessionId, {
          ...session,
          timeline,
          seenUuids,
          queuedMessages,
          // A confirmed slash command leaves the turn state as the send left it (see below).
          ...(action.slashCommand ? {} : {
            isThinking: true,
            currentGroupId: null,
            currentTurnId: null,
            attentionState: 'ok' as const,
          }),
        });
        return next;
      }

      // G-1: a finished background command's notice folds into the Bash card
      // that started it — one turn may carry several (D8). The model still
      // reads this turn, so the turn boundary below is kept; only the bubble
      // is not appended. A record the live push already set is never
      // overwritten (it has the real tail); a missing or still-'running' one
      // is filled from the meta so a resumed transcript reads correctly.
      if (action.injected === 'shell-complete' && action.injectedMeta?.kind === 'shell') {
        const toolCalls = new Map(session.toolCalls);
        let folded = false;
        for (const r of action.injectedMeta.runs) {
          const card = toolCalls.get(r.toolUseId);
          if (!card) continue;
          folded = true;
          if (card.shellRun && card.shellRun.status !== 'running') continue;
          const startedAt = card.shellRun?.startedAt ?? action.timestamp - r.elapsedMs;
          toolCalls.set(r.toolUseId, {
            ...card,
            shellRun: {
              toolUseId: r.toolUseId, shellId: r.shellId,
              status: r.stopReason ? 'stopped' : 'exited', exitCode: r.exitCode, stopReason: r.stopReason,
              detached: card.shellRun?.detached, startedAt, endedAt: startedAt + r.elapsedMs,
              tail: card.shellRun?.tail ?? '', logPath: r.logPath,
            },
          });
        }
        if (folded) {
          next.set(action.sessionId, {
            ...session, toolCalls, seenUuids, queuedMessages,
            isThinking: true, currentGroupId: null, currentTurnId: null, attentionState: 'ok',
          });
          return next;
        }
      }

      // Specialists 1c: a BACKGROUND specialist's delivered report folds back
      // into the Task card that hired it (Destin's 1b directive — background
      // and foreground render alike; the foreground report is that card's
      // tool result). The parent model still reads this turn as its input, so
      // the turn boundary below (isThinking, fresh turn) is kept; only the
      // bubble is not appended. Falls through to the standalone card when the
      // launching Task card is not on this timeline (older sessions, a report
      // replayed without its card).
      // G-1: a shell-complete turn carries the OTHER meta shape and is folded
      // into its Bash card above — never into a specialist card. A
      // shell-running mark (2026-09-16) has no card to fold into either; only
      // the specialist shape (kind undefined) is looked up here.
      if (action.injected && action.injectedMeta && action.injectedMeta.kind === undefined) {
        const cardId = findSpecialistCard(session.toolCalls, {
          parentToolCallId: action.injectedMeta.parentToolCallId,
          childId: action.injectedMeta.childId,
        }, { carrierFirst: true });
        if (cardId) {
          const card = session.toolCalls.get(cardId)!;
          const toolCalls = new Map(session.toolCalls);
          toolCalls.set(cardId, {
            ...card,
            specialistReport: {
              text: action.text,
              status: action.injectedMeta.status,
              steps: action.injectedMeta.steps,
              timestamp: action.timestamp,
            },
          });
          next.set(action.sessionId, {
            ...session,
            toolCalls,
            seenUuids,
            queuedMessages,
            isThinking: true,
            currentGroupId: null,
            currentTurnId: null,
            attentionState: 'ok',
          });
          return next;
        }
      }

      // Drop the redundant `/compact` echo (see isCompactCommandEcho) while
      // keeping every other effect of the event — turn state, seenUuids, queue
      // drain — since those are what tell the rest of the UI a turn is running.
      // This sits BELOW the confirm arm on purpose: a bubble that already
      // exists optimistically must still be confirmed, or it stays `pending`
      // forever and useSubmitConfirmation fires a stray recovery keystroke.
      // The /clear echo too, when read from its command tags: the clear draws its own marker.
      const suppressBubble = isCompactCommandEcho(action.text)
        || (action.slashCommand === true && /^\/clear(\s|$)/.test(action.text.trim()));

      // No pending match — a queued message being drained (Task 12's true-
      // position confirm: this is the ONLY place its timeline entry gets
      // created, at the end), a remote/replay client, or the user typed
      // directly into the terminal. Append as a new confirmed entry.
      const message = recordedUserMessage(nextMessageId(), action);

      next.set(action.sessionId, {
        ...session,
        // `injected` rides only this append path on purpose: a host-injected
        // turn never has an optimistic pending bubble to confirm (nobody typed
        // it), so it can only ever land here.
        timeline: suppressBubble ? session.timeline : appendAbovePending(session.timeline, {
          kind: 'user', message, pending: false, uuid: action.uuid,
          ...(action.injected ? { injected: action.injected } : {}),
          ...(action.injectedMeta ? { injectedMeta: action.injectedMeta } : {}),
        }),
        seenUuids,
        queuedMessages,
        // A slash command starts no turn: many commands get no reply, and a device that did not
        // send it would stay "thinking" with nothing to end it (2026-09-11 order investigation).
        ...(action.slashCommand ? {} : {
          isThinking: true,
          currentGroupId: null,
          currentTurnId: null,
          // Fresh activity from the transcript → chat view is back in sync,
          // so any stale attention banner should disappear.
          attentionState: 'ok' as const,
        }),
      });
      return next;
    }

    case 'TRANSCRIPT_ASSISTANT_TEXT': {
      // Subagent event: route into the parent Agent tool's nested timeline.
      if (action.parentAgentToolUseId) return applySubagentEvent(state, action);
      const session = next.get(action.sessionId);
      if (!session) return state;

      // Replay/live dedup (see seenUuids): drop a text line already applied.
      // CC uuids are stable per line; native deltas each get a unique uuid, so
      // this only fires on a genuine replay/live overlap — never on distinct
      // streaming deltas (which merge by partId below).
      if (action.uuid && session.seenUuids.has(action.uuid)) return state;
      const seenUuids = action.uuid
        ? markSeen(session, action.uuid)
        : session.seenUuids;

      // Fix (2026-09-02, bubble grouping): some models stream NEWLINE-ONLY text
      // chunks between and after the tool calls they compose (DeepSeek V4 Flash
      // over OpenRouter, seen live). Each one used to open a new text segment —
      // and every text segment opens a bubble — so three tools in one step
      // rendered as three bubbles, a bare empty bubble followed the last tool,
      // and a stop pressed during the next step's "\n" put "Interrupted." in a
      // bubble of its own. Whitespace that cannot join an open paragraph carries
      // nothing, so it is dropped HERE, at the segment list every renderer
      // (chat, buddy feed, remote) reads — not hidden downstream. Whitespace
      // inside an open paragraph still merges: paragraph breaks must survive.
      // Claude Code's watcher trims whole blocks, so this only fires on the
      // native runtime and on replayed native history. Counted as activity
      // (not output): nothing filled a bubble, so the thinking indicator stays.
      // Pinned by tests/bubble-grouping-scenarios.test.tsx.
      if (isBlankDelta(action.text) && !mergesIntoOpenSegment(session, 'text', action.partId)) {
        next.set(action.sessionId, { ...session, seenUuids, lastActivityAt: Date.now() });
        return next;
      }

      const { assistantTurns, timeline, currentTurnId } = getOrCreateTurn(session, action.timestamp);
      const turn = assistantTurns.get(currentTurnId)!;
      // Native runtime: same-partId deltas merge into the last text segment
      // (identical semantics to the reasoning path). No partId → CC's
      // whole-block append, unchanged.
      let segments = turn.segments;
      const lastIdx = segments.length - 1;
      const last = lastIdx >= 0 ? segments[lastIdx] : null;
      if (action.partId && last && last.type === 'text' && last.partId === action.partId) {
        segments = [...segments.slice(0, lastIdx), { ...last, content: last.content + action.text,
          lastSourceUuid: action.uuid, lastSourceTimestamp: action.timestamp }];
      } else {
        segments = [...segments, { type: 'text', content: action.text, messageId: nextMessageId(), partId: action.partId,
          sourceUuid: action.uuid, sourceTimestamp: action.timestamp, lastSourceUuid: action.uuid, lastSourceTimestamp: action.timestamp, ...(action.apiError ? { apiError: action.apiError } : {}) }];
      }
      // Task 2.4: Capture model on first text of the turn so the model pill is
      // visible while the turn is in-flight. `?? turn.model` preserves the
      // existing value when a later text chunk arrives without a model, so we
      // never clobber a previously-captured model with null.
      assistantTurns.set(currentTurnId, {
        ...turn,
        segments,
        model: action.model ?? turn.model,
      });

      next.set(action.sessionId, {
        ...session, assistantTurns, timeline, currentTurnId, seenUuids,
        currentGroupId: null, // next tool_use creates a new group
        lastActivityAt: Date.now(),
        // A reply from a LATER turn carries the model that really answered, so it replaces the host's announcement (R5-4a); the turn that
        // was already running when the announcement came keeps the old model's name on its text and must not undo it.
        ...(session.modelAnnounced && action.model && !isPlaceholderModelId(action.model) && currentTurnId !== session.modelAnnounced.turnId
          ? { modelAnnounced: null } : {}),
        // Visible OUTPUT arrived (not merely activity). The thinking indicator
        // suppresses itself while this is fresh — a filling bubble is already proof
        // the model is alive, so a spinner beside it is noise.
        lastOutputAt: Date.now(),
        attentionState: 'ok',
        // Real answer text resumed → dismiss any pending stall countdown.
        stallWarning: null,
        stalledSince: null,
        // Output means PREFILL IS OVER. Leaving the readout set let it resurface
        // during any generation pause longer than the indicator's 2s streaming
        // window, showing "Reading your prompt — N%" mid-generation — the exact
        // thing that copy is not supposed to do (2026-07-28 audit).
        promptProcessing: null,
      });
      return next;
    }

    // Streaming reasoning chunk with text payload. Reasoning arrives as
    // per-token deltas merged into one segment by partId — UNLIKE the
    // TRANSCRIPT_ASSISTANT_TEXT path, which appends each event as a whole
    // block in its own new segment.
    case 'TRANSCRIPT_ASSISTANT_REASONING': {
      // Specialists 1c: a child's reasoning goes into its Task card, not here.
      if (action.parentAgentToolUseId) return applySubagentEvent(state, action);
      const session = next.get(action.sessionId);
      if (!session) return state;
      // WHY: reasoning overlaps pages/live feeds just like text. Its source
      // identity must remain available when a page discovers a later boundary.
      if (action.uuid && session.seenUuids.has(action.uuid)) return state;
      const seenUuids = action.uuid ? markSeen(session, action.uuid) : session.seenUuids;

      // Same whitespace rule as TRANSCRIPT_ASSISTANT_TEXT above: a blank
      // reasoning chunk that cannot join open reasoning would render as a
      // "Show reasoning" toggle over nothing.
      if (isBlankDelta(action.text) && !mergesIntoOpenSegment(session, 'reasoning', action.partId)) {
        next.set(action.sessionId, { ...session, seenUuids, lastActivityAt: Date.now() });
        return next;
      }

      const { assistantTurns, timeline, currentTurnId } = getOrCreateTurn(session);
      const turn = assistantTurns.get(currentTurnId)!;
      let segments = turn.segments;
      const lastIdx = segments.length - 1;
      const last = lastIdx >= 0 ? segments[lastIdx] : null;
      if (
        action.partId
        && last
        && last.type === 'reasoning'
        && last.partId === action.partId
      ) {
        const merged = { ...last, content: last.content + action.text,
          lastSourceUuid: action.uuid, lastSourceTimestamp: action.timestamp };
        segments = [...segments.slice(0, lastIdx), merged];
      } else {
        segments = [
          ...segments,
          { type: 'reasoning', content: action.text, messageId: nextMessageId(), partId: action.partId,
            sourceUuid: action.uuid, sourceTimestamp: action.timestamp, lastSourceUuid: action.uuid, lastSourceTimestamp: action.timestamp },
        ];
      }
      assistantTurns.set(currentTurnId, { ...turn, segments });

      next.set(action.sessionId, {
        ...session, assistantTurns, timeline, currentTurnId, seenUuids,
        currentGroupId: null,
        lastActivityAt: Date.now(),
        // Visible OUTPUT arrived (not merely activity). The thinking indicator
        // suppresses itself while this is fresh — a filling bubble is already proof
        // the model is alive, so a spinner beside it is noise.
        lastOutputAt: Date.now(),
        attentionState: 'ok',
        // Real reasoning resumed → dismiss any pending stall countdown.
        stallWarning: null,
        stalledSince: null,
        // Same as the text path: reasoning IS output, so prefill has ended.
        promptProcessing: null,
      });
      return next;
    }

    case 'NATIVE_TOOL_PREPARING': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      const existing = session.toolCalls.get(action.toolCallId);
      // WHY decided before any copy (perf, 2026-09-23): this streams per argument
      // chunk, and its no-op exits (card no longer preparing / unknown clear) used
      // to copy whole Maps only to discard them. Same tests removePreparingTool and
      // the progress branch below apply, made earlier.
      if (existing && !existing.preparing) return state;
      if (action.cleared && !existing) return state;
      const toolCalls = new Map(session.toolCalls);

      if (action.cleared) {
        // Withdraw a card the stall retry abandoned. No-op unless the entry is
        // still preparing — a real tool card must never be removed here.
        const toolGroups = new Map(session.toolGroups);
        const assistantTurns = new Map(session.assistantTurns);
        if (!removePreparingTool(toolCalls, toolGroups, assistantTurns, action.toolCallId)) {
          return state;
        }
        const activeTurnToolIds = new Set(session.activeTurnToolIds);
        activeTurnToolIds.delete(action.toolCallId);
        next.set(action.sessionId, {
          ...session, toolCalls, toolGroups, assistantTurns, activeTurnToolIds,
          lastActivityAt: Date.now(),
        });
        return next;
      }

      if (existing) {
        // Progress update only. Never touch status, group, or position — the
        // card's identity and slot must survive until the real tool-use lands.
        if (!existing.preparing) return state;
        toolCalls.set(action.toolCallId, { ...existing, preparingChars: action.chars });
        next.set(action.sessionId, { ...session, toolCalls, lastActivityAt: Date.now(), attentionState: 'ok' });
        return next;
      }

      // input:{} because ToolCallState.input is non-optional; the real input
      // arrives with TRANSCRIPT_TOOL_USE, which overwrites this entry wholesale.
      toolCalls.set(action.toolCallId, {
        toolUseId: action.toolCallId,
        toolName: action.toolName,
        input: {},
        status: 'running',
        preparing: true,
        preparingChars: action.chars,
      });
      const { assistantTurns, timeline, toolGroups, currentGroupId, currentTurnId } =
        placeToolInCurrentGroup(session, action.toolCallId);
      const activeTurnToolIds = new Set(session.activeTurnToolIds);
      activeTurnToolIds.add(action.toolCallId);
      next.set(action.sessionId, {
        ...session, toolCalls, toolGroups, assistantTurns, timeline,
        currentGroupId, currentTurnId, activeTurnToolIds,
        lastActivityAt: Date.now(),
        attentionState: 'ok',
      });
      return next;
    }

    case 'TRANSCRIPT_TOOL_USE': {
      // Subagent event: route into the parent Agent tool's nested timeline.
      if (action.parentAgentToolUseId) return applySubagentEvent(state, action);
      const session = next.get(action.sessionId);
      if (!session) return state;

      const toolCalls = new Map(session.toolCalls);

      // Check for a synthetic permission entry (perm-*) that matches this tool.
      // When the hook arrives before the transcript, a synthetic entry is created
      // with awaiting-approval status. Replace it with the real tool, preserving
      // the permission state and group placement.
      // Fix: a placeholder ANSWERED before the transcript caught up must still
      // be reclaimed. PERMISSION_RESPONDED returns it to 'running', which used
      // to make this merge condition false forever — the placeholder was never
      // replaced, so no TRANSCRIPT_TOOL_RESULT (keyed on the real toolUseId)
      // could ever close it, and it sat 'running' for the rest of the session
      // catching every later PERMISSION_REQUEST of the same name via that
      // matcher's tier-2 fallback and rendering ITS old input.
      // Prefer an identical-input placeholder so two same-name asks in flight
      // can't reclaim each other's card.
      // An ANSWERED placeholder is only reclaimed on an exact input match. Its
      // requestId is already spent, so name alone cannot tell "the tool_use I
      // am still waiting for" from "a later same-name call" — and reclaiming
      // the wrong one would delete the earlier card and drop the later tool
      // into its timeline slot. A still-awaiting placeholder keeps the original
      // name-only fallback: its requestId is live, so it IS the pending ask.
      let syntheticFirst: string | null = null;
      let syntheticExact: string | null = null;
      const incomingInput = action.toolInput ? stableStringify(action.toolInput) : null;
      for (const [synId, synTool] of toolCalls) {
        if (!synId.startsWith('perm-')) continue;
        if (synTool.toolName !== action.toolName) continue;
        const answered = synTool.status === 'running';
        if (synTool.status !== 'awaiting-approval' && !answered) continue;
        const exact = incomingInput !== null && synTool.input
          && stableStringify(synTool.input) === incomingInput;
        if (exact) { syntheticExact = synId; break; }
        if (!answered && syntheticFirst === null) syntheticFirst = synId;
      }
      const reclaimId = syntheticExact ?? syntheticFirst;

      let mergedSynthetic = false;
      for (const [synId, synTool] of toolCalls) {
        if (synId === reclaimId) {
          // Replace synthetic with real tool, preserving permission state
          toolCalls.delete(synId);
          toolCalls.set(action.toolUseId, {
            toolUseId: action.toolUseId,
            toolName: action.toolName,
            input: action.toolInput,
            status: synTool.status,
            requestId: synTool.requestId,
            // Batch 2: a resolution recorded on the synthetic card survives the real
            // tool-use replacing it — the note, and the id a later expiry needs.
            answeredElsewhere: synTool.answeredElsewhere,
            resolvedRequestId: synTool.resolvedRequestId,
            answerPending: synTool.answerPending, // R6-2: an answer still unconfirmed survives the real tool-use replacing the synthetic card
            answerUnconfirmed: synTool.answerUnconfirmed,
            permissionSuggestions: synTool.permissionSuggestions,
            denyListed: synTool.denyListed,
            // Carried for the same reason as denyListed: ToolCard gates the
            // "Always allow" button on it, so losing it here would re-offer a
            // grant the engine can never honor.
            external: synTool.external,
            floorStop: synTool.floorStop,
            // Carried so the full-auto safety-stop footer survives the
            // synthetic→real tool-id handover (spec 2026-08-12, M5 2b).
            permissionMode: synTool.permissionMode,
            chainsHonoured: synTool.chainsHonoured,
            // A kept card (hook closed, Claude Code's menu possibly still up)
            // must stay kept across the handover — without it the card has no
            // requestId AND no flag: unanswerable and unresolvable.
            expired: synTool.expired,
          });
          // Update the tool group to reference the real ID
          const toolGroups = new Map(session.toolGroups);
          for (const [gid, group] of toolGroups) {
            if (group.toolIds.includes(synId)) {
              toolGroups.set(gid, {
                ...group,
                toolIds: group.toolIds.map((id) => id === synId ? action.toolUseId : id),
              });
              break;
            }
          }
          const activeTurnToolIds = new Set(session.activeTurnToolIds);
          activeTurnToolIds.delete(synId);
          activeTurnToolIds.add(action.toolUseId);

          // For ExitPlanMode, surface the plan markdown as its own bubble.
          // The tool-group already exists (hook arrived first), so splice the
          // plan segment in before it rather than appending.
          let mergedTurns = session.assistantTurns;
          if (action.toolName === 'ExitPlanMode' && session.currentTurnId) {
            let targetGroupId: string | undefined;
            for (const [gid, group] of toolGroups) {
              if (group.toolIds.includes(action.toolUseId)) { targetGroupId = gid; break; }
            }
            mergedTurns = injectPlanSegment(
              session.assistantTurns,
              session.currentTurnId,
              action.toolUseId,
              action.toolInput,
              targetGroupId,
            );
          }

          next.set(action.sessionId, {
            ...session, toolCalls, toolGroups,
            assistantTurns: mergedTurns,
            activeTurnToolIds,
            lastActivityAt: Date.now(),
            attentionState: 'ok',
          });
          mergedSynthetic = true;
          break;
        }
      }
      if (mergedSynthetic) return next;

      // Fix (2026-08-16, Specialists 1b Test 1 hang — a master bug from the
      // preparing-card merge, not specialist-specific): a preparing card is
      // placed under the REAL tool id with status 'running', and the ask for
      // that very call can bind to it BEFORE this event lands — main emits
      // tool-use then the ask, but the renderer batches transcript events into
      // an animation frame while hook events dispatch immediately, so the
      // reducer sees NATIVE_TOOL_PREPARING → PERMISSION_REQUEST →
      // TRANSCRIPT_TOOL_USE. Overwriting wholesale here reset the card to
      // 'running' and dropped its requestId: no Allow/Deny buttons ever
      // rendered, and the turn hung on an ask nobody could answer. Carry the
      // ask over exactly as the synthetic-reclaim branch above does; every
      // other superseded card (no ask yet) still becomes a plain running tool.
      const superseded = toolCalls.get(action.toolUseId);
      // A KEPT card (awaiting-approval + expired, requestId already cleared —
      // PERMISSION_EXPIRED 'hook-closed') is carried too: the watcher re-emits
      // tool-use for a line Claude Code rewrites, and resetting it to 'running'
      // would reopen the send gates while Claude Code's menu may still be live.
      const carriedAsk = superseded?.status === 'awaiting-approval' && (superseded.requestId || superseded.expired)
        ? {
            status: 'awaiting-approval' as const,
            requestId: superseded.requestId,
            expired: superseded.expired,
            permissionSuggestions: superseded.permissionSuggestions,
            denyListed: superseded.denyListed,
            external: superseded.external,
            floorStop: superseded.floorStop,
            permissionMode: superseded.permissionMode,
            chainsHonoured: superseded.chainsHonoured,
          }
        : { status: 'running' as const, answeredElsewhere: superseded?.answeredElsewhere, resolvedRequestId: superseded?.resolvedRequestId, answerPending: superseded?.answerPending, answerUnconfirmed: superseded?.answerUnconfirmed };
      toolCalls.set(action.toolUseId, {
        toolUseId: action.toolUseId,
        toolName: action.toolName,
        input: action.toolInput,
        ...carriedAsk,
      });

      // Placement is idempotent by toolUseId (see placeToolInCurrentGroup), so
      // a re-emit — or a preparing card the native runtime already placed under
      // this same id — is superseded IN PLACE rather than duplicated.
      const placed = placeToolInCurrentGroup(session, action.toolUseId);
      let { assistantTurns } = placed;
      const { timeline, toolGroups, currentGroupId, currentTurnId } = placed;

      // ExitPlanMode: inject plan markdown as its own bubble BEFORE the
      // tool-group, so the full plan is visible in chat view (not just the
      // approval buttons). injectPlanSegment is idempotent by toolUseId, and
      // splices before the group it is given, so placing first is safe.
      if (action.toolName === 'ExitPlanMode') {
        assistantTurns = injectPlanSegment(
          assistantTurns,
          currentTurnId,
          action.toolUseId,
          action.toolInput,
          currentGroupId ?? undefined,
        );
      }

      const activeTurnToolIds = new Set(session.activeTurnToolIds);
      activeTurnToolIds.add(action.toolUseId);
      next.set(action.sessionId, {
        ...session, toolCalls, toolGroups, assistantTurns, timeline,
        currentGroupId, currentTurnId,
        activeTurnToolIds,
        lastActivityAt: Date.now(),
        attentionState: 'ok',
      });
      return next;
    }

    case 'TRANSCRIPT_TOOL_RESULT': {
      // Subagent event: route into the parent Agent tool's nested timeline.
      if (action.parentAgentToolUseId) return applySubagentEvent(state, action);
      const session = next.get(action.sessionId);
      if (!session) return state;

      const existing = session.toolCalls.get(action.toolUseId);
      let backgroundCommands = session.backgroundCommands;
      let ccBackgroundOutcomes = session.ccBackgroundOutcomes;
      // WHY copied only when a card exists (perf, 2026-09-23): an orphan result
      // changes nothing, so the session keeps its own toolCalls Map.
      let toolCalls = session.toolCalls;
      if (existing) {
        toolCalls = new Map(toolCalls);
        // Carry structuredPatch onto the tool state so DiffView can render
        // with absolute file line numbers (Claude Code ships it pre-computed).
        const patch = action.structuredPatch;
        // A result settles the card, so `expired` goes: this is the normal way a
        // KEPT card ends (the user answered Claude Code's menu in the terminal,
        // the tool ran, its result landed here). A card is either kept
        // (awaiting-approval + expired) or settled — never both.
        // `passwordAsk` goes too, for the same reason (coordinator, 2026-09-26):
        // the command can't finish before sudo gets the password, so this is
        // not a real race in practice — but a settled card must never still
        // carry an ask ToolCard would try to render on top of a finished tool.
        const { expired: _settled, passwordAsk: _resolved, ...base } = existing;
        if (action.isError) {
          toolCalls.set(action.toolUseId, {
            ...base, status: 'failed', error: action.result,
            ...(patch ? { structuredPatch: patch } : {}),
          });
        } else {
          // A background launch's result is only a receipt: the call finished,
          // the WORK did not. The card stays 'complete' (endTurn must never
          // fail it) and ccBackground carries the work's real state.
          const bg = action.backgroundTaskId
            ? ccBackgroundOnLaunch(session, action.toolUseId, action.backgroundTaskId, existing.ccBackground)
            : undefined;
          toolCalls.set(action.toolUseId, {
            ...base, status: 'complete', response: action.result,
            ...(patch ? { structuredPatch: patch } : {}),
            ...(bg ? { ccBackground: bg } : {}),
            // The receipt names the helper; the card knows it before the
            // helper's first line binds (and even if it never does). An Antigravity call that
            // cannot name its helper yet carries its own id, which is nobody's name.
            ...(bg && existing.toolName === 'Agent' && !existing.agentId && action.backgroundTaskId !== action.toolUseId ? { agentId: action.backgroundTaskId } : {}),
          });
          if (action.resumedTaskId) toolCalls = reopenResumedHelper(session, toolCalls, action.toolUseId, action.resumedTaskId);
          // The background-command list (Bash / Monitor only — helpers have the Subagents chip).
          if (bg && (existing.toolName === 'Bash' || existing.toolName === 'Monitor')) {
            const cmd = ccCommandFromLaunch({
              toolUseId: action.toolUseId, toolName: existing.toolName, input: existing.input ?? {},
              taskId: action.backgroundTaskId!, persistent: action.backgroundPersistent, startedAt: action.timestamp,
            });
            backgroundCommands = putCommand(backgroundCommands, commandWithKnownEnd(cmd, bg)); // an end already read wins
          }
        }
      }
      // A resumed helper is remembered in session state too, so a launch card that is
      // NOT loaded yet (older page) reads working when its page arrives (audit A2).
      if (existing && action.resumedTaskId && !action.isError) {
        ccBackgroundOutcomes = markHelperReopened(ccBackgroundOutcomes, action.toolUseId, action.resumedTaskId);
      }

      // Count edited lines ONCE. A tool-result can be delivered twice (a
      // renderer reload replays the transcript while the live stream is still
      // arriving — see seenUuids' comment), and Map.set absorbs the duplicate
      // silently, so the guard is "this call had no patch yet", not a uuid.
      //
      // Fix (Finding 1, 2026-08-26): also require `existing` itself, not just
      // `!existing?.structuredPatch`. If the tool-use for this id was never
      // observed (a dropped/malformed transcript line, which this codebase
      // treats as real — see the watcher re-emit comments above), `existing`
      // is undefined and the old guard was vacuously true on EVERY delivery,
      // so a duplicate of an orphan result counted its lines twice. A rare
      // missed orphan now contributes an incomplete number; a duplicate would
      // have invented one — and this whole feature exists to stop the status
      // bar showing numbers that aren't true.
      const totals = existing && action.structuredPatch && !existing.structuredPatch
        ? addPatchLines(session.totals, action.structuredPatch)
        : session.totals;

      let settledSession: SessionChatState = {
        ...session, toolCalls, totals, backgroundCommands, ccBackgroundOutcomes, lastActivityAt: Date.now(),
        attentionState: 'ok',
      };
      // C1: a successful TaskStop is the only signal a stopped command / helper / workflow is over.
      if (action.stoppedTaskId && !action.isError) {
        settledSession = applyTaskStop(settledSession, action.stoppedTaskId, undefined, action.timestamp);
      }
      next.set(action.sessionId, settledSession);
      return next;
    }

    case 'TRANSCRIPT_BACKGROUND_TASK': {
      const session = next.get(action.sessionId);
      const settled = session && applyBackgroundTaskEnd(session, action);
      if (!settled) return state;
      next.set(action.sessionId, settled);
      return next;
    }

    case 'TRANSCRIPT_SKILL_INVOKED': {
      const session = state.get(action.sessionId);
      if (!session) return state;
      // Dedup on uuid like every other transcript-fed entry: this event replays
      // on resume, and a second card would imply the skill ran twice.
      if (session.seenUuids?.has(action.uuid)) return state;
      const next = new Map(state);
      next.set(action.sessionId, {
        ...session,
        seenUuids: markSeen(session, action.uuid),
        transcriptTurnUuid: action.uuid,
        // Like a recorded user message, a skill starts a new turn on the host clock.
        usageProgressAt: session.usageProgressAt === Infinity ? action.timestamp : session.usageProgressAt,
        // A skill invocation IS a turn start, so it must set the same state
        // TRANSCRIPT_USER_MESSAGE does — otherwise nothing tells the UI a turn
        // began and the thinking indicator, prompt-processing progress and stall
        // watchdog all stay dormant while the model works (Destin, 2026-07-28:
        // "needs to act as a user message and begin the thinking indicator").
        isThinking: true,
        currentGroupId: null,
        currentTurnId: null,
        attentionState: 'ok',
        // Cleared here, unlike TRANSCRIPT_USER_MESSAGE, because a typed message
        // gets these cleared a beat earlier by USER_PROMPT's optimistic dispatch.
        // A skill has no optimistic path, so without this a stale error banner or
        // stall warning would sit on top of a healthy new turn.
        errorMessage: null,
        errorCode: null,
        errorKind: null,
        stallWarning: null,
        // A skill invocation is a new turn start — same reasoning as above.
        stalledSince: null,
        // Belt-and-braces: a previous turn's prefill progress must not be
        // mistaken for this turn's (the next assistant-thinking event replaces it).
        promptProcessing: null,
        timeline: appendAbovePending(session.timeline, {
          kind: 'skill-invocation' as const,
          id: `skill-${action.uuid}`,
          skillId: action.skillId,
          displayName: action.displayName,
          ...(action.args ? { args: action.args } : {}),
          ...(action.skillPath ? { skillPath: action.skillPath } : {}),
          timestamp: action.timestamp,
        }),
      });
      return next;
    }

    case 'TRANSCRIPT_TURN_COMPLETE': {
      // A sub-agent's end_turn must NOT reach into parent state. Without
      // this guard the parent turn's `model` gets overwritten with the
      // sub-agent's model (the status-bar pill silently flips, and the
      // drift-reconciliation effect in App.tsx persists it via
      // setPreference), and endTurn() prematurely tears down the parent's
      // in-flight turn — flagging the still-running Task tool as failed
      // and tripping the attention banner. Mirrors the same guard on
      // TRANSCRIPT_ASSISTANT_TEXT / TOOL_USE / TOOL_RESULT above. We don't
      // delegate to applySubagentEvent here because a sub-agent's end_turn
      // produces no visible nested segment — the parent's own tool-result
      // for the Task tool is what completes the agent in the UI.
      if (action.parentAgentToolUseId) return state;
      const session = next.get(action.sessionId);
      if (!session) return state;

      // Attach completion metadata to the completing turn before clearing
      // turn-scoped state via endTurn(). currentTurnId is the in-flight turn;
      // if it's already null (turn-complete arrived before any assistant
      // content), an ABNORMAL stopReason mints a segment-less turn to carry
      // it — see below. Resolve WHICH turn gets stamped first, then stamp
      // once, so the mint path can never drift from the normal path's field
      // policy (it did, briefly: `model: action.model` vs `?? turn.model`).
      // Shared predicate (chat-types.ts): the mint below and the render gates
      // must agree on what "abnormal" means, or a minted turn gets dropped —
      // or a droppable one minted.
      const abnormalStop = abnormalStopReason(action.stopReason);
      let assistantTurns = new Map(session.assistantTurns);
      let timeline = session.timeline;
      let seenUuids = session.seenUuids;
      let targetTurnId = session.currentTurnId;
      let mintedTimestamp: number | null = null;
      if (!targetTurnId && abnormalStop && !session.seenUuids.has(action.uuid)) {
        // Empty-step recovery (spec 2026-08-21, decision 4): assistant turns
        // are minted by CONTENT actions, so a turn whose every step was
        // contentless has no entry to carry its honest stopReason — the
        // worst-case shape of the empty_response bug would still render as
        // unexplained silence. Create the (segment-less) turn here so the
        // footer has something to attach to. Normal completions keep the
        // long-standing skip: an end_turn with no content carries no signal
        // worth a timeline row.
        // The seenUuids guard keeps this branch IDEMPOTENT: the watcher's
        // re-emit contract and re-dock replay both re-deliver turn-complete
        // (readNewLines: "the reducer absorbs them"), and content actions are
        // uuid-deduped on replay so currentTurnId stays null — without the
        // guard every replay would append a fresh ghost turn + timeline row.
        const created = getOrCreateTurn(session);
        assistantTurns = created.assistantTurns;
        timeline = created.timeline;
        targetTurnId = created.currentTurnId;
        // Replay delivers the original event: stamp the turn with the event's
        // own time, not Date.now() (which would show the re-dock time).
        mintedTimestamp = action.timestamp;
      }
      // Recorded for the stamp path, the mint path AND the totals below.
      //
      // Originally this was `if (abnormalStop)`: a live abnormal completion
      // stamped onto a content turn must not re-mint as a ghost when the same
      // event replays into existing state (content actions get deduped, so the
      // replayed turn-complete arrives with currentTurnId null).
      //
      // It is now unconditional, because the totals accumulation below needs
      // the same protection and normal end_turn is the common case. The
      // watcher's re-emit contract and re-dock replay both RE-DELIVER
      // turn-complete (readNewLines: "the reducer absorbs them"), and
      // addTurnUsage is not idempotent — a re-dock would have added the turn's
      // tokens a second time. That was latent until now only because nothing
      // read a Claude Code session's totals; the In:/Out:/Cached: chips do.
      // Widening the set cannot disturb the mint branch, which additionally
      // requires abnormalStop.
      // WHY: a Claude Code line holding the reply text AND the end-of-turn stop
      // reason emits assistant-text and turn-complete with the SAME uuid. The
      // text event already marks that uuid seen, so checking the bare uuid made
      // this event look like a replay and dropped the turn's tokens. Counting
      // gets its own key so only a real second delivery of turn-complete skips.
      const usageKey = `usage:${action.uuid}`;
      const alreadyCounted = session.seenUuids.has(usageKey);
      if (!alreadyCounted) {
        markSeen(session, action.uuid);
        seenUuids = markSeen(session, usageKey);
      }
      if (targetTurnId) {
        const turn = assistantTurns.get(targetTurnId);
        if (turn) {
          assistantTurns.set(targetTurnId, {
            ...turn,
            stopReason: action.stopReason,
            // Preserve any model already captured on the turn (e.g. from
            // assistant-text in Task 2.4) — only override when the action
            // carries one. The two should agree when both are present.
            model: action.model ?? turn.model,
            anthropicRequestId: action.anthropicRequestId,
            sourceCompletionUuid: action.uuid,
            usage: action.usage,
            ...(mintedTimestamp !== null ? { timestamp: mintedTimestamp } : {}),
          });
        }
      }

      // Session totals (spec §2). A SUBAGENT's turn-complete is skipped on
      // purpose: a specialist's spend arrives once, as a subagent-usage event
      // carrying the whole run (native-session-host.ts), and counting both
      // would double it. Everything else — including a Claude Code turn,
      // which carries no costUsd and so contributes tokens only — accumulates.
      //
      // Fix (Finding 3, 2026-08-26): this used to be a ternary keyed on
      // `action.parentAgentToolUseId`, but that branch can never be true here —
      // the identical `if (action.parentAgentToolUseId) return state;` guard at
      // the top of this case already exits before this line is ever reached. A
      // specialist's own turn-complete never reaches here. This matters because
      // a later change will deliver a specialist's whole run as its own event;
      // counting both that event AND a (currently impossible) subagent
      // turn-complete here would double a user's tokens and cost.
      // `alreadyCounted` (above) is what makes this safe to run on a replayed
      // event: the tokens are added exactly once per turn uuid, no matter how
      // many times the watcher re-delivers it.
      const totals = alreadyCounted ? session.totals : addTurnUsage(session.totals, action.usage ?? {});

      // A completed turn carries a MEASURED prompt-token count, which always
      // beats the re-based figure a /compact or /clear left behind — so drop the
      // override here rather than letting it outlive the measurement that
      // supersedes it. Written unconditionally: this is one assignment of null on
      // an object literal that is being rebuilt anyway.
      next.set(action.sessionId, { ...session, timeline, seenUuids, totals, contextUsedOverride: null, ...endTurn(session, undefined, assistantTurns, action.timestamp) });
      return next;
    }

    // One finished specialist's TOTAL spend, folded into the PARENT's totals
    // (spec §2). This is the other half of the WHY block just above: the
    // child's own turn-complete is never counted, so this event is where a
    // delegated run's tokens and dollars enter the numbers — exactly once.
    //
    // Deliberately does NOT delegate to applySubagentEvent even though it
    // carries parentAgentToolUseId. That helper builds the nested CARD's
    // segments; this event has nothing to draw. It is bookkeeping, not
    // conversation: no timeline entry, no turn state touched, so a background
    // specialist that finishes between the parent's turns cannot end a turn
    // that isn't running.
    case 'TRANSCRIPT_SUBAGENT_USAGE': {
      const session = state.get(action.sessionId);
      // ORPHAN guard: a report for a session this window doesn't hold changes
      // nothing, and must never MINT one — a ghost conversation whose only
      // content is a dollar figure would be worse than a missing number.
      // Returning `state` itself (not the `next` copy) keeps the
      // useSyncExternalStore snapshot referentially stable on a no-op.
      if (!session) {
        // Task 23 item 3. Dropping this silently loses a real dollar figure:
        // the specialist's tokens and cost are then counted NOWHERE, and the
        // parent's total is quietly short with nothing to trace it back to.
        // It should be impossible (SESSION_INIT runs before any transcript
        // event reaches the reducer), so if it ever happens this line is the
        // only trace anyone will have.
        //
        // WHY here and NOT on the dedup branch below: a second delivery of the
        // same report is EXPECTED — a resume replays the parent's record while
        // the live stream may still be delivering. Warning there would print
        // during ordinary healthy use, which is how a warning stops being read.
        console.warn(`[chat] subagent-usage arrived for session ${action.sessionId}, which this window does not hold — that specialist's tokens and cost are counted nowhere`);
        return state;
      }
      // Task 25 item 3 — deliberately silent, unlike the missing-session branch
      // above. emitSubagentUsage types `usage` as required, so a missing one is
      // not a lost dollar figure: it is a malformed or legacy persisted event
      // that never carried tokens or cost to begin with. Nothing to count means
      // nothing to warn about — this is not a fourth silent hole.
      if (!action.usage) return state;
      // DEDUP on uuid: resume replays the parent's whole record while the live
      // stream may still be delivering, and counting one specialist twice
      // would double the session's reported cost.
      if (session.seenUuids.has(action.uuid)) return state;
      next.set(action.sessionId, {
        ...session,
        totals: addSubagentUsage(session.totals, action.usage),
        seenUuids: markSeen(session, action.uuid),
      });
      return next;
    }

    case 'DIRECT_STOP_CONFIRMED':
    case 'TRANSCRIPT_INTERRUPT': {
      const session = next.get(action.sessionId);
      if (!session || session.seenUuids.has(action.uuid)) return state;
      // WHY: receipts and frame-batched/fill events can arrive after a newer user turn.
      if (action.type === 'DIRECT_STOP_CONFIRMED' && (!session.isThinking || session.transcriptTurnUuid !== action.userUuid)) return state;

      // User interrupted (ESC or equivalent): mirror TRANSCRIPT_TURN_COMPLETE
      // but hardcode stopReason='interrupted' so the AssistantTurnBubble
      // footer renders "Interrupted" under the affected turn. Then endTurn()
      // clears turn-scoped state and flips in-flight tools in this turn to
      // failed with error 'Turn interrupted' (vs. 'Turn ended' for normal
      // completion) so the tool card distinguishes user-cancelled.
      const assistantTurns = interruptedAssistantTurns(session);

      // The tokens this turn had already spent. Bookkeeping ONLY — deliberately
      // not stamped onto the turn's own `usage`, because an abandoned turn has no
      // contextUsedTokens and the context gauge would fall back to summing every
      // step's prompt, which re-counts the history once per step (the exact
      // number StatusBar's WHY warns about). Totals take the sum; the gauge keeps
      // the last MEASURED occupancy.
      const totals = action.usage && !session.seenUuids.has(action.uuid)
        ? addTurnUsage(session.totals, action.usage)
        : session.totals;
      next.set(action.sessionId, {
        ...session,
        totals,
        // Even an interrupt with no usage is a consumed lifecycle event.
        seenUuids: markSeen(session, action.uuid),
        ...endTurn(session, 'Turn interrupted', assistantTurns, action.timestamp),
      });
      return next;
    }

    case 'TRANSCRIPT_REPLAY_COMPLETE': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      // A live re-dock replays the same history while a tool is genuinely
      // running. Only main can tell the two apart, and only for native
      // sessions (`entry.inFlight`); it reports false when it cannot affirm
      // idleness, so an unknown session is left exactly as it was.
      // G-1 (spec §5.7): applied whether or not the session is idle — it only
      // touches cards that got NO live record from the replay just before this.
      const orphaned = markOrphanedShellRuns(session.toolCalls, session.parkedShellRuns);
      // The command list shows the same "stopped when the app quit" the card does.
      let orphanCommands = session.backgroundCommands;
      if (orphaned) {
        for (const [cardId, card] of orphaned) {
          if (card.shellRun && !session.toolCalls.get(cardId)?.shellRun) orphanCommands = putCommand(orphanCommands, nativeCommandFromRun(card.shellRun, card));
        }
      }
      const withShells = orphaned ? { ...session, toolCalls: orphaned, backgroundCommands: orphanCommands } : session;
      if (!action.sessionIdle) {
        if (!orphaned) return state;
        next.set(action.sessionId, withShells);
        return next;
      }
      // Reuse endTurn rather than inventing a second notion of "tool that never
      // finished" — it fails orphaned running/awaiting cards AND clears the
      // in-flight turn state (isThinking, currentTurnId), which replay had left
      // looking like a live turn.
      // The message is deliberately not "complete": we do not know whether the
      // tool finished before the process died, and a card claiming success for
      // work that may never have run is the misleading-success failure
      // docs/error-message-standards.md exists to prevent.
      // NOTE the asymmetry with NATIVE_SESSION_ERROR, which spreads endTurn() and then RE-ASSERTS attentionState/errorMessage: endTurn
      // resets attentionState to 'ok' and clears errorMessage, which would wipe an error banner and unblock the input gate
      // (pty-input-gate.ts keys on attentionState !== 'ok').
      //
      // WHY it is re-asserted here now (one-core R5-2): this used to be safe only because no replay landed on a session holding an error
      // (a window that inherited a session started from a blank slot). A screen that is filled by `session:open` replays the record's
      // recent past FIRST (a provider error is a live-only event, so it is in that past) and then this marker, so the marker lands on
      // exactly such a session. An error the turn died of is not something "the session was closed" undoes.
      const ended = endTurn(withShells, 'Session was closed while this was running');
      next.set(action.sessionId, {
        ...withShells,
        ...ended,
        ...(session.attentionState === 'error'
          ? { attentionState: 'error' as const, errorMessage: session.errorMessage, errorCode: session.errorCode, errorKind: session.errorKind }
          : {}),
      });
      return next;
    }

    case 'PERMISSION_REQUEST': {
      const session = next.get(action.sessionId);
      if (!session) return state;

      // Specialists 1c: an ask a specialist CHILD raised nests under the Task
      // card that hired it — never a top-level card, and never bound to one of
      // the PARENT's own running tools by name (a background child's Bash ask
      // arriving while the parent runs its own Bash would otherwise hijack
      // the parent's card: a consent bug). Same two-tier match as below, but
      // over the card's segments; unmatched → a synthetic `sa-perm-` segment
      // the child's real tool-use event reclaims (applySubagentEvent).
      if (action.specialist) {
        const cardId = findSpecialistCard(session.toolCalls, {
          parentToolCallId: action.specialist.parentToolCallId,
          childId: action.specialist.childId,
        }, { carrierFirst: true });
        if (cardId) {
          const card = session.toolCalls.get(cardId)!;
          const segs = card.subagentSegments ? [...card.subagentSegments] : [];
          if (segs.some(s => s.type === 'tool' && s.requestId === action.requestId)) return state;
          const wanted = action.input ? stableStringify(action.input) : null;
          let inputIdx = -1;
          let nameIdx = -1;
          for (let i = 0; i < segs.length; i++) {
            const seg = segs[i];
            if (seg.type !== 'tool' || seg.status !== 'running' || seg.toolName !== action.toolName) continue;
            if (nameIdx === -1) nameIdx = i;
            if (wanted !== null && stableStringify(seg.input) === wanted) { inputIdx = i; break; }
          }
          const askFields = {
            status: 'awaiting-approval' as const,
            requestId: action.requestId,
            denyListed: action.denyListed,
            external: action.external,
            floorStop: action.floorStop,
            permissionMode: action.permissionMode,
            chainsHonoured: action.chainsHonoured,
            askedBy: { childId: action.specialist.childId, agentType: action.specialist.agentType, title: action.specialist.title },
          };
          const target = inputIdx >= 0 ? inputIdx : nameIdx;
          if (target >= 0) {
            const seg = segs[target] as Extract<SubagentSegment, { type: 'tool' }>;
            segs[target] = {
              ...seg,
              ...askFields,
              ...(target === nameIdx && inputIdx === -1 && action.input && Object.keys(action.input).length > 0
                ? { input: action.input } : {}),
            };
          } else {
            segs.push({
              type: 'tool',
              id: `sa-perm-${action.requestId}`,
              toolUseId: `sa-perm-${action.requestId}`,
              toolName: action.toolName,
              input: action.input,
              ...askFields,
            });
          }
          const toolCalls = new Map(session.toolCalls);
          toolCalls.set(cardId, { ...card, subagentSegments: segs });
          next.set(action.sessionId, { ...session, toolCalls, attentionState: 'ok' });
          return next;
        }
        // No card to nest under (a routed ask replayed onto a timeline without
        // its Task card) — fall through to the top-level path rather than lose
        // an answerable ask. It still says who asked, via ToolCard's specialist
        // label (the action's specialist field is preserved on the card).
      }

      // Find the matching running tool. Match order, most → least specific:
      //   1. same name AND identical input — disambiguates parallel same-name
      //      tools (e.g. two Bash calls in one batch). Without it the approval
      //      card rendered tool A's input while its buttons approved tool B's
      //      command.
      //   2. first running tool with the same name (hook payload and
      //      transcript input shapes can differ — degrade safely)
      // There is deliberately NO name-agnostic third tier. Until 2026-08-09 an
      // `anyRunningId` fallback bound the ask to the first running tool of ANY
      // name, so an ask that arrived before its own tool_use event hijacked an
      // unrelated card: the card kept saying "Bash" while its buttons approved
      // Read (Destin, M1–M3 dogfood). That fallback was the ORIGINAL naive
      // implementation — its own comment called it "the arbitrary
      // first-running-tool fallback" — and tiers 1 and 2 were added in front of
      // it without ever removing it, so it was vestigial, not load-bearing.
      // Showing one tool's identity on a card that authorizes another is a
      // CONSENT bug: the honest fallback is the synthetic card below, which
      // describes the ask's own payload and is reclaimed by TRANSCRIPT_TOOL_USE
      // when the real event lands.
      // (An older requestId pass was unreachable — a running tool never carried
      // a requestId; PERMISSION_RESPONDED clears it. That is no longer quite
      // true: a card whose ask was overwritten keeps the requestId while
      // reverting to 'running', which is exactly the stale binding the loop
      // directly below detects and clears.)
      // WHY this pre-scan (perf, 2026-09-23): nearly every heartbeat (below) is the
      // "already awaiting" no-op, so decide it BEFORE copying the whole toolCalls
      // Map. Same outcome as the loop's early return, whose clears were discarded.
      for (const tool of session.toolCalls.values()) {
        if (tool.requestId === action.requestId && tool.status === 'awaiting-approval') return state;
      }
      // One-core R6-2: this screen has answered this ask and drawn it as answered. A beat sent before the answer landed must not bring the
      // card back; one that arrives after the answer's reply was lost means the computer still has the ask open (the card goes back).
      const again = reannounced(session.toolCalls, action.requestId);
      if (again === 'ignore') return state;
      if (again) { next.set(action.sessionId, { ...session, toolCalls: again }); return next; }
      const toolCalls = new Map(session.toolCalls);

      // This action is REPEATABLE (2026-08-16): main re-announces every
      // still-pending ask on a heartbeat, so a card that never rendered — or
      // that a later event overwrote — heals itself instead of hanging the turn
      // forever on an ask nobody can answer. Two consequences, both handled
      // here BEFORE the match loop, because the loop only ever looks at
      // 'running' tools and cannot see either case:
      //   • Already bound and awaiting → nothing to do. Return `state` itself
      //     (not a rebuilt Map): a fresh object every few seconds would
      //     re-render the timeline for no change.
      //   • Held by a card in any OTHER status → that binding is stale, and
      //     tier 2 (name-only) would otherwise hand this same requestId to a
      //     SECOND running card, putting Allow/Deny on two cards for one ask.
      //     Drop the dead requestId so the match below can re-bind cleanly.
      for (const [id, tool] of toolCalls) {
        if (tool.requestId !== action.requestId) continue;
        if (tool.status === 'awaiting-approval') return state;
        toolCalls.set(id, { ...tool, requestId: undefined });
      }

      let inputMatchId: string | null = null;
      let nameMatchId: string | null = null;
      const wantedInput = action.input ? stableStringify(action.input) : null;
      for (const [id, tool] of toolCalls) {
        // A helper's ask with no Task card to nest under must never bind to one
        // of the PARENT's running tools by name (the consent bug the specialist
        // branch above exists to prevent) — it gets the synthetic card below.
        if (action.specialist) break;
        if (tool.status !== 'running') continue;
        if (tool.toolName === action.toolName) {
          if (nameMatchId === null) nameMatchId = id;
          if (wantedInput !== null && tool.input
              && stableStringify(tool.input) === wantedInput) {
            inputMatchId = id;
            break;
          }
        }
      }
      const targetId = inputMatchId ?? nameMatchId;
      let found = false;
      if (targetId !== null) {
        const tool = toolCalls.get(targetId)!;
        toolCalls.set(targetId, {
          ...tool,
          status: 'awaiting-approval',
          requestId: action.requestId,
          // A new ask on this card: the previous one's "answered elsewhere" note is
          // about a different question (T2 review, 10).
          answeredElsewhere: undefined,
          resolvedRequestId: undefined,
          // Fix: the card must show the input THIS request is about. Tier 2
          // binds to a card matched only by NAME, so its input belongs to an
          // earlier call — that is how the second AskUserQuestion of a session
          // re-displayed the first one's question and options while the
          // terminal showed the correct one. For AskUserQuestion this is a
          // correctness bug, not just a cosmetic one: AskUserQuestionCard
          // echoes tool.input.questions back in updatedInput.
          // Both surviving tiers match on tool NAME, so this only ever refreshes
          // the input of a card that already names the right tool. (This clause
          // used to carry a carve-out for a name-agnostic third tier; that tier
          // was deleted 2026-08-09 — see the match-order comment above.)
          // hook-dispatcher defaults a missing tool_input to `{}`, so require a
          // non-empty payload or we would blank out a good card.
          ...(targetId === nameMatchId && inputMatchId === null
              && action.input && Object.keys(action.input).length > 0
                ? { input: action.input } : {}),
          permissionSuggestions: action.permissionSuggestions,
          denyListed: action.denyListed,
          external: action.external,
          floorStop: action.floorStop,
          permissionMode: action.permissionMode,
          chainsHonoured: action.chainsHonoured,
          ...(action.specialist ? { specialist: action.specialist } : {}),
        });
        found = true;
      }

      if (!found) {
        // (The "never synthesize a SECOND placeholder for a requestId we
        // already hold" guard that used to live here moved ABOVE the match
        // loop in the 2026-08-16 heartbeat change — it has to run before tier 2
        // can bind a second card, not only when tier 2 misses. By this line
        // nothing holds action.requestId: it was either returned early as an
        // intact ask, or cleared as a stale binding.)

        // Permission hook arrived before transcript watcher — create synthetic tool entry
        const syntheticId = `perm-${action.requestId}`;
        toolCalls.set(syntheticId, {
          toolUseId: syntheticId,
          toolName: action.toolName,
          input: action.input,
          status: 'awaiting-approval',
          requestId: action.requestId,
          permissionSuggestions: action.permissionSuggestions,
          denyListed: action.denyListed,
          external: action.external,
          floorStop: action.floorStop,
          permissionMode: action.permissionMode,
          chainsHonoured: action.chainsHonoured,
          ...(action.specialist ? { specialist: action.specialist } : {}),
        });

        const groupId = nextGroupId();
        const toolGroups = new Map(session.toolGroups);
        toolGroups.set(groupId, { id: groupId, toolIds: [syntheticId] });

        // Place the synthetic tool group inside an assistant turn
        const filteredTimeline = session.timeline.filter(
          (e) => !(e.kind === 'prompt' && !e.prompt.completed),
        );
        const { assistantTurns, timeline, currentTurnId } = getOrCreateTurn({
          ...session, timeline: filteredTimeline,
        });
        const turn = assistantTurns.get(currentTurnId)!;
        assistantTurns.set(currentTurnId, {
          ...turn,
          segments: [...turn.segments, { type: 'tool-group', groupId }],
        });

        const activeTurnToolIds = new Set(session.activeTurnToolIds);
        activeTurnToolIds.add(syntheticId);
        next.set(action.sessionId, {
          ...session, toolCalls, toolGroups, assistantTurns,
          timeline, currentTurnId, activeTurnToolIds,
          // Chat already renders the approval card — classifier doesn't also need to warn.
          attentionState: 'ok',
        });
        return next;
      }

      // Dismiss any parser-detected PromptCards
      const timeline = session.timeline.filter(
        (e) => !(e.kind === 'prompt' && !e.prompt.completed),
      );

      next.set(action.sessionId, { ...session, toolCalls, timeline, attentionState: 'ok' });
      return next;
    }

    // admin-password design §2.5/§2.6: a running Bash call's sudo is waiting
    // for the password. Unlike PERMISSION_REQUEST, `toolUseId` names the
    // exact card directly — no name/input matching, because the broker/
    // askpass-server already know exactly which call is asking.
    case 'PASSWORD_REQUEST': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      const ask: PasswordAsk = {
        requestId: action.requestId,
        command: action.command,
        ...(action.via ? { via: action.via } : {}),
        ...(typeof action.triesLeft === 'number' ? { triesLeft: action.triesLeft } : {}),
      };

      // Specialists 1c: a child's OWN sudo nests under the Task card that
      // hired it, exactly like a routed permission ask (findSpecialistCard,
      // used by PERMISSION_REQUEST above) — the card's toolUseId lives inside
      // that Task card's subagentSegments, never in session.toolCalls.
      if (action.specialist) {
        const cardId = findSpecialistCard(session.toolCalls, {
          parentToolCallId: action.specialist.parentToolCallId,
          childId: action.specialist.childId,
        }, { carrierFirst: true });
        if (cardId) {
          const card = session.toolCalls.get(cardId)!;
          const segs = card.subagentSegments;
          const idx = segs?.findIndex((s) => s.type === 'tool' && s.toolUseId === action.toolUseId) ?? -1;
          if (idx >= 0) {
            const seg = segs![idx] as Extract<SubagentSegment, { type: 'tool' }>;
            // Repeatable like PERMISSION_REQUEST's own heartbeat — an
            // unchanged requestId is a no-op so a 3s re-announce doesn't
            // rebuild the whole Map for nothing.
            if (seg.passwordAsk?.requestId === action.requestId) return state;
            // Bug (Destin, real-machine test): the command looked like it was
            // still running while the password card waited — nothing marked
            // it as needing input. Flips this row to 'awaiting-approval' the
            // same way a nested permission ask does (PERMISSION_REQUEST
            // above) — every existing 'awaiting-approval' consumer that also
            // needs to recognize a password ask now goes through
            // needsUserAnswer() (specialist-cards.ts) instead of a bare
            // requestId check.
            const nextSegs = [...segs!];
            nextSegs[idx] = { ...seg, passwordAsk: ask, status: 'awaiting-approval' };
            const toolCalls = new Map(session.toolCalls);
            toolCalls.set(cardId, { ...card, subagentSegments: nextSegs });
            next.set(action.sessionId, { ...session, toolCalls });
            return next;
          }
        }
        // No segment to nest under yet (a routed ask replayed onto a
        // timeline without its Task card, or the child's own tool-use event
        // hasn't landed) — fall through to the top-level path below, which
        // still carries the specialist label via ToolCallState.specialist.
      }

      const existing = session.toolCalls.get(action.toolUseId);
      if (existing?.passwordAsk?.requestId === action.requestId) return state; // heartbeat no-op
      const toolCalls = new Map(session.toolCalls);
      if (existing) {
        toolCalls.set(action.toolUseId, {
          ...existing,
          passwordAsk: ask,
          // Same flip as the nested branch above — a top-level password ask
          // must look and act exactly like a pending permission ask.
          status: 'awaiting-approval',
          ...(action.specialist
            ? { specialist: { childId: action.specialist.childId, agentType: action.specialist.agentType, title: action.specialist.title } }
            : {}),
        });
      } else {
        // A password ask necessarily happens strictly AFTER its Bash call's
        // own tool-use event (sudo cannot run before the shell exists), so
        // this is a genuine race/replay edge rather than the ordinary case
        // PERMISSION_REQUEST's synthetic-card fallback exists for — but drop
        // it rather than fabricate a card with an empty toolName/input that
        // the real tool-use event would then have to reconcile with.
        return state;
      }
      next.set(action.sessionId, { ...session, toolCalls });
      return next;
    }

    case 'PASSWORD_RESOLVED': {
      const session = next.get(action.sessionId);
      if (!session) return state;

      // Nested (specialist) segment first.
      for (const [id, tool] of session.toolCalls) {
        const segs = tool.subagentSegments;
        if (!segs) continue;
        const idx = segs.findIndex((s) => s.type === 'tool' && s.passwordAsk?.requestId === action.requestId);
        if (idx < 0) continue;
        const seg = segs[idx] as Extract<SubagentSegment, { type: 'tool' }>;
        const { passwordAsk: _drop, ...rest } = seg;
        const nextSegs = [...segs];
        // Back to 'running' — the mirror of PASSWORD_REQUEST's flip. If the
        // command already finished by the time this lands (a genuine result
        // beat the resolution — see TRANSCRIPT_TOOL_RESULT's own passwordAsk
        // drop), `rest.status` is already 'complete'/'failed' and this would
        // wrongly revive it, so only flip a row this action's OWN ask is
        // still holding open.
        nextSegs[idx] = (rest.status === 'awaiting-approval' ? { ...rest, status: 'running' } : rest) as typeof seg;
        const toolCalls = new Map(session.toolCalls);
        toolCalls.set(id, { ...tool, subagentSegments: nextSegs });
        next.set(action.sessionId, { ...session, toolCalls });
        return next;
      }

      for (const [id, tool] of session.toolCalls) {
        if (tool.passwordAsk?.requestId !== action.requestId) continue;
        const { passwordAsk: _drop, ...rest } = tool;
        // Same guard as the nested branch above.
        const settled = rest.status === 'awaiting-approval' ? { ...rest, status: 'running' as const } : rest;
        const toolCalls = new Map(session.toolCalls);
        toolCalls.set(id, settled);
        next.set(action.sessionId, { ...session, toolCalls });
        return next;
      }
      return state;
    }

    case 'PERMISSION_RESPONDED': {
      const session = next.get(action.sessionId);
      if (!session) return state;

      // Specialists 1c: the answered ask may be nested in a Task card.
      {
        const nested = patchNestedAsk(session.toolCalls, action.requestId, (seg) => ({
          ...seg, status: 'running', requestId: undefined,
        }));
        if (nested) { next.set(action.sessionId, { ...session, toolCalls: nested }); return next; }
      }

      const toolCalls = new Map(session.toolCalls);
      // Deliberately NO clearing of an "answered elsewhere" note here (T2 re-review, 2):
      // every answering device BROADCASTS this action, and on a watching device it lands
      // after the host's resolution — the note is true there. The answering device never
      // gets the note in the first place: a native ask's resolution is hidden by the shim
      // while the answer is in flight, and a Claude Code ask replies first.
      for (const [id, tool] of toolCalls) {
        if (tool.status === 'awaiting-approval' && tool.requestId === action.requestId) {
          // Fix: native budget gates (max_steps / doom_loop) are synthetic asks
          // with NO real tool execution behind them — no TRANSCRIPT_TOOL_RESULT
          // ever arrives to close the card. Leaving it 'running' orphans it, and
          // endTurn() then force-fails it 'Turn ended' on a normal finish.
          // (This used to also cite PERMISSION_REQUEST's tier-3 "first running
          // tool of any name" fallback reusing the stale card. That tier was
          // deleted 2026-08-09 — see the match-order comment in
          // PERMISSION_REQUEST. The carve-out below is still needed for the
          // endTurn reason alone.)
          // Close it 'complete' on any response instead (PERMISSION_RESPONDED
          // can't tell Yes from No — it carries only the requestId). Keyed on
          // toolName, not the perm- id prefix, which would wrongly close real
          // tools whose hook merely beat the transcript.
          const isBudgetGate = tool.toolName === 'max_steps' || tool.toolName === 'doom_loop';
          toolCalls.set(id, { ...tool, status: isBudgetGate ? 'complete' : 'running', requestId: undefined });
          break;
        }
      }

      next.set(action.sessionId, { ...session, toolCalls });
      return next;
    }

    // One-core R6-2: a phone's instant permission answer (state/permission-answer.ts).
    case 'PERMISSION_ANSWER': {
      const session = next.get(action.sessionId);
      const tools = session && answerStep(session.toolCalls, action);
      if (!session || !tools) return state;
      next.set(action.sessionId, { ...session, toolCalls: tools });
      return next;
    }

    case 'PERMISSION_EXPIRED': {
      const session = next.get(action.sessionId);
      if (!session) return state;

      // Specialists 1c: nested variant of the same expiry.
      {
        const nested = patchNestedAsk(session.toolCalls, action.requestId, (seg) => ({
          ...seg,
          status: 'failed',
          requestId: undefined,
          resolvedRequestId: undefined,
          error: 'This request closed before an answer reached it.', // was transport jargon that also claimed no answer was sent — tests/permission-expired-wording.test.ts
        }), /* matchResolved */ true);
        if (nested) { next.set(action.sessionId, { ...session, toolCalls: nested }); return next; }
      }

      const toolCalls = new Map(session.toolCalls);
      for (const [id, tool] of toolCalls) {
        const heldHere = tool.status === 'awaiting-approval' && tool.requestId === action.requestId;
        // T2 review (2): a cancelled native ask arrives as Resolved THEN Expired, and the
        // resolution has already moved the card to running with the "answered" note. The
        // expiry is the truth — nobody answered — so it must still reach that card.
        // Matched by the kept id alone: a desktop window clears a resolution silently (no
        // note), and the expiry must reach that card too.
        const clearedByResolution = tool.status === 'running' && tool.resolvedRequestId === action.requestId;
        if (heldHere && action.reason === 'hook-closed') {
          // The hook's far end went away first (the relay's backstop, Claude Code
          // killing the hook) — but Claude Code's OWN menu may still be on screen
          // waiting. KEEP the card: it stays awaiting-approval so the session dot
          // stays "needs you" and the send gates keep refusing to type into that
          // menu. It loses its dead requestId and gains `expired`; the prompt
          // detector's menu-gone rule, the transcript result or Dismiss settles
          // it. (2026-07-30 permission-ask-timeout spec §2/§2a — the reported
          // bug was this card flipping to 'failed', so the session looked idle
          // while Claude Code was still blocked.) The reducer never reads the
          // terminal itself.
          toolCalls.set(id, { ...tool, requestId: undefined, expired: true });
          break;
        }
        if (heldHere && action.reason === 'app-timeout') {
          // The app's own 2h hold answered with a deny — say exactly that.
          toolCalls.set(id, {
            ...tool,
            status: 'failed',
            requestId: undefined,
            answeredElsewhere: undefined,
            resolvedRequestId: undefined,
            error: 'No answer came in time, so YouCoded declined this request and Claude moved on.',
          });
          break;
        }
        if (heldHere || clearedByResolution) {
          // 'delivery-failed' or NO reason (the native broker's cancel, an older
          // remote client): RESOLVE, never keep — native sessions have no
          // terminal menu to fall back on, and a failed delivery means the
          // socket is provably gone. Do not flip this default (spec §2c/§2d).
          toolCalls.set(id, {
            ...tool,
            status: 'failed',
            requestId: undefined,
            // The note and the kept id go with the truth: nobody answered (T2 review).
            answeredElsewhere: undefined,
            resolvedRequestId: undefined,
            error: 'This request closed before an answer reached it.', // was transport jargon that also claimed no answer was sent — tests/permission-expired-wording.test.ts
          });
          break;
        }
      }

      next.set(action.sessionId, { ...session, toolCalls });
      return next;
    }

    case 'PERMISSION_CARD_RESOLVED': {
      // Quiet local settle of a KEPT card: its menu left the terminal (answered
      // there, or through the plan card's keys) or the user clicked Dismiss.
      // Only a still-awaiting kept card settles this way — a live ask goes
      // through its buttons, and a card endTurn already failed must keep its
      // real error.
      const session = next.get(action.sessionId);
      if (!session) return state;
      const tool = session.toolCalls.get(action.toolUseId);
      if (!tool || !tool.expired || tool.status !== 'awaiting-approval') return state;
      const toolCalls = new Map(session.toolCalls);
      // 'complete' with no error: nothing failed. If the tool really runs, the
      // transcript's result overwrites this with the true outcome.
      const { expired: _resolved, ...rest } = tool;
      toolCalls.set(action.toolUseId, { ...rest, status: 'complete' });
      next.set(action.sessionId, { ...session, toolCalls });
      return next;
    }

    case 'PERMISSION_RESOLVED_ELSEWHERE':
    case 'PERMISSION_REPLAY_COMPLETE': {
      // Remote access batch 2 (§7, "consent does not lie"): an ask the computer
      // (or another phone) answered while this client could not see it. The
      // card goes back to 'running' with `answeredElsewhere` — the same shape an
      // overwritten ask takes (see PERMISSION_REQUEST's stale-binding loop) —
      // never 'failed', never a message about a socket: nothing failed, and no
      // socket closed. The result arrives through the transcript or a Refresh.
      const session = next.get(action.sessionId);
      if (!session) return state;
      // One-core R6-2: the fill's list of asks still open is the computer's own word on every answer this screen drew and has no reply for.
      if (action.type === 'PERMISSION_REPLAY_COMPLETE') {
        const answered = reconcileAnswers(session.toolCalls, new Set(action.pendingRequestIds));
        if (answered) return chatReducer(new Map(next).set(action.sessionId, { ...session, toolCalls: answered }), action);
      }
      const single = action.type === 'PERMISSION_RESOLVED_ELSEWHERE' ? action.requestId : null;
      const silent = action.type === 'PERMISSION_RESOLVED_ELSEWHERE' && action.silent === true;
      const pending = action.type === 'PERMISSION_REPLAY_COMPLETE' ? new Set(action.pendingRequestIds) : null;
      const isResolved = (requestId: string | undefined) =>
        !!requestId && (single !== null ? requestId === single : !pending!.has(requestId));

      let toolCalls: Map<string, ToolCallState> | null = null;
      // Nested (specialist) asks first — same clearing PERMISSION_RESPONDED does.
      if (single !== null) {
        const nested = patchNestedAsk(session.toolCalls, single, (seg) => ({
          ...seg, status: 'running', requestId: undefined, resolvedRequestId: seg.requestId,
        }));
        if (nested) { next.set(action.sessionId, { ...session, toolCalls: nested }); return next; }
      }
      for (const [id, tool] of session.toolCalls) {
        if (tool.status !== 'awaiting-approval' || !isResolved(tool.requestId)) continue;
        toolCalls ??= new Map(session.toolCalls);
        // A budget gate has no tool behind it and no result coming — close it, as
        // PERMISSION_RESPONDED does, so endTurn cannot fail it later.
        const isBudgetGate = tool.toolName === 'max_steps' || tool.toolName === 'doom_loop';
        toolCalls.set(id, {
          ...tool,
          status: isBudgetGate ? 'complete' : 'running',
          requestId: undefined,
          answeredElsewhere: isBudgetGate || silent ? undefined : true,
          resolvedRequestId: isBudgetGate ? undefined : tool.requestId,
        });
      }
      // Replay-complete covers nested specialist asks too (T2 review, 8): a nested ask
      // answered while the phone was away must not keep live-looking buttons.
      if (pending) {
        for (const tool of session.toolCalls.values()) {
          for (const seg of tool.subagentSegments ?? []) {
            if (seg.type !== 'tool' || seg.status !== 'awaiting-approval' || !seg.requestId || pending.has(seg.requestId)) continue;
            const patched = patchNestedAsk(toolCalls ?? session.toolCalls, seg.requestId, (s) => ({
              ...s, status: 'running', requestId: undefined, resolvedRequestId: s.requestId,
            }));
            if (patched) toolCalls = patched;
          }
        }
      }
      if (!toolCalls) return state;                 // nothing was awaiting: same reference, no re-render
      next.set(action.sessionId, { ...session, toolCalls });
      return next;
    }

    case 'SHELL_RUN_CHANGED': {
      // Background Bash (G-1): the run record lands on the Bash card that
      // started it, keyed by toolUseId. The card must already exist (the tool
      // use precedes every run event); a record for an unknown card is parked (D1).
      const session = next.get(action.sessionId);
      if (!session) return state;
      const card = session.toolCalls.get(action.run.toolUseId);
      // The background-command list takes the run whether or not its card is loaded
      // (audit D1 + the new Background chip). putCommand returns the SAME record for a
      // tail-only update, so streaming output does not redraw the chip.
      const backgroundCommands = putCommand(session.backgroundCommands, nativeCommandFromRun(action.run, card));
      if (!card) {
        // D1: PARK it (latest per toolUseId) like a specialist run, instead of dropping it —
        // a card on an older page used to never learn its command had ended.
        const held = session.parkedShellRuns?.get(action.run.toolUseId);
        if (held && held.status === action.run.status && held.exitCode === action.run.exitCode && held.stopReason === action.run.stopReason
            && backgroundCommands === session.backgroundCommands) return state;
        const parkedShellRuns = new Map(session.parkedShellRuns);
        parkedShellRuns.set(action.run.toolUseId, action.run);
        next.set(action.sessionId, { ...session, parkedShellRuns, backgroundCommands });
        return next;
      }
      const toolCalls = new Map(session.toolCalls);
      toolCalls.set(card.toolUseId, { ...card, shellRun: action.run });
      next.set(action.sessionId, { ...session, toolCalls, backgroundCommands });
      return next;
    }
    case 'SPECIALIST_RUN_CHANGED': {
      // Specialists 1c: the ledger record lands on the launching Task card.
      // A record for a card that is not on screen YET is PARKED (latest per
      // helper) and applied when the card appears — see
      // applyParkedSpecialistRuns for why dropping it lost a helper's notes.
      const session = next.get(action.sessionId);
      if (!session) return state;
      // A resumed child's LIVE run is carried by the resume call's card (activeToolCallId, set by the
      // native host); the original hire card keeps the record too (below). Hosts that send no such
      // fact fall back to parentToolCallId, exactly as before.
      const activeId = specialistFacts(action.run).activeToolCallId;
      const cardId = findSpecialistCard(session.toolCalls, {
        parentToolCallId: activeId && session.toolCalls.has(activeId) ? activeId : action.run.parentToolCallId,
        childId: action.run.childId,
      });
      if (!cardId) {
        const held = session.parkedSpecialistRuns?.get(action.run.childId);
        // Same straggler rule as below: keep the newer of two stamped records.
        if (held && held.seq !== undefined && action.run.seq !== undefined && action.run.seq <= held.seq) return state;
        const parked = new Map(session.parkedSpecialistRuns);
        parked.set(action.run.childId, action.run);
        next.set(action.sessionId, { ...session, parkedSpecialistRuns: parked });
        return next;
      }
      const card = session.toolCalls.get(cardId)!;
      // Task 11 short-circuit: the delivery bookkeeping (claim / mark-
      // attempted / confirm / release) legitimately rewrites the ledger
      // record and fires the change listener on EVERY step of that cycle,
      // but toRunView (main process) strips those delivery-only fields before
      // it ever reaches here — so one delivery cycle can push up to four
      // byte-identical views. Absorb them here (reducer), not at the emit
      // path, by comparing the incoming view to what the card already holds
      // and returning the SAME state object when nothing actually changed.
      // stableStringify (key-order-independent) is this file's existing
      // idiom for structural comparison — reused rather than adding a deps.
      //
      // ROADMAP L259: `seq` is bumped on EVERY projection, so it must be
      // excluded from that structural comparison or the short-circuit above
      // would never fire again. It is compared separately, just below.
      if (card.specialistRun && stableStringify(withoutSeq(action.run)) === stableStringify(withoutSeq(card.specialistRun))) {
        return state;
      }
      // ROADMAP L259: every push overwrites the WHOLE run record, and until
      // now the reducer applied whichever arrived LAST — so a stale
      // specialists:event landing after a newer one for the same run (a
      // replay-then-live race, or a slow IPC hop) could revert a card that
      // already read "completed" back to "running", with nothing later to
      // correct it. `seq` is monotonic per projection, so an incoming view
      // that is not strictly newer than what the card holds is a straggler.
      // Both sides must carry a stamp: a card replayed from a build without
      // one cannot be ordered, and refusing an update there would freeze it.
      // B2 (audit): a RESUMED child restarts the same ledger row (running, startedAt reset).
      // That is a NEWER RUN, whatever its stamp says — the host's stamp counter restarts with
      // the host, and refusing the update would freeze the card on the finished first run.
      const newerRun = !!card.specialistRun && action.run.startedAt > card.specialistRun.startedAt;
      if (
        card.specialistRun
        && !newerRun
        && action.run.seq !== undefined
        && card.specialistRun.seq !== undefined
        && action.run.seq <= card.specialistRun.seq
      ) {
        return state;
      }
      const toolCalls = new Map(session.toolCalls);
      // B2: the first run's delivered report is not the resumed run's. Dropped when the child
      // starts again, or when the run now shown began after that report was delivered; the
      // resumed run's own report lands later through the normal fold.
      const { specialistReport: priorReport, ...cardNoReport } = card;
      const staleReport = !!priorReport && (newerRun || (action.run.status === 'running' && card.specialistRun?.status !== 'running')
        || priorReport.timestamp < action.run.startedAt);
      toolCalls.set(cardId, {
        ...(staleReport ? cardNoReport : card),
        specialistRun: action.run,
        agentId: card.agentId ?? action.run.childId,
        agentType: card.agentType ?? action.run.agentType,
        // Task 10: notes moved from a dedicated steer action onto the run
        // record itself (spec: one 'run' event, no separate 'note' kind). The
        // ledger always sends the FULL notes list, so this rebuilds the
        // Activity-trail 'note' segments from it rather than appending one at
        // a time — reconcileNoteSegments skips any note already present.
        subagentSegments: reconcileNoteSegments(card.subagentSegments, action.run.notes, action.run.childId),
      });
      // The original hire card keeps the run record too when the live run sits on a resume call's
      // card: its Activity and status stay truthful, and `reportStale` (from the host) lets it
      // show the earlier report as earlier instead of reading Failed from it.
      const origId = action.run.parentToolCallId;
      const orig = origId !== cardId ? toolCalls.get(origId) : undefined;
      if (orig) toolCalls.set(origId, { ...orig, specialistRun: action.run, agentId: orig.agentId ?? action.run.childId, agentType: orig.agentType ?? action.run.agentType });
      next.set(action.sessionId, { ...session, toolCalls });
      return next;
    }

    // --- Paged history (perf cycle 2) ------------------------------------
    // Replaces HISTORY_LOADED, which fetched the WHOLE transcript behind a "See
    // previous messages" button and rebuilt it as flat `hist-` bubbles with no
    // tool cards. Pages carry real TranscriptEvents, so a card from history is
    // byte-for-byte a card from the live stream.

    case 'HISTORY_PAGE_REQUESTED': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      next.set(action.sessionId, { ...session, history: { ...session.history, loading: true } });
      return next;
    }

    case 'HISTORY_PAGE_FAILED': {
      // Keep the cursor: the page is still there, the fetch just failed, and the
      // sentinel will retry when the user scrolls.
      const session = next.get(action.sessionId);
      if (!session) return state;
      next.set(action.sessionId, { ...session, history: { ...session.history, loading: false } });
      return next;
    }

    case 'HISTORY_PAGE_LOADED': {
      // WHY create rather than drop: a resumed session's first page can land
      // BEFORE its SESSION_INIT. App applies SESSION_INIT from the
      // session:created announcement at the next render, while the resume
      // fetches the page at once — and returning `state` here threw the page
      // away with no retry, so resumed sessions opened empty depending on which
      // won (2026-09-24: 2 of 3 in one dev run). A page is only ever requested
      // for a session this window is opening, so its state belongs here;
      // SESSION_INIT is has()-guarded and leaves it intact when it follows.
      let session = next.get(action.sessionId) ?? createSessionChatState();
      const sources = reconcilePageSources(session, action.events);
      session = sources.session;

      // Build this page's own timeline on a SCRATCH state by replaying its
      // events through the very same per-event cases the live path uses, then
      // prepend. Nothing here knows how to render a tool card or a turn — it
      // reuses what already does, which is why a paged card cannot drift from a
      // live one.
      //
      // Ids stay counter-based (nextMessageId/nextTurnId/nextGroupId are module
      // counters that only ever increase), so a prepended page can never collide
      // with what is already on screen even though it is OLDER.
      let scratch: ChatState = new Map();
      // Seed from LIVE seenUuids so overlapping page and live events dedup;
      // otherwise the scratch replay prepends a second copy of a prompt already on screen.
      // ccBackgroundOutcomes: a newer page's "finished" notices must settle
      // the cards this older page launches (see its field comment).
      scratch.set(action.sessionId, {
        ...createSessionChatState(), seenUuids: new Set(session.seenUuids),
        ccBackgroundOutcomes: session.ccBackgroundOutcomes,
      });
      let predecessorUuid: string | undefined;
      let predecessorToolUseId: string | undefined;
      let compactCommand = false;
      for (const ev of sources.events) {
        const compactEcho = ev.type === 'user-message' && !ev.data.parentAgentToolUseId && isCompactCommandEcho(ev.data.text);
        if (ev.type === 'user-message' && !ev.data.parentAgentToolUseId) compactCommand = compactEcho;
        // WHY: an actual command followed by its saved summary proves a CC
        // compaction. A standalone synthetic resume summary proves no new cut.
        for (const pageAction of pageEventToActions(ev, { restoreCompaction: ev.type === 'compact-summary' && compactCommand })) {
          // WHY: seen accounting UUIDs suppress overlapping text in scratch,
          // not a newly discovered boundary anchored to that LIVE source text.
          if (pageAction.type === 'COMPACTION_COMPLETE' && predecessorUuid
            && markerAnchor(session, predecessorUuid, predecessorToolUseId) && !hasMarker(session, pageAction.markerId)) {
            session = chatReducer(new Map([[action.sessionId, session]]), { ...pageAction, predecessorUuid, predecessorToolUseId }).get(action.sessionId)!;
          }
          // WHY: an EOF page (toEnd, a transfer) overlaps live events; tool cards dedup by toolUseId, which
          // scratch cannot see, so a tool already on screen doubled. Skip ones the live session holds.
          if (pageAction.type === 'TRANSCRIPT_TOOL_USE' && !pageAction.parentAgentToolUseId
            && session.toolCalls.has(pageAction.toolUseId)) continue;
          // WHY: bookkeeping and marker identity are independent. The former
          // still replays; a live turn may already contain this exact boundary.
          if (pageAction.type === 'COMPACTION_COMPLETE' && hasMarker(session, pageAction.markerId)) continue;
          scratch = chatReducer(scratch, pageAction);
        }
        if (!compactEcho) {
          predecessorUuid = ev.uuid;
          predecessorToolUseId = ev.type === 'tool-use' || ev.type === 'tool-result' ? ev.data.toolUseId : undefined;
        }
        if (ev.type === 'compact-summary') compactCommand = false;
      }
      // Reap on scratch BEFORE merging: live tool ids are not copied from history and must survive.
      const replayed = scratch.get(action.sessionId)!;
      const interrupted = action.reconcileInterrupted ? replayed.activeTurnToolIds : new Set(action.reconcileInterruptedToolIds ?? []);
      const endedSess = interrupted.size
        ? { ...replayed, ...endTurn({ ...replayed, activeTurnToolIds: interrupted }, 'Session was interrupted while this was running') }
        : replayed;
      // Background work launched before this Claude Code process started died
      // with the old process: nothing will report on it, so it reads stopped.
      // Only work with no recorded end — a notice anywhere already read wins.
      const launchedBefore = action.reconcileInterrupted
        ? () => true
        : (id: string) => (action.reconcileInterruptedToolIds ?? []).includes(id);
      const pageSess = action.reconcileInterrupted || action.reconcileInterruptedToolIds?.length
        ? {
          ...endedSess,
          toolCalls: stopRunningBackground(endedSess.toolCalls, launchedBefore),
          backgroundCommands: stopRunningCommands(endedSess.backgroundCommands, launchedBefore),
        }
        : endedSess;
      // A7/C3 (audit): main says no Claude Code process of ours is attached to this
      // transcript (the conversation is only being viewed — a preview, one opened from
      // search, one a closed session left behind). Nothing it launched can still be
      // reporting, so what this page left "running" reads stopped instead of spinning
      // forever. Only THIS page's cards: work the live stream added is untouched, and
      // a session with a live process never sets the flag (its transcript watcher exists).
      const viewOnly = action.reconcileBackground
        ? {
          ...pageSess,
          toolCalls: stopRunningBackground(pageSess.toolCalls, () => true),
          backgroundCommands: stopRunningCommands(pageSess.backgroundCommands, () => true),
        }
        : pageSess;
      next.set(action.sessionId, {
        ...session,
        timeline: [...viewOnly.timeline.filter((e) => !(e.kind === 'system-marker' && hasMarker(session, e.marker.id))), ...session.timeline], // WHY the filter: dividers have no uuid, so seenUuids let the scratch replay draw a second copy of one the live replay drew (cleared chat reopened: each twice)
        // Union the maps page-first so a live entry always wins over a replayed
        // one for the same key (it is the fresher of the two).
        toolCalls: new Map([...viewOnly.toolCalls, ...session.toolCalls]),
        toolGroups: new Map([...viewOnly.toolGroups, ...session.toolGroups]),
        assistantTurns: new Map([...viewOnly.assistantTurns, ...session.assistantTurns]),
        seenUuids: new Set([...session.seenUuids, ...viewOnly.seenUuids]),
        ccBackgroundOutcomes: { ...viewOnly.ccBackgroundOutcomes, ...session.ccBackgroundOutcomes },
        // A page's delivery notices (deck cc-workflows-messaging A-8); a live one wins for the same message.
        ...(viewOnly.peerDeliveries ? { peerDeliveries: { ...viewOnly.peerDeliveries, ...session.peerDeliveries } } : {}),
        // Older page first, so the list reads oldest launch first; a live entry wins for the same id.
        backgroundCommands: { ...viewOnly.backgroundCommands, ...session.backgroundCommands },
        // Fold in what this page counted. session-totals' contract was "rebuilt
        // for free when a resumed session replays its record", which paging
        // broke — the scratch replay accumulates the page's usage and it would
        // otherwise be thrown away, so a resumed session showed no totals at all.
        totals: mergeTotals(session.totals, viewOnly.totals),
        // NAMED deliberately, not left to the `...session` spread: pages are
        // PREPENDED, so an OLDER page can carry a compaction whose re-based
        // occupancy predates the live one. The live value always wins. Adding
        // `viewOnly.contextUsedOverride` here would read as a consistency fix and
        // would silently roll the context gauge backwards.
        contextUsedOverride: session.contextUsedOverride,
        // WHY (2026-12-21): a saved provider error. When this is the FIRST page of a
        // reopened chat (nothing on screen yet, no live error, no running turn) and the
        // scratch replay ended still in 'error' (no later event cleared it, as live
        // would), carry the red note over so the chat is not left looking cut off.
        // An older page (scroll-up) never qualifies: the session already holds newer
        // state, and `...session` above keeps it.
        ...(viewOnly.attentionState === 'error' && session.timeline.length === 0
          && session.attentionState === 'ok' && !session.isThinking
          ? { attentionState: 'error' as const, errorMessage: viewOnly.errorMessage,
              errorCode: viewOnly.errorCode, errorKind: viewOnly.errorKind }
          : {}),
        history: { cursor: action.cursor, hasMore: action.hasMore, loading: false },
      });
      return next;
    }

    // /cost and /usage — appends a point-in-time stats snapshot card to the timeline.
    // Permanent (not dismissible); reducer is write-only, UsageCard reads from snapshot.
    case 'SHOW_USAGE_CARD': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      next.set(action.sessionId, {
        ...session,
        timeline: appendAbovePending(session.timeline, { kind: 'usage-card', snapshot: action.snapshot }),
      });
      return next;
    }

    case 'USAGE_CARD_LIMITS': {
      const session = next.get(action.sessionId);
      if (!session?.timeline.some((e) => e.kind === 'usage-card' && e.snapshot.entryId === action.entryId)) return state;
      next.set(action.sessionId, {
        ...session,
        timeline: session.timeline.map((e) => (e.kind === 'usage-card' && e.snapshot.entryId === action.entryId ? { ...e, snapshot: { ...e.snapshot, ...action.limits } } : e)),
      });
      return next;
    }

    // /compact — inserts spinner card + sets pending flag. Claude Code does the
    // actual summarization via API; we detect completion via transcript shrink
    // OR next turn-complete (see COMPACTION_COMPLETE). Keep existing timeline —
    // the user should still see their messages during the 10-30s compaction.
    case 'COMPACTION_PENDING': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      // WHY: replaying a start must not move the spinner or restart its clock.
      if (session.compactionPending?.id === action.cardId) return state;
      const filtered = session.timeline.filter((e) => e.kind !== 'compacting');
      const startedAt = action.timestamp ?? Date.now();
      next.set(action.sessionId, {
        ...session,
        timeline: appendAbovePending(filtered, { kind: 'compacting', id: action.cardId, startedAt }),
        compactionPending: { id: action.cardId, startedAt, beforeContextTokens: action.beforeContextTokens,
          ...(action.awaitsResult ? { awaitsResult: true } : {}), ...(action.hostOwned ? { hostOwned: true } : {}) },
      });
      return next;
    }

    case 'COMPACTION_CANCELLED': {
      const session = next.get(action.sessionId);
      if (!session || !matchingCompaction(session, action.operationId)) return state;
      next.set(action.sessionId, {
        ...session,
        timeline: session.timeline.filter((e) => e.kind !== 'compacting' || (!!session.compactionPending?.id && e.id !== session.compactionPending.id)),
        compactionPending: null,
      });
      return next;
    }

    // Compaction finished — remove the spinner, insert a marker, but KEEP
    // the pre-compaction timeline so the user can scroll back and read what
    // they discussed. Claude's actual context is now just the summary (which
    // arrives as a new assistant-turn via transcript events), but visually
    // showing the history matches how long chat threads feel elsewhere.
    // ChatView fades entries above the marker to hint they're "archived".
    // Invoked from two paths: transcript-shrink (typed /compact) and first
    // turn-complete after pending (resume-from-summary).
    case 'COMPACTION_COMPLETE': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      // WHY the second half: "Resume from summary" raises this screen's own spinner with no host operation behind it. A boundary
      // Claude Code wrote after the spinner began is that compaction's end; without this the divider would sit beside a spinner
      // that three minutes later claims it failed. A host-owned spinner still ends only by its own operation.
      const matchesPending = matchingCompaction(session, action.operationId, action.recorded === true)
        || (action.ccTrigger === 'manual' && action.operationId === undefined && !!session.compactionPending
          && !session.compactionPending.hostOwned && (action.timestamp ?? 0) + CLOCK_SLACK_MS >= session.compactionPending.startedAt);
      // WHY: a terminal failure belongs only to its operation; recorded success
      // is durable and may restore a boundary without owning this screen's spinner.
      if (action.aborted ? !matchesPending : !session.compactionPending && !action.auto && !action.recorded) return state;
      const timeline = matchesPending ? session.timeline.filter(entry => entry.kind !== 'compacting'
        || (!!session.compactionPending?.id && entry.id !== session.compactionPending.id)) : session.timeline;
      const pending = matchesPending ? null : session.compactionPending;
      if (hasMarker(session, action.markerId)) {
        if (!matchesPending) return state;
        next.set(action.sessionId, { ...session, timeline, compactionPending: pending });
        return next;
      }
      // The harness's own figure wins where it exists: it is the only source a
      // NATIVE session has, and it measures the same window the chip does. The
      // compactionPending fallback is Claude Code's statusline reading, captured
      // when the user typed /compact.
      const before = action.beforeContextTokens ?? (matchesPending ? session.compactionPending?.beforeContextTokens : null) ?? null;
      const after = action.afterContextTokens;
      let label: string;
      if (action.aborted) {
        label = 'Compaction may have failed';
      } else if (before != null && after != null && before > after) {
        const freed = before - after;
        label = `${action.ccTrigger === 'auto' ? 'Compacted automatically' : 'Compacted'} · freed ${freed.toLocaleString()} tokens`;
      } else {
        label = action.ccTrigger === 'auto' ? 'Compacted automatically' : 'Conversation compacted';
      }
      const marker: SystemMarker = {
        id: action.markerId, timestamp: action.timestamp ?? Date.now(), label,
        // WHY: a failed attempt did not summarize or remove any model context.
        variant: action.aborted ? 'info' : 'compact',
        ...(action.summary ? { summary: action.summary } : {}),
        ...(action.retainedFromUuid !== undefined ? { retainedFromUuid: action.retainedFromUuid } : {}),
      };
      // WHY: summarization is not turn completion. Keeping the logical turn
      // protects tools, retries and usage; presentation splits at this segment.
      next.set(action.sessionId, { ...session,
        ...appendSystemMarker({ ...session, timeline }, marker, action.recorded,
          action.predecessorUuid ? markerAnchor(session, action.predecessorUuid, action.predecessorToolUseId) : undefined), compactionPending: pending });
      return next;
    }

    // A native /compact or /clear landed: re-base the context gauge and count
    // what the summarize request itself cost. Both facts come off the same
    // transcript event; neither has anywhere else to arrive from, because no turn
    // completes for either action.
    case 'NATIVE_HISTORY_REWRITTEN': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      // addTurnUsage is not idempotent, so a re-delivered event must not bill the
      // summary twice. The override is idempotent (the same number either way)
      // and is applied regardless.
      const alreadyCounted = session.seenUuids.has(action.uuid);
      const totals = alreadyCounted || !action.usage
        ? session.totals
        : addTurnUsage(session.totals, action.usage);
      // A re-delivered rewrite must not roll the gauge back either: by the time
      // it arrives again a later turn may have measured the window for real, and
      // TRANSCRIPT_TURN_COMPLETE cleared this override on purpose. The uuid is
      // recorded for EVERY rewrite, not only billing ones, so /clear gets the
      // same protection as /compact.
      const override = alreadyCounted ? session.contextUsedOverride : action.contextUsedTokens;
      // Nothing to change → return the ORIGINAL state so the useSyncExternalStore
      // snapshot keeps its object identity (session-totals.ts's contract).
      if (totals === session.totals && alreadyCounted) return state;
      next.set(action.sessionId, {
        ...session,
        totals,
        seenUuids: alreadyCounted ? session.seenUuids : markSeen(session, action.uuid),
        contextUsedOverride: override,
      });
      return next;
    }

    // "Couldn't compact / clear" card (waiting-notice T4): on screen only, one per command, above any pending bubble.
    case 'CONTROL_FAILURE_CARD': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      const id = `control-failure-${action.op}`;
      next.set(action.sessionId, {
        ...session,
        timeline: appendAbovePending(session.timeline.filter((e) => e.kind !== 'control-failure' || e.id !== id),
          { kind: 'control-failure', id, op: action.op, ...(action.why ? { why: action.why } : {}), ...(action.detail ? { detail: action.detail } : {}), ...(action.clearsBefore ? { clearsBefore: action.clearsBefore } : {}) }),
      });
      return next;
    }

    case 'CONTROL_FAILURE_CLEARED': {
      const session = next.get(action.sessionId);
      const id = `control-failure-${action.op}`;
      if (!session || !session.timeline.some((e) => e.kind === 'control-failure' && e.id === id)) return state;
      next.set(action.sessionId, { ...session, timeline: session.timeline.filter((e) => e.kind !== 'control-failure' || e.id !== id) });
      return next;
    }

    // /copy picker — inserts a copy-picker card inline. Removed on click or cancel.
    case 'SHOW_COPY_PICKER': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      next.set(action.sessionId, {
        ...session,
        timeline: appendAbovePending(session.timeline, { kind: 'copy-picker', id: action.id, options: action.options }),
      });
      return next;
    }

    case 'DISMISS_COPY_PICKER': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      next.set(action.sessionId, {
        ...session,
        timeline: session.timeline.filter((e) => !(e.kind === 'copy-picker' && e.id === action.id)),
      });
      return next;
    }

    // /clear — wipes visible timeline, inserts a thin divider, resets turn state.
    // Claude Code's own context is reset separately by forwarding /clear to the PTY.
    // We preserve toolCalls/toolGroups Maps so any mid-flight results that arrive
    // after the clear (before the PTY-level reset takes effect) don't crash lookups.
    case 'CLEAR_TIMELINE': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      // The same divider delivered twice (a replay of the host's numbered event) is drawn once (one-core R5-4a).
      const id = action.markerId;
      if (id !== undefined && hasMarker(session, id)) return state;
      next.set(action.sessionId, {
        ...session,
        ...endTurn(session),
        // APPEND the boundary — do not replace the timeline. Clearing resets the
        // MODEL'S context, not the user's ability to read what they said
        // (Destin, 2026-07-28: "/clear ... seems to completely wipe the visible
        // timeline ... we should ensure it works like /compact and leaves the
        // messages visible but faded"). /compact already had the right shape:
        // keep everything, mark the boundary, fade what is no longer in context.
        // ChatView renders entries above a 'clear' marker exactly as it renders
        // entries above a 'compact' one.
        //
        // This also de-fangs the reason CLEAR_TIMELINE was called irreversible:
        // nothing is destroyed, so a clear the runtime later refuses costs a
        // stray marker rather than a conversation.
        // WHY no marker without an id (sync-fix6): a live native `context-clear` only resets the turn here; the record's `clear` line draws the divider.
        // WHY the filter: this line is the answer a clear with a lost connection was waiting for. A line the screen already had is not
        // (a reconnect may start the chat over and play it again).
        timeline: id === undefined ? session.timeline : appendAbovePending(
          session.timeline.filter((e) => e.kind !== 'control-failure' || e.why !== 'unanswered' || e.clearsBefore?.includes(id)),
          { kind: 'system-marker', marker: { id, timestamp: action.timestamp, label: 'Conversation cleared', variant: 'clear' } }),
      });
      return next;
    }

    // Same divider shape as CLEAR_TIMELINE, for a recorded model switch (the
    // `model-switch` transcript event, both runtimes). Never touches isThinking:
    // a switch produces no turn to end one with.
    case 'MODEL_SWITCH_MARKER': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      if (hasMarker(session, action.markerId)) return state; // see CLEAR_TIMELINE
      const marker = { id: action.markerId, timestamp: action.timestamp, label: action.label, variant: 'model' as const };
      const timeline = replaceTrailingModelMarker(session, marker);
      next.set(action.sessionId, timeline ? { ...session, timeline } : { ...session, ...appendSystemMarker(session, marker) });
      return next;
    }

    default:
      return state;
  }
}
