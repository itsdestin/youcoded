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

/** WHY: some producers send 0 or a counter, which would read as a step running since 1970. */
const eventTime = (ms: number | undefined) => (ms && ms > 1e12 ? ms : undefined);

/** Places a tool id in the current group, creating turn/group if needed. Idempotent by id.
 *  Shared by TRANSCRIPT_TOOL_USE and NATIVE_TOOL_PREPARING and must stay one function, so
 *  the real tool-use replaces a preparing card in place. */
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
  // Each Map is copied only on the branch that writes it, so unchanged ones keep identity.
  const turnExists = !!session.currentTurnId && session.assistantTurns.has(session.currentTurnId);
  const created = turnExists ? null : getOrCreateTurn(session);
  let assistantTurns = created ? created.assistantTurns : session.assistantTurns;
  let timeline = created ? created.timeline : session.timeline;
  const currentTurnId = created ? created.currentTurnId : session.currentTurnId!;
  let toolGroups = session.toolGroups;
  let currentGroupId = session.currentGroupId;

  // The watcher re-emits tool-use when Claude Code rewrites a line; appending the id to a
  // group again would draw a duplicate card.
  let existingGroupId: string | null = null;
  for (const [gid, group] of toolGroups) {
    if (group.toolIds.includes(toolUseId)) { existingGroupId = gid; break; }
  }

  if (existingGroupId) {
    // placed by an earlier emit
  } else if (currentGroupId && toolGroups.has(currentGroupId)) {
    const group = toolGroups.get(currentGroupId)!;
    toolGroups = new Map(toolGroups);
    toolGroups.set(currentGroupId, { ...group, toolIds: [...group.toolIds, toolUseId] });
  } else {
    currentGroupId = nextGroupId();
    toolGroups = new Map(toolGroups);
    toolGroups.set(currentGroupId, { id: currentGroupId, toolIds: [toolUseId] });
    // A just-created turn's Map is already a private copy.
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

/** Adds an ExitPlanMode plan segment to the current turn, deduped by toolUseId;
 *  `beforeGroupId` splices it above an existing approval card. */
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
    // Dedup must not freeze stale content: an earlier emit may have had partial input. Keep the
    // messageId so React keeps the bubble.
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
      // Decided before any copy: this streams per argument chunk.
      if (existing && !existing.preparing) return state;
      if (action.cleared && !existing) return state;
      const toolCalls = new Map(session.toolCalls);

      if (action.cleared) {
        // Withdraw an abandoned preparing card; never a real one.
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
        // Progress only: status, group and position stay until the real tool-use lands.
        if (!existing.preparing) return state;
        toolCalls.set(action.toolCallId, { ...existing, preparingChars: action.chars });
        next.set(action.sessionId, { ...session, toolCalls, lastActivityAt: Date.now(), attentionState: 'ok' });
        return next;
      }

      // input is non-optional; TRANSCRIPT_TOOL_USE overwrites this entry.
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
      if (action.parentAgentToolUseId) return applySubagentEvent(state, action);
      const session = next.get(action.sessionId);
      if (!session) return state;

      const toolCalls = new Map(session.toolCalls);

      // A hook that beat the transcript left a synthetic perm-* card: the real tool takes its
      // place, keeping permission state. Answered ones (back to 'running') must be reclaimed too,
      // or they never close, but only on an exact input match since name alone could take a later
      // same-name call. A still-awaiting one may match by name: its requestId is live.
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
          toolCalls.delete(synId);
          toolCalls.set(action.toolUseId, {
            toolUseId: action.toolUseId,
            toolName: action.toolName,
            input: action.toolInput,
            startedAt: synTool.startedAt ?? eventTime(action.timestamp),
            status: synTool.status,
            requestId: synTool.requestId,
            // These survive the handover to the real tool-use.
            answeredElsewhere: synTool.answeredElsewhere,
            resolvedRequestId: synTool.resolvedRequestId,
            answerPending: synTool.answerPending, // an answer still unconfirmed
            answerUnconfirmed: synTool.answerUnconfirmed,
            permissionSuggestions: synTool.permissionSuggestions,
            denyListed: synTool.denyListed,
            // ToolCard gates "Always allow" on this.
            external: synTool.external,
            floorStop: synTool.floorStop,
            risk: synTool.risk,
            checkNote: synTool.checkNote,
            permissionMode: synTool.permissionMode,
            chainsHonoured: synTool.chainsHonoured,
            automaticModels: synTool.automaticModels,
            blockedTools: synTool.blockedTools,
            // A kept card must stay kept, or it has neither requestId nor flag.
            expired: synTool.expired,
          });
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

          // The group already exists, so the plan goes in before it.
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

      // An ask can bind to a preparing card before this event (hook events skip the frame
      // batch transcript events wait in). Carry it, or the card loses its Allow/Deny and the
      // turn hangs.
      const superseded = toolCalls.get(action.toolUseId);
      // A kept card (expired, no requestId) is carried too: a re-emit must not reopen the send
      // gates while Claude Code's menu may be live.
      const carriedAsk = superseded?.status === 'awaiting-approval' && (superseded.requestId || superseded.expired)
        ? {
            status: 'awaiting-approval' as const,
            requestId: superseded.requestId,
            expired: superseded.expired,
            permissionSuggestions: superseded.permissionSuggestions,
            denyListed: superseded.denyListed,
            external: superseded.external,
            floorStop: superseded.floorStop,
            risk: superseded.risk,
            checkNote: superseded.checkNote,
            permissionMode: superseded.permissionMode,
            chainsHonoured: superseded.chainsHonoured,
            automaticModels: superseded.automaticModels,
            blockedTools: superseded.blockedTools,
          }
        : { status: 'running' as const, answeredElsewhere: superseded?.answeredElsewhere, resolvedRequestId: superseded?.resolvedRequestId, answerPending: superseded?.answerPending, answerUnconfirmed: superseded?.answerUnconfirmed };
      toolCalls.set(action.toolUseId, {
        toolUseId: action.toolUseId,
        toolName: action.toolName,
        input: action.toolInput,
        startedAt: superseded?.startedAt ?? eventTime(action.timestamp),
        ...carriedAsk,
      });

      // Placement is idempotent, so a re-emit or preparing card is superseded in place.
      const placed = placeToolInCurrentGroup(session, action.toolUseId);
      let { assistantTurns } = placed;
      const { timeline, toolGroups, currentGroupId, currentTurnId } = placed;

      // The plan as its own bubble above the group, visible in chat view.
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
      if (action.parentAgentToolUseId) return applySubagentEvent(state, action);
      const session = next.get(action.sessionId);
      if (!session) return state;

      const existing = session.toolCalls.get(action.toolUseId);
      let backgroundCommands = session.backgroundCommands;
      let ccBackgroundOutcomes = session.ccBackgroundOutcomes;
      // An orphan result changes nothing, so keep the same Map.
      let toolCalls = session.toolCalls;
      if (existing) {
        toolCalls = new Map(toolCalls);
        // Lets DiffView number lines absolutely.
        const patch = action.structuredPatch;
        // A result settles the card, so `expired` (kept cards end here) and `passwordAsk` go.
        const { expired: _settled, passwordAsk: _resolved, ...rest } = existing;
        const base = { ...rest, endedAt: rest.endedAt ?? eventTime(action.timestamp) };
        if (action.isError) {
          toolCalls.set(action.toolUseId, {
            ...base, status: 'failed', error: action.result,
            ...(patch ? { structuredPatch: patch } : {}),
          });
        } else {
          // A background launch's result is only a receipt: the card is 'complete' (endTurn
          // must not fail it) and ccBackground carries the work's state.
          const bg = action.backgroundTaskId
            ? ccBackgroundOnLaunch(session, action.toolUseId, action.backgroundTaskId, existing.ccBackground)
            : undefined;
          toolCalls.set(action.toolUseId, {
            ...base, status: 'complete', response: action.result,
            ...(patch ? { structuredPatch: patch } : {}),
            ...(bg ? { ccBackground: bg } : {}),
            // The receipt names the helper early; an Antigravity call with no helper yet carries
            // its own id, which names nobody.
            ...(bg && existing.toolName === 'Agent' && !existing.agentId && action.backgroundTaskId !== action.toolUseId ? { agentId: action.backgroundTaskId } : {}),
          });
          if (action.resumedTaskId) toolCalls = reopenResumedHelper(session, toolCalls, action.toolUseId, action.resumedTaskId);
          // Bash/Monitor only; helpers have the Subagents chip.
          if (bg && (existing.toolName === 'Bash' || existing.toolName === 'Monitor')) {
            const cmd = ccCommandFromLaunch({
              toolUseId: action.toolUseId, toolName: existing.toolName, input: existing.input ?? {},
              taskId: action.backgroundTaskId!, persistent: action.backgroundPersistent, startedAt: action.timestamp,
            });
            backgroundCommands = putCommand(backgroundCommands, commandWithKnownEnd(cmd, bg)); // an end already read wins
          }
        }
      }
      // So a launch card on an unloaded older page reads working when it arrives.
      if (existing && action.resumedTaskId && !action.isError) {
        ccBackgroundOutcomes = markHelperReopened(ccBackgroundOutcomes, action.toolUseId, action.resumedTaskId);
      }

      // Count edited lines once: a result can be delivered twice, so require a card with no
      // patch yet. An orphan result goes uncounted rather than counted twice.
      const totals = existing && action.structuredPatch && !existing.structuredPatch
        ? addPatchLines(session.totals, action.structuredPatch)
        : session.totals;

      let settledSession: SessionChatState = {
        ...session, toolCalls, totals, backgroundCommands, ccBackgroundOutcomes, lastActivityAt: Date.now(),
        attentionState: 'ok',
      };
      // A successful TaskStop is the only signal the work is over.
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
      // Replays on resume; a second card would imply the skill ran twice.
      if (session.seenUuids?.has(action.uuid)) return state;
      const next = new Map(state);
      next.set(action.sessionId, {
        ...session,
        seenUuids: markSeen(session, action.uuid),
        transcriptTurnUuid: action.uuid,
        // A skill starts a turn on the host clock.
        usageProgressAt: session.usageProgressAt === Infinity ? action.timestamp : session.usageProgressAt,
        // A turn start like a user message, or thinking indicator, progress and stall watchdog
        // stay dormant.
        isThinking: true,
        currentGroupId: null,
        currentTurnId: null,
        attentionState: 'ok',
        // A typed message has these cleared by USER_PROMPT; a skill has no optimistic path.
        errorMessage: null,
        errorCode: null,
        errorKind: null,
        stallWarning: null,
        stalledSince: null,
        // A previous turn's prefill progress is not this turn's.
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
