import {
  AssistantTurn,
  AssistantTurnSegment,
  ChatAction,
  ChatState,
  SessionChatState,
  TimelineEntry,
} from '../chat-types';
import { ToolGroupState } from '../../../shared/types';
import { appendAbovePending } from '../timeline-boundaries';
import { addPatchLines } from '../session-totals';
import {
  applyBackgroundTaskEnd,
  applyTaskStop,
  ccBackgroundOnLaunch,
  commandWithKnownEnd,
  markHelperReopened,
  reopenResumedHelper,
} from '../cc-background';
import { ccCommandFromLaunch, putCommand } from '../background-commands';
import {
  nextMessageId,
  nextGroupId,
  stableStringify,
  markSeen,
  getOrCreateTurn,
  removePreparingTool,
  applySubagentEvent,
} from './shared';

// Reducer cases for transcript lines about tool calls.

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

export function toolCases(state: ChatState, action: ChatAction, next: ChatState): ChatState | undefined {
  switch (action.type) {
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

    default:
      return undefined;
  }
}
